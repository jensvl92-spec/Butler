import React, { useEffect, useRef, useState, useCallback } from 'react'
import { useApp } from '../lib/AppContext'
import { fetchHACameraSnapshot } from '../utils/ha-api'
import { buildHAUrl, callHAService } from '../utils/home-assistant'
import { setKeepScreenOn } from '../lib/services/deviceControlService'

export interface BabyMonitorSetup {
    primaryCameraId: string
    backupCameraId?: string
    title: string
    tempEntityId?: string
    humidityEntityId?: string
    alertEntityIds: string[]
    controlEntityIds: string[]
}

/**
 * Automatically detects a hybrid baby monitor setup (e.g. local ONVIF camera.babyfoon_lokaal
 * + CloudEdge backup camera.bcare_babyfoon + baby-room sensors & controls), while remaining
 * 100% generic for any future babyfoon/camera setup in Home Assistant.
 */
export function discoverBabyMonitorSetup(entityStates: Record<string, any>): BabyMonitorSetup | null {
    const entries = Object.values(entityStates || {}).filter((s: any) => s?.entity_id)
    const cameras = entries.filter((s: any) => s.entity_id.startsWith('camera.'))
    if (cameras.length === 0) return null

    const isBabyCam = (s: any) => {
        const hay = `${s.entity_id} ${s.attributes?.friendly_name || ''}`.toLowerCase()
        return /babyfoon|baby_?cam|baby_?monitor|babykamer|bcare|b-care|meari|nursery|kinderkamer/.test(hay)
    }

    const babyCameras = cameras.filter(isBabyCam)
    if (babyCameras.length === 0) return null

    const scorePrimaryCam = (s: any) => {
        const hay = `${s.entity_id} ${s.attributes?.friendly_name || ''}`.toLowerCase()
        let score = 0
        if (s.state !== 'unavailable' && s.state !== 'unknown') score += 20
        if (/lokaal|local|onvif|rtsp|go2rtc|direct|main|hd/.test(hay)) score += 30
        if (/backup|cloud|cloudedge|bcare|b-care|p2p|sub/.test(hay)) score -= 10
        return score
    }

    const sortedCams = [...babyCameras].sort((a, b) => scorePrimaryCam(b) - scorePrimaryCam(a))
    const primary = sortedCams[0]
    const backup = sortedCams.length > 1 ? sortedCams[1] : undefined

    const isBabyRelated = (s: any) => {
        const hay = `${s.entity_id} ${s.attributes?.friendly_name || ''}`.toLowerCase()
        return /babyfoon|babykamer|bcare|b-care|cloudedge|meari|nursery/.test(hay)
    }

    const babyEntities = entries.filter(isBabyRelated)

    const tempEnt = babyEntities.find((s: any) =>
        s.entity_id.startsWith('sensor.') &&
        (s.attributes?.device_class === 'temperature' || /temp/.test(s.entity_id.toLowerCase())) &&
        !isNaN(parseFloat(s.state))
    )
    const humEnt = babyEntities.find((s: any) =>
        s.entity_id.startsWith('sensor.') &&
        (s.attributes?.device_class === 'humidity' || /humid|vocht/.test(s.entity_id.toLowerCase())) &&
        !isNaN(parseFloat(s.state))
    )

    const alertEntityIds = babyEntities
        .filter((s: any) => {
            const eid = s.entity_id.toLowerCase()
            if (eid.startsWith('binary_sensor.')) {
                return /motion|beweging|sound|geluid|cry|huil|noise|person|baby/.test(eid)
            }
            if (eid.startsWith('event.') || eid.startsWith('sensor.')) {
                return /cloudedge_event|cry|huil|sound|geluid|motion|beweging|alarm/.test(eid)
            }
            return false
        })
        .map((s: any) => s.entity_id)
        .slice(0, 6)

    const controlEntityIds = babyEntities
        .filter((s: any) => {
            const d = s.entity_id.split('.')[0]
            return ['switch', 'select', 'button', 'light', 'number'].includes(d)
        })
        .map((s: any) => s.entity_id)
        .slice(0, 12)

    return {
        primaryCameraId: primary.entity_id,
        backupCameraId: backup?.entity_id,
        title: primary.attributes?.friendly_name || 'Babyfoon',
        tempEntityId: tempEnt?.entity_id,
        humidityEntityId: humEnt?.entity_id,
        alertEntityIds,
        controlEntityIds
    }
}

export interface LiveCameraPlayerProps {
    entityId: string
    backupEntityId?: string
    title?: string
    compact?: boolean
    defaultMuted?: boolean
    defaultKeepScreenOn?: boolean
    showEnvironmentalOverlay?: boolean
    showQuickControls?: boolean
    tempEntityId?: string
    humidityEntityId?: string
    controlEntityIds?: string[]
    onClose?: () => void
}

type StreamMode = 'connecting' | 'webrtc' | 'mjpeg' | 'snapshot' | 'error'

export const LiveCameraPlayer: React.FC<LiveCameraPlayerProps> = ({
    entityId,
    backupEntityId,
    title,
    compact = false,
    defaultMuted = false,
    defaultKeepScreenOn = false,
    showEnvironmentalOverlay = true,
    showQuickControls = false,
    tempEntityId,
    humidityEntityId,
    controlEntityIds,
    onClose
}) => {
    const { activeConnection, haWebSocket, entityStates } = useApp()

    const [activeCameraId, setActiveCameraId] = useState<string>(entityId)
    const [streamMode, setStreamMode] = useState<StreamMode>('connecting')
    const [statusNote, setStatusNote] = useState<string>('WebRTC verbinden...')
    const [isMuted, setIsMuted] = useState<boolean>(defaultMuted)
    const [hasAudioTrack, setHasAudioTrack] = useState<boolean>(false)
    const [audioLevel, setAudioLevel] = useState<number>(0) // 0..100 live audio meter!
    const [latencyMs, setLatencyMs] = useState<number | null>(null)
    const [fps, setFps] = useState<number | null>(null)
    const [keepAwake, setKeepAwake] = useState<boolean>(defaultKeepScreenOn)
    const [isFullscreen, setIsFullscreen] = useState<boolean>(false)
    const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null)
    const [mjpegUrl, setMjpegUrl] = useState<string | null>(null)
    const [reconnectNonce, setReconnectNonce] = useState<number>(0)
    const [autoPlayBlocked, setAutoPlayBlocked] = useState<boolean>(false)
    const [controlToast, setControlToast] = useState<string | null>(null)

    const videoRef = useRef<HTMLVideoElement | null>(null)
    const fullscreenVideoRef = useRef<HTMLVideoElement | null>(null)
    const mediaStreamRef = useRef<MediaStream | null>(null)
    const pcRef = useRef<RTCPeerConnection | null>(null)
    const unsubRef = useRef<(() => void) | null>(null)
    const statsTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
    const snapshotTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
    const audioCtxRef = useRef<AudioContext | null>(null)
    const audioRafRef = useRef<number | null>(null)
    const failCountRef = useRef<number>(0)

    // Keep activeCameraId synced if prop entityId changes
    useEffect(() => {
        setActiveCameraId(entityId)
        failCountRef.current = 0
    }, [entityId])

    // Native Android Keep-Screen-On toggle (always cleans up on unmount!)
    useEffect(() => {
        setKeepScreenOn(keepAwake)
        return () => {
            setKeepScreenOn(false)
        }
    }, [keepAwake])

    // Sync video element mute state & re-attach MediaStream when toggling fullscreen
    useEffect(() => {
        const targetEl = isFullscreen ? fullscreenVideoRef.current : videoRef.current
        if (targetEl && mediaStreamRef.current) {
            if (targetEl.srcObject !== mediaStreamRef.current) {
                targetEl.srcObject = mediaStreamRef.current
            }
            targetEl.muted = isMuted
            targetEl.play().then(() => {
                setAutoPlayBlocked(false)
            }).catch(() => {
                // If unmuted autoplay was blocked by WebView policy, play muted and show 1-tap unmute pill
                if (!isMuted) {
                    targetEl.muted = true
                    setIsMuted(true)
                    setAutoPlayBlocked(true)
                    targetEl.play().catch(() => {})
                }
            })
        }
    }, [isMuted, isFullscreen, streamMode])

    const stopAudioMeter = useCallback(() => {
        if (audioRafRef.current !== null) {
            cancelAnimationFrame(audioRafRef.current)
            audioRafRef.current = null
        }
        if (audioCtxRef.current) {
            audioCtxRef.current.close().catch(() => {})
            audioCtxRef.current = null
        }
        setAudioLevel(0)
    }, [])

    const startAudioMeter = useCallback((stream: MediaStream) => {
        stopAudioMeter()
        if (stream.getAudioTracks().length === 0) return
        try {
            const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
            if (!AudioCtx) return
            const ctx = new AudioCtx()
            const source = ctx.createMediaStreamSource(stream)
            const analyser = ctx.createAnalyser()
            analyser.fftSize = 256
            analyser.smoothingTimeConstant = 0.65
            source.connect(analyser)
            audioCtxRef.current = ctx

            const dataArr = new Uint8Array(analyser.frequencyBinCount)
            let lastUpdate = 0
            const tick = (ts: number) => {
                if (!audioCtxRef.current) return
                if (ts - lastUpdate > 90) {
                    lastUpdate = ts
                    analyser.getByteTimeDomainData(dataArr)
                    let sumSq = 0
                    for (let i = 0; i < dataArr.length; i++) {
                        const norm = (dataArr[i] - 128) / 128
                        sumSq += norm * norm
                    }
                    const rms = Math.sqrt(sumSq / dataArr.length)
                    const level = Math.min(100, Math.round(rms * 380))
                    setAudioLevel(level)
                }
                audioRafRef.current = requestAnimationFrame(tick)
            }
            audioRafRef.current = requestAnimationFrame(tick)
        } catch {
            // AudioContext optional — never block playback
        }
    }, [stopAudioMeter])

    const cleanupStream = useCallback(() => {
        if (statsTimerRef.current) {
            clearInterval(statsTimerRef.current)
            statsTimerRef.current = null
        }
        if (snapshotTimerRef.current) {
            clearInterval(snapshotTimerRef.current)
            snapshotTimerRef.current = null
        }
        stopAudioMeter()
        if (unsubRef.current) {
            try { unsubRef.current() } catch { }
            unsubRef.current = null
        }
        if (pcRef.current) {
            try { pcRef.current.close() } catch { }
            pcRef.current = null
        }
        if (mediaStreamRef.current) {
            mediaStreamRef.current.getTracks().forEach(t => { try { t.stop() } catch { } })
            mediaStreamRef.current = null
        }
        if (videoRef.current) videoRef.current.srcObject = null
        if (fullscreenVideoRef.current) fullscreenVideoRef.current.srcObject = null
        setLatencyMs(null)
        setFps(null)
        setHasAudioTrack(false)
    }, [stopAudioMeter])

    // Snapshot / MJPEG fallback starter (guaranteed live image even without WebRTC!)
    const startFallbackVisualFeed = useCallback((targetCamId: string, reason?: string) => {
        if (!activeConnection) {
            setStreamMode('error')
            setStatusNote('Geen actieve Home Assistant verbinding.')
            return
        }

        const camState = entityStates[targetCamId]
        const accessToken = camState?.attributes?.access_token
        const canUseDirectMjpeg =
            Boolean(accessToken) &&
            !(typeof window !== 'undefined' && window.location.protocol === 'https:' && /^http:\/\//i.test(activeConnection.api_url))

        if (canUseDirectMjpeg && accessToken) {
            const url = buildHAUrl(`/api/camera_proxy_stream/${encodeURIComponent(targetCamId)}?token=${encodeURIComponent(accessToken)}`, activeConnection.api_url)
            setMjpegUrl(url)
            setStreamMode('mjpeg')
            setStatusNote(reason ? `MJPEG live (${reason})` : 'MJPEG live stream')
            return
        }

        // Rapid CapacitorHttp snapshot loop (works everywhere, including local http:// Wi-Fi!)
        setStreamMode('snapshot')
        setStatusNote(reason ? `Live-beelden (${reason})` : 'Live-beelden (1s)')
        let inFlight = false
        const fetchOne = async () => {
            if (inFlight) return
            inFlight = true
            try {
                const snap = await fetchHACameraSnapshot(activeConnection.api_url, activeConnection.api_token, targetCamId)
                if (snap?.dataUrl) {
                    setSnapshotUrl(snap.dataUrl)
                }
            } catch { }
            finally { inFlight = false }
        }
        fetchOne()
        snapshotTimerRef.current = setInterval(fetchOne, 1100)
    }, [activeConnection, entityStates])

    // Primary Ultra-Low-Latency WebRTC Connection Effect (HA 2024.11+ go2rtc)
    useEffect(() => {
        let cancelled = false
        cleanupStream()
        setStreamMode('connecting')
        setSnapshotUrl(null)
        setMjpegUrl(null)
        setStatusNote(`WebRTC starten (${activeCameraId.replace('camera.', '')})...`)

        const startWebRTC = async () => {
            if (!activeConnection) {
                if (!cancelled) {
                    setStreamMode('error')
                    setStatusNote('Geen Home Assistant verbinding.')
                }
                return
            }

            // Ensure WebSocket is connected (including native Android ws:// on local Wi-Fi!)
            let ws = haWebSocket
            if (ws && !ws.isConnected()) {
                try {
                    await Promise.race([
                        ws.connect(),
                        new Promise((_, rej) => setTimeout(() => rej(new Error('WS connect timeout')), 4500))
                    ])
                } catch { }
            }

            if (cancelled) return

            if (!ws || !ws.isConnected()) {
                startFallbackVisualFeed(activeCameraId, 'WebSocket niet actief')
                return
            }

            // 1. Fetch ICE configuration from HA/go2rtc (optional, fast 2.5s timeout)
            let iceServers: RTCIceServer[] = [{ urls: ['stun:stun.l.google.com:19302'] }]
            try {
                const cfgRes = await ws.sendMessage({
                    type: 'camera/webrtc/get_client_config',
                    entity_id: activeCameraId
                }, 2500)
                const cfgServers = cfgRes?.result?.configuration?.iceServers
                if (Array.isArray(cfgServers) && cfgServers.length > 0) {
                    iceServers = cfgServers
                }
            } catch {
                // Default STUN works seamlessly on LAN + most NATs
            }

            if (cancelled) return

            // 2. Create RTCPeerConnection tuned for minimum possible latency
            const pc = new RTCPeerConnection({
                iceServers,
                bundlePolicy: 'max-bundle',
                rtcpMuxPolicy: 'require'
            })
            pcRef.current = pc

            const remoteStream = new MediaStream()
            mediaStreamRef.current = remoteStream

            // Request BOTH video + live audio (crucial for baby monitor!)
            pc.addTransceiver('video', { direction: 'recvonly' })
            pc.addTransceiver('audio', { direction: 'recvonly' })

            let sessionId: string | null = null
            let remoteDescSet = false
            const pendingLocalCandidates: RTCIceCandidateInit[] = []
            const pendingRemoteCandidates: RTCIceCandidateInit[] = []
            let connectTimeoutTimer: ReturnType<typeof setTimeout> | null = null
            let hasConnectedMedia = false

            const sendLocalCandidate = (cand: RTCIceCandidateInit) => {
                if (!sessionId || !ws?.isConnected()) return
                ws.sendMessage({
                    type: 'camera/webrtc/candidate',
                    entity_id: activeCameraId,
                    session_id: sessionId,
                    candidate: cand
                }, 5000).catch(() => {})
            }

            pc.onicecandidate = (ev) => {
                if (cancelled || !ev.candidate || !ev.candidate.candidate) return
                const candJson = ev.candidate.toJSON()
                if (sessionId) {
                    sendLocalCandidate(candJson)
                } else {
                    pendingLocalCandidates.push(candJson)
                }
            }

            pc.ontrack = (ev) => {
                if (cancelled) return
                // Zero-buffer ultra-low-latency hint on Chromium WebView receivers!
                try {
                    const rx: any = ev.receiver
                    if (rx && 'playoutDelayHint' in rx) rx.playoutDelayHint = 0
                    if (rx && 'jitterBufferTarget' in rx) rx.jitterBufferTarget = 0
                } catch { }

                if (ev.track) {
                    if (!remoteStream.getTracks().some(t => t.id === ev.track.id)) {
                        remoteStream.addTrack(ev.track)
                    }
                    if (ev.track.kind === 'audio') {
                        setHasAudioTrack(true)
                        startAudioMeter(remoteStream)
                    }
                }

                const el = isFullscreen ? fullscreenVideoRef.current : videoRef.current
                if (el && el.srcObject !== remoteStream) {
                    el.srcObject = remoteStream
                }
                if (el) {
                    el.muted = isMuted
                    el.play().then(() => {
                        setAutoPlayBlocked(false)
                    }).catch(() => {
                        el.muted = true
                        setIsMuted(true)
                        setAutoPlayBlocked(true)
                        el.play().catch(() => {})
                    })
                }

                if (!hasConnectedMedia) {
                    hasConnectedMedia = true
                    failCountRef.current = 0
                    if (connectTimeoutTimer) {
                        clearTimeout(connectTimeoutTimer)
                        connectTimeoutTimer = null
                    }
                    setStreamMode('webrtc')
                    setStatusNote('WebRTC ultra-low latency')
                }
            }

            const triggerFailover = (reason: string) => {
                if (cancelled) return
                if (connectTimeoutTimer) {
                    clearTimeout(connectTimeoutTimer)
                    connectTimeoutTimer = null
                }
                cleanupStream()

                // Auto-failover from primary local ONVIF camera -> CloudEdge backup camera if available!
                if (backupEntityId && activeCameraId !== backupEntityId && failCountRef.current < 1) {
                    failCountRef.current += 1
                    setStatusNote(`Lokaal niet bereikbaar (${reason}) — schakel naar backup...`)
                    setActiveCameraId(backupEntityId)
                    return
                }
                startFallbackVisualFeed(activeCameraId, reason)
            }

            pc.onconnectionstatechange = () => {
                if (cancelled) return
                const st = pc.connectionState
                if (st === 'connected') {
                    if (connectTimeoutTimer) {
                        clearTimeout(connectTimeoutTimer)
                        connectTimeoutTimer = null
                    }
                    setStreamMode('webrtc')
                    setStatusNote('WebRTC live')
                } else if (st === 'failed') {
                    triggerFailover('WebRTC verbroken')
                } else if (st === 'disconnected') {
                    setStatusNote('Herverbinden...')
                }
            }

            // 3. Create SDP offer & subscribe to HA camera/webrtc/offer
            try {
                const offer = await pc.createOffer()
                await pc.setLocalDescription(offer)
                if (cancelled) return

                connectTimeoutTimer = setTimeout(() => {
                    if (!cancelled && !hasConnectedMedia) {
                        triggerFailover('WebRTC timeout')
                    }
                }, 7500)

                const unsub = await ws.subscribeMessage(
                    {
                        type: 'camera/webrtc/offer',
                        entity_id: activeCameraId,
                        offer: offer.sdp
                    },
                    async (evt: any) => {
                        if (cancelled || !pcRef.current) return
                        try {
                            if (evt?.type === 'session' && evt.session_id) {
                                sessionId = evt.session_id
                                while (pendingLocalCandidates.length > 0) {
                                    const c = pendingLocalCandidates.shift()!
                                    sendLocalCandidate(c)
                                }
                            } else if (evt?.type === 'answer' && evt.answer) {
                                await pc.setRemoteDescription({ type: 'answer', sdp: evt.answer })
                                remoteDescSet = true
                                while (pendingRemoteCandidates.length > 0) {
                                    const rc = pendingRemoteCandidates.shift()!
                                    await pc.addIceCandidate(new RTCIceCandidate(rc)).catch(() => {})
                                }
                            } else if (evt?.type === 'candidate' && evt.candidate) {
                                const candObj = typeof evt.candidate === 'string'
                                    ? { candidate: evt.candidate, sdpMid: '0', sdpMLineIndex: 0 }
                                    : evt.candidate
                                if (candObj?.candidate) {
                                    if (remoteDescSet) {
                                        await pc.addIceCandidate(new RTCIceCandidate(candObj)).catch(() => {})
                                    } else {
                                        pendingRemoteCandidates.push(candObj)
                                    }
                                }
                            } else if (evt?.type === 'error') {
                                triggerFailover(evt.message || evt.code || 'Stream fout')
                            }
                        } catch (e: any) {
                            console.warn('[LiveCameraPlayer] WebRTC event handling error:', e)
                        }
                    },
                    8000
                )
                unsubRef.current = unsub

                // 4. Live latency & FPS telemetry via RTCPeerConnection.getStats()
                statsTimerRef.current = setInterval(async () => {
                    if (cancelled || !pcRef.current) return
                    try {
                        const stats = await pcRef.current.getStats()
                        let rttMs: number | null = null
                        let curFps: number | null = null
                        stats.forEach((report: any) => {
                            if (report.type === 'candidate-pair' && report.state === 'succeeded' && typeof report.currentRoundTripTime === 'number') {
                                rttMs = Math.round(report.currentRoundTripTime * 1000)
                            }
                            if (report.type === 'inbound-rtp' && report.kind === 'video') {
                                if (typeof report.framesPerSecond === 'number') {
                                    curFps = Math.round(report.framesPerSecond)
                                }
                                if (rttMs === null && typeof report.jitterBufferDelay === 'number' && typeof report.jitterBufferEmittedCount === 'number' && report.jitterBufferEmittedCount > 0) {
                                    rttMs = Math.round((report.jitterBufferDelay / report.jitterBufferEmittedCount) * 1000)
                                }
                            }
                        })
                        if (rttMs !== null) setLatencyMs(rttMs)
                        if (curFps !== null) setFps(curFps)
                    } catch { }
                }, 2000)
            } catch (err: any) {
                triggerFailover(err?.message || 'WebRTC niet ondersteund')
            }
        }

        startWebRTC()

        return () => {
            cancelled = true
            cleanupStream()
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeCameraId, activeConnection?.api_url, haWebSocket, reconnectNonce])

    const handleQuickControl = async (targetEid: string) => {
        if (!activeConnection) return
        const st = entityStates[targetEid]
        const domain = targetEid.split('.')[0]
        try {
            let service = 'toggle'
            if (domain === 'button') service = 'press'
            else if (domain === 'select') {
                const opts: string[] = Array.isArray(st?.attributes?.options) ? st.attributes.options : []
                if (opts.length > 0) {
                    const idx = opts.indexOf(st?.state)
                    const nextOpt = opts[(idx + 1) % opts.length]
                    await callHAService('select', 'select_option', { entity_id: targetEid, option: nextOpt }, activeConnection.api_url, activeConnection.api_token)
                    setControlToast(`🎛️ ${st?.attributes?.friendly_name || targetEid}: ${nextOpt}`)
                    setTimeout(() => setControlToast(null), 2000)
                    return
                }
            }
            await callHAService(domain, service, { entity_id: targetEid }, activeConnection.api_url, activeConnection.api_token)
            setControlToast(`✅ ${st?.attributes?.friendly_name || targetEid}`)
            setTimeout(() => setControlToast(null), 1800)
        } catch (e: any) {
            setControlToast(`❌ ${e?.message || 'Actie mislukt'}`)
            setTimeout(() => setControlToast(null), 2600)
        }
    }

    const camState = entityStates[activeCameraId]
    const resolvedTitle = title || camState?.attributes?.friendly_name || activeCameraId.replace('camera.', '').replace(/_/g, ' ')
    const isUsingBackup = Boolean(backupEntityId && activeCameraId === backupEntityId)

    const tempState = tempEntityId ? entityStates[tempEntityId] : undefined
    const humState = humidityEntityId ? entityStates[humidityEntityId] : undefined

    const toggleMute = () => {
        const nextMuted = !isMuted
        setIsMuted(nextMuted)
        setAutoPlayBlocked(false)
        if (!nextMuted && audioCtxRef.current?.state === 'suspended') {
            audioCtxRef.current.resume().catch(() => {})
        }
    }

    const renderPlayerCore = (fullMode: boolean) => (
        <div
            style={{
                position: 'relative',
                width: '100%',
                background: '#05070d',
                borderRadius: fullMode ? 0 : '16px',
                overflow: 'hidden',
                border: fullMode ? 'none' : '1px solid rgba(99, 102, 241, 0.35)',
                aspectRatio: fullMode ? undefined : (compact ? '16 / 9' : '16 / 10'),
                height: fullMode ? '100%' : undefined,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
            }}
        >
            {/* Live WebRTC Video Element */}
            <video
                ref={fullMode ? fullscreenVideoRef : videoRef}
                autoPlay
                playsInline
                muted={isMuted}
                style={{
                    width: '100%',
                    height: '100%',
                    objectFit: fullMode ? 'contain' : 'cover',
                    display: streamMode === 'webrtc' ? 'block' : 'none',
                    background: '#000'
                }}
            />

            {/* MJPEG Fallback */}
            {streamMode === 'mjpeg' && mjpegUrl && (
                <img
                    src={mjpegUrl}
                    alt={resolvedTitle}
                    style={{ width: '100%', height: '100%', objectFit: fullMode ? 'contain' : 'cover' }}
                />
            )}

            {/* Rapid Snapshot Fallback */}
            {streamMode === 'snapshot' && snapshotUrl && (
                <img
                    src={snapshotUrl}
                    alt={resolvedTitle}
                    style={{ width: '100%', height: '100%', objectFit: fullMode ? 'contain' : 'cover' }}
                />
            )}

            {/* Connecting / Error Overlay */}
            {(streamMode === 'connecting' || (streamMode === 'snapshot' && !snapshotUrl) || streamMode === 'error') && (
                <div style={{
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '8px',
                    padding: '16px',
                    textAlign: 'center',
                    color: '#e2e8f0',
                    background: 'radial-gradient(circle at center, rgba(30,41,59,0.75), rgba(5,7,13,0.95))'
                }}>
                    <div style={{ fontSize: '1.8rem' }}>{streamMode === 'error' ? '⚠️' : '📡'}</div>
                    <div style={{ fontSize: '0.84rem', fontWeight: 600 }}>{statusNote}</div>
                    {streamMode === 'error' && (
                        <button
                            type="button"
                            onClick={() => setReconnectNonce(n => n + 1)}
                            style={{
                                marginTop: '4px',
                                padding: '6px 14px',
                                borderRadius: '999px',
                                border: 'none',
                                background: '#4f46e5',
                                color: '#fff',
                                fontSize: '0.78rem',
                                fontWeight: 600,
                                cursor: 'pointer'
                            }}
                        >
                            🔄 Opnieuw verbinden
                        </button>
                    )}
                </div>
            )}

            {/* Top Floating Status + Sensor Pills */}
            <div style={{
                position: 'absolute',
                top: fullMode ? '16px' : '8px',
                left: '10px',
                right: '10px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '6px',
                pointerEvents: 'none'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', pointerEvents: 'auto' }}>
                    <span style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '5px',
                        padding: '3px 9px',
                        borderRadius: '999px',
                        background: 'rgba(0, 0, 0, 0.65)',
                        backdropFilter: 'blur(8px)',
                        color: '#ffffff',
                        fontSize: '0.7rem',
                        fontWeight: 700,
                        border: '1px solid rgba(255,255,255,0.12)'
                    }}>
                        <span style={{
                            width: '7px',
                            height: '7px',
                            borderRadius: '50%',
                            background: streamMode === 'webrtc' ? '#22c55e' : streamMode === 'error' ? '#ef4444' : '#f59e0b',
                            boxShadow: streamMode === 'webrtc' ? '0 0 8px #22c55e' : undefined
                        }} />
                        {streamMode === 'webrtc'
                            ? `LIVE • WebRTC${latencyMs !== null ? ` • ${latencyMs}ms` : ''}${fps !== null && !compact ? ` • ${fps}fps` : ''}`
                            : streamMode === 'mjpeg'
                                ? 'LIVE • MJPEG'
                                : streamMode === 'snapshot'
                                    ? 'LIVE • Snapshot'
                                    : 'Verbinden...'}
                    </span>

                    {showEnvironmentalOverlay && tempState && !isNaN(parseFloat(tempState.state)) && (
                        <span style={{
                            padding: '3px 8px',
                            borderRadius: '999px',
                            background: 'rgba(0,0,0,0.62)',
                            backdropFilter: 'blur(8px)',
                            color: '#fde68a',
                            fontSize: '0.7rem',
                            fontWeight: 600
                        }}>
                            🌡️ {tempState.state}{tempState.attributes?.unit_of_measurement || '°C'}
                        </span>
                    )}
                    {showEnvironmentalOverlay && humState && !isNaN(parseFloat(humState.state)) && (
                        <span style={{
                            padding: '3px 8px',
                            borderRadius: '999px',
                            background: 'rgba(0,0,0,0.62)',
                            backdropFilter: 'blur(8px)',
                            color: '#93c5fd',
                            fontSize: '0.7rem',
                            fontWeight: 600
                        }}>
                            💧 {humState.state}{humState.attributes?.unit_of_measurement || '%'}
                        </span>
                    )}
                </div>

                {/* Live Audio Level Bars (visible even when muted so you SEE crying/noise!) */}
                {hasAudioTrack && (
                    <div
                        title="Live geluidsniveau babykamer"
                        style={{
                            display: 'inline-flex',
                            alignItems: 'flex-end',
                            gap: '2px',
                            height: '18px',
                            padding: '3px 7px',
                            borderRadius: '999px',
                            background: 'rgba(0,0,0,0.65)',
                            backdropFilter: 'blur(8px)'
                        }}
                    >
                        {[15, 32, 50, 70, 88].map((threshold, idx) => {
                            const active = audioLevel >= threshold
                            const barColor = idx >= 4 ? '#ef4444' : idx >= 2 ? '#f59e0b' : '#22c55e'
                            return (
                                <span
                                    key={threshold}
                                    style={{
                                        width: '3px',
                                        height: `${5 + idx * 2}px`,
                                        borderRadius: '2px',
                                        background: active ? barColor : 'rgba(255,255,255,0.22)',
                                        transition: 'background 90ms linear'
                                    }}
                                />
                            )
                        })}
                    </div>
                )}
            </div>

            {/* Unmute prompt if WebView blocked unmuted autoplay */}
            {autoPlayBlocked && streamMode === 'webrtc' && (
                <button
                    type="button"
                    onClick={toggleMute}
                    style={{
                        position: 'absolute',
                        bottom: '52px',
                        left: '50%',
                        transform: 'translateX(-50%)',
                        padding: '7px 14px',
                        borderRadius: '999px',
                        border: '1px solid rgba(255,255,255,0.25)',
                        background: 'rgba(79, 70, 229, 0.92)',
                        color: '#ffffff',
                        fontSize: '0.78rem',
                        fontWeight: 700,
                        cursor: 'pointer',
                        boxShadow: '0 4px 16px rgba(0,0,0,0.45)'
                    }}
                >
                    🔊 Tik om live geluid aan te zetten
                </button>
            )}

            {/* Bottom Floating Control Bar */}
            <div style={{
                position: 'absolute',
                bottom: fullMode ? '20px' : '8px',
                left: '8px',
                right: '8px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '6px',
                flexWrap: 'wrap'
            }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <button
                        type="button"
                        onClick={toggleMute}
                        style={{
                            padding: '6px 10px',
                            borderRadius: '999px',
                            border: '1px solid rgba(255,255,255,0.16)',
                            background: isMuted ? 'rgba(0,0,0,0.68)' : 'rgba(16, 185, 129, 0.85)',
                            color: '#ffffff',
                            fontSize: '0.74rem',
                            fontWeight: 700,
                            cursor: 'pointer',
                            backdropFilter: 'blur(8px)'
                        }}
                    >
                        {isMuted ? '🔇 Geluid uit' : '🔊 Geluid aan'}
                    </button>

                    {backupEntityId && (
                        <button
                            type="button"
                            onClick={() => {
                                failCountRef.current = 0
                                setActiveCameraId(prev => prev === entityId ? backupEntityId : entityId)
                            }}
                            style={{
                                padding: '6px 10px',
                                borderRadius: '999px',
                                border: '1px solid rgba(255,255,255,0.16)',
                                background: isUsingBackup ? 'rgba(245, 158, 11, 0.82)' : 'rgba(0,0,0,0.68)',
                                color: '#ffffff',
                                fontSize: '0.72rem',
                                fontWeight: 600,
                                cursor: 'pointer',
                                backdropFilter: 'blur(8px)'
                            }}
                            title="Wissel tussen lokale ONVIF-stream en backup-stream"
                        >
                            {isUsingBackup ? '☁️ Backup' : '📡 Lokaal'}
                        </button>
                    )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <button
                        type="button"
                        onClick={() => setKeepAwake(v => !v)}
                        title="Scherm aan houden tijdens kijken"
                        style={{
                            padding: '6px 9px',
                            borderRadius: '999px',
                            border: '1px solid rgba(255,255,255,0.16)',
                            background: keepAwake ? 'rgba(245, 158, 11, 0.85)' : 'rgba(0,0,0,0.68)',
                            color: '#ffffff',
                            fontSize: '0.72rem',
                            fontWeight: 600,
                            cursor: 'pointer',
                            backdropFilter: 'blur(8px)'
                        }}
                    >
                        {keepAwake ? '☀️ Aan' : '🌙'}
                    </button>

                    <button
                        type="button"
                        onClick={() => {
                            failCountRef.current = 0
                            setReconnectNonce(n => n + 1)
                        }}
                        title="Stream herverbinden"
                        style={{
                            padding: '6px 9px',
                            borderRadius: '999px',
                            border: '1px solid rgba(255,255,255,0.16)',
                            background: 'rgba(0,0,0,0.68)',
                            color: '#ffffff',
                            fontSize: '0.74rem',
                            cursor: 'pointer',
                            backdropFilter: 'blur(8px)'
                        }}
                    >
                        🔄
                    </button>

                    <button
                        type="button"
                        onClick={() => setIsFullscreen(v => !v)}
                        title={fullMode ? 'Sluit volledig scherm' : 'Volledig scherm'}
                        style={{
                            padding: '6px 10px',
                            borderRadius: '999px',
                            border: '1px solid rgba(255,255,255,0.16)',
                            background: 'rgba(0,0,0,0.68)',
                            color: '#ffffff',
                            fontSize: '0.74rem',
                            fontWeight: 700,
                            cursor: 'pointer',
                            backdropFilter: 'blur(8px)'
                        }}
                    >
                        {fullMode ? '✕' : '⛶'}
                    </button>
                </div>
            </div>
        </div>
    )

    return (
        <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {!compact && onClose && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <div style={{ fontWeight: 700, fontSize: '0.96rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span>🍼</span>
                        <span>{resolvedTitle}</span>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        style={{
                            padding: '5px 10px',
                            borderRadius: '8px',
                            border: '1px solid var(--border, rgba(255,255,255,0.14))',
                            background: 'rgba(255,255,255,0.06)',
                            color: 'var(--text-primary, #fff)',
                            fontSize: '0.8rem',
                            cursor: 'pointer'
                        }}
                    >
                        ✕ Sluiten
                    </button>
                </div>
            )}

            {renderPlayerCore(false)}

            {/* Optional Quick Controls Strip (Status-LED, auto-tracking, 180° flip, etc.) */}
            {showQuickControls && controlEntityIds && controlEntityIds.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                    {controlEntityIds.slice(0, 8).map(eid => {
                        const st = entityStates[eid]
                        if (!st) return null
                        const isOn = ['on', 'true', 'active'].includes(String(st.state || '').toLowerCase())
                        const shortLabel = (st.attributes?.friendly_name || eid.split('.')[1] || eid)
                            .replace(/^(b-?care|babyfoon|babykamer)\s+/i, '')
                        return (
                            <button
                                key={eid}
                                type="button"
                                onClick={() => handleQuickControl(eid)}
                                style={{
                                    padding: '6px 10px',
                                    borderRadius: '10px',
                                    border: isOn ? '1px solid rgba(99, 102, 241, 0.7)' : '1px solid rgba(255,255,255,0.12)',
                                    background: isOn ? 'rgba(99, 102, 241, 0.25)' : 'rgba(255,255,255,0.05)',
                                    color: '#ffffff',
                                    fontSize: '0.73rem',
                                    fontWeight: 600,
                                    cursor: 'pointer'
                                }}
                            >
                                {isOn ? '● ' : ''}{shortLabel}
                            </button>
                        )
                    })}
                </div>
            )}

            {controlToast && (
                <div style={{ fontSize: '0.74rem', color: '#a5b4fc' }}>{controlToast}</div>
            )}

            {/* Fullscreen Overlay Modal */}
            {isFullscreen && (
                <div
                    style={{
                        position: 'fixed',
                        inset: 0,
                        zIndex: 9999,
                        background: '#000000',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center'
                    }}
                >
                    {renderPlayerCore(true)}
                </div>
            )}
        </div>
    )
}
