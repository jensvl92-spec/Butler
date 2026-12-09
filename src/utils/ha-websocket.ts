import { Capacitor, registerPlugin, PluginListenerHandle } from '@capacitor/core'
import { normalizeHAUrl, sanitizeHAToken } from './home-assistant'

export type HAEventType = 'state_changed' | 'auth_required' | 'auth_ok' | 'auth_invalid' | 'result' | 'pong'

export interface HAEvent {
    type: HAEventType
    event?: {
        event_type: string
        data: {
            entity_id: string
            new_state: any
            old_state: any
        }
        origin: string
        time_fired: string
    }
    id?: number
    result?: any
    success?: boolean
    error?: {
        code: string
        message: string
    }
}

interface QueuedMessage {
    id: number
    serialized: string
}

interface NativeWebSocketPluginInterface {
    connect(opts: { id: string; url: string }): Promise<{ id: string }>
    send(opts: { id: string; data: string }): Promise<void>
    close(opts: { id: string }): Promise<void>
    addListener(eventName: 'wsOpen', listenerFunc: (evt: { id: string }) => void): Promise<PluginListenerHandle>
    addListener(eventName: 'wsMessage', listenerFunc: (evt: { id: string; data: string }) => void): Promise<PluginListenerHandle>
    addListener(eventName: 'wsClose', listenerFunc: (evt: { id: string }) => void): Promise<PluginListenerHandle>
    addListener(eventName: 'wsError', listenerFunc: (evt: { id: string; message?: string }) => void): Promise<PluginListenerHandle>
}

const NativeWebSocketPlugin = registerPlugin<NativeWebSocketPluginInterface>('NativeWebSocketPlugin')

interface TransportAdapter {
    readyState: number
    send: (data: string) => void
    close: () => void
}

let nativeSocketSeq = 1

export class HAWebSocket {
    private ws: TransportAdapter | null = null
    private nativeListeners: PluginListenerHandle[] = []
    private url: string
    private token: string
    private idCounter = 1
    // Store resolve/reject for pending commands
    private pendingRequests = new Map<number, { resolve: (res: any) => void, reject: (err: any) => void }>()
    private onStateChange: (entityId: string, newState: any) => void
    private onReady?: () => void
    private connectionPromise: Promise<void> | null = null
    private authenticated = false

    // Message Queue for buffering commands only during active auth handshake (evicted on timeout/close!)
    private messageQueue: QueuedMessage[] = []

    // Auto-reconnect & heartbeat properties
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null
    private reconnectAttempts = 0
    private maxReconnectAttempts = 12
    private isClosedExplicitly = false

    // Generic Event Subscriptions (ID -> mutable handle updated in-place on reconnect)
    private eventSubscriptions = new Map<number, { id: number; eventType: string; callback: (event: any) => void }>()
    // Direct Subscription-Command Listeners (e.g. camera/webrtc/offer -> session/answer/candidate events)
    private messageSubscriptions = new Map<number, (event: any) => void>()

    // Network/visibility recovery handlers
    private boundOnlineHandler: () => void
    private boundVisibilityHandler: () => void

    constructor(url: string, token: string, onStateChange: (id: string, state: any) => void, onReady?: () => void) {
        const cleanBase = normalizeHAUrl(url || '')
        let wsUrl = cleanBase.replace(/^http(s?):\/\//i, 'ws$1://')
        if (!/^wss?:\/\//i.test(wsUrl)) {
            wsUrl = `ws://${wsUrl}`
        }
        wsUrl += '/api/websocket'

        this.url = wsUrl
        this.token = sanitizeHAToken(token)
        this.onStateChange = onStateChange
        this.onReady = onReady

        this.boundOnlineHandler = () => {
            if (!this.isClosedExplicitly && !this.isConnected()) {
                this.reconnectAttempts = 0
                this.connect().catch(() => {})
            }
        }
        this.boundVisibilityHandler = () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible' && !this.isClosedExplicitly && !this.isConnected()) {
                this.reconnectAttempts = 0
                this.connect().catch(() => {})
            }
        }

        if (typeof window !== 'undefined') {
            window.addEventListener('online', this.boundOnlineHandler)
            document.addEventListener('visibilitychange', this.boundVisibilityHandler)
        }
    }

    private shouldUseNativeBridge(): boolean {
        return (
            Capacitor.isNativePlatform() &&
            typeof window !== 'undefined' &&
            window.location.protocol === 'https:' &&
            this.url.startsWith('ws://')
        )
    }

    private cleanupNativeListeners() {
        const handles = this.nativeListeners
        this.nativeListeners = []
        handles.forEach(h => {
            try { h.remove() } catch { }
        })
    }

    connect(): Promise<void> {
        if (this.isConnected()) return Promise.resolve()
        if (this.connectionPromise) return this.connectionPromise

        this.connectionPromise = new Promise((resolve, reject) => {
            let settled = false
            const safeResolve = () => {
                if (!settled) {
                    settled = true
                    resolve()
                }
            }
            const safeReject = (err: any) => {
                if (!settled) {
                    settled = true
                    this.connectionPromise = null
                    reject(err)
                }
            }

            const handleClose = (closingTransport?: TransportAdapter) => {
                // Ignore stale close events from an older superseded socket!
                if (closingTransport && this.ws && this.ws !== closingTransport) {
                    return
                }
                console.log('🔌 WS Closed')
                const wasAuthenticated = this.authenticated
                this.authenticated = false
                this.connectionPromise = null
                this.stopHeartbeat()
                this.cleanupNativeListeners()
                if (this.ws) this.ws.readyState = WebSocket.CLOSED

                // Reject all pending requests AND evict queued commands so stale commands never ghost-execute on reconnect!
                this.pendingRequests.forEach((p) => p.reject(new Error('WebSocket closed')))
                this.pendingRequests.clear()
                this.messageSubscriptions.clear()
                this.messageQueue = []

                if (!wasAuthenticated) {
                    safeReject(new Error('WebSocket closed before authentication'))
                }

                if (!this.isClosedExplicitly) {
                    this.scheduleReconnect()
                }
            }

            const handleRawMessage = (raw: string) => {
                try {
                    const message = JSON.parse(raw)
                    this.handleMessage(message, safeResolve, safeReject)
                } catch (e) {
                    console.error('Error parsing WS message', e)
                }
            }

            console.log('🔌 Connecting to HA WebSocket:', this.url)
            this.isClosedExplicitly = false

            if (this.shouldUseNativeBridge()) {
                // Native Android Kotlin WebSocket bridge: connects cleanly to local Wi-Fi ws:// even from https://localhost!
                const socketId = `ha-ws-${nativeSocketSeq++}`
                const adapter: TransportAdapter = {
                    readyState: WebSocket.CONNECTING,
                    send: (data: string) => {
                        NativeWebSocketPlugin.send({ id: socketId, data }).catch(err => {
                            console.warn('🔌 Native WS send failed:', err)
                        })
                    },
                    close: () => {
                        adapter.readyState = WebSocket.CLOSED
                        NativeWebSocketPlugin.close({ id: socketId }).catch(() => {})
                    }
                }
                this.ws = adapter

                Promise.all([
                    NativeWebSocketPlugin.addListener('wsOpen', (evt) => {
                        if (evt.id !== socketId) return
                        adapter.readyState = WebSocket.OPEN
                        this.reconnectAttempts = 0
                        console.log('🔌 Native WS Open (local Wi-Fi)')
                    }),
                    NativeWebSocketPlugin.addListener('wsMessage', (evt) => {
                        if (evt.id !== socketId) return
                        handleRawMessage(evt.data)
                    }),
                    NativeWebSocketPlugin.addListener('wsError', (evt) => {
                        if (evt.id !== socketId) return
                        console.error('🔌 Native WS Error:', evt.message)
                        if (!this.authenticated) safeReject(new Error(evt.message || 'Native WebSocket error'))
                    }),
                    NativeWebSocketPlugin.addListener('wsClose', (evt) => {
                        if (evt.id !== socketId) return
                        handleClose(adapter)
                    })
                ]).then((handles) => {
                    if (this.isClosedExplicitly || this.ws !== adapter) {
                        handles.forEach(h => h.remove().catch(() => {}))
                        return
                    }
                    this.nativeListeners = handles
                    return NativeWebSocketPlugin.connect({ id: socketId, url: this.url })
                }).then((connectRes) => {
                    if (!connectRes) return
                    if (this.isClosedExplicitly || this.ws !== adapter) {
                        NativeWebSocketPlugin.close({ id: socketId }).catch(() => {})
                        return
                    }
                    if (adapter.readyState === WebSocket.CONNECTING) {
                        adapter.readyState = WebSocket.OPEN
                    }
                }).catch((err) => {
                    console.error('🔌 Native WS connect error:', err)
                    adapter.readyState = WebSocket.CLOSED
                    if (this.ws === adapter) {
                        this.cleanupNativeListeners()
                        this.connectionPromise = null
                        safeReject(err)
                        if (!this.isClosedExplicitly) this.scheduleReconnect()
                    }
                })
                return
            }

            let rawWs: WebSocket
            try {
                rawWs = new WebSocket(this.url)
            } catch (e) {
                console.error('Failed to create WebSocket', e)
                safeReject(e)
                this.scheduleReconnect()
                return
            }

            const browserAdapter: TransportAdapter = {
                get readyState() { return rawWs.readyState },
                set readyState(_v: number) { },
                send: (data: string) => rawWs.send(data),
                close: () => rawWs.close()
            }
            this.ws = browserAdapter

            rawWs.onopen = () => {
                console.log('🔌 WS Open')
                this.reconnectAttempts = 0
            }

            rawWs.onmessage = (event) => {
                handleRawMessage(event.data)
            }

            rawWs.onerror = (error) => {
                console.error('🔌 WS Error:', error)
                if (!this.authenticated) safeReject(error)
            }

            rawWs.onclose = () => {
                handleClose(browserAdapter)
            }
        })

        return this.connectionPromise
    }

    private startHeartbeat() {
        this.stopHeartbeat()
        this.heartbeatTimer = setInterval(() => {
            if (!this.isConnected()) {
                this.stopHeartbeat()
                return
            }
            this.sendMessage({ type: 'ping' }, 6000).catch(() => {
                console.warn('🔌 WS Heartbeat timeout — forcing reconnect')
                try {
                    this.ws?.close()
                } catch { }
            })
        }, 30000)
    }

    private stopHeartbeat() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer)
            this.heartbeatTimer = null
        }
    }

    private scheduleReconnect() {
        if (this.isClosedExplicitly) return
        if (this.reconnectAttempts >= this.maxReconnectAttempts) {
            console.warn('🔌 Max reconnect attempts reached (will retry on network/app resume)')
            return
        }

        const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000)
        console.log(`🔌 Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts + 1}/${this.maxReconnectAttempts})...`)

        if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
        this.reconnectTimer = setTimeout(() => {
            this.reconnectAttempts++
            this.connect().catch(() => {})
        }, delay)
    }

    private handleMessage(message: any, resolve: () => void, reject: (err: any) => void) {
        if (message.type === 'auth_required') {
            this.sendAuth()
            return
        }

        if (message.type === 'auth_ok') {
            this.authenticated = true
            this.startHeartbeat()
            import('./logger').then(({ logger }) => logger.info('✅ Auth OK - Re-subscribing & Refreshing State'))
            this.subscribeStateChanges()
            this.resubscribeGenericEvents()
            this.flushQueue()
            if (this.onReady) this.onReady()
            resolve()
            return
        }

        if (message.type === 'auth_invalid') {
            console.error('Auth Invalid:', message.message)
            this.isClosedExplicitly = true
            this.ws?.close()
            reject(new Error(message.message || 'Authentication invalid'))
            return
        }

        if (message.type === 'pong' && message.id && this.pendingRequests.has(message.id)) {
            const req = this.pendingRequests.get(message.id)!
            this.pendingRequests.delete(message.id)
            req.resolve(message)
            return
        }

        // Command Results
        if (message.id && this.pendingRequests.has(message.id)) {
            const { resolve: reqResolve, reject: reqReject } = this.pendingRequests.get(message.id)!
            this.pendingRequests.delete(message.id)

            if (message.success === false) {
                this.messageSubscriptions.delete(message.id)
                reqReject(new Error(message.error?.message || 'Command failed'))
            } else {
                reqResolve(message)
            }
            return
        }

        // Events (both generic eventSubscriptions AND command-scoped messageSubscriptions like camera/webrtc/offer!)
        if (message.type === 'event' && message.event !== undefined) {
            if (message.id && this.messageSubscriptions.has(message.id)) {
                try {
                    this.messageSubscriptions.get(message.id)!(message.event)
                } catch (e) {
                    console.error('Error in messageSubscription callback:', e)
                }
            }

            if (message.id && this.eventSubscriptions.has(message.id)) {
                this.eventSubscriptions.get(message.id)!.callback(message.event)
            }

            if (message.event?.event_type === 'state_changed') {
                const { entity_id, new_state } = message.event.data
                this.onStateChange(entity_id, new_state)
            }
        }
    }

    private sendAuth() {
        if (this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({
                type: 'auth',
                access_token: this.token
            }))
        }
    }

    private subscribeStateChanges() {
        import('./logger').then(({ logger }) => {
            logger.info('🔌 Subscribing to state_changed events')
            this.sendMessage({
                type: 'subscribe_events',
                event_type: 'state_changed'
            }).then(() => logger.info('✅ Subscribed to state_changed'))
                .catch(err => logger.error('❌ Subscription Failed', err))
        })
    }

    private resubscribeGenericEvents() {
        const existing = Array.from(this.eventSubscriptions.values())
        this.eventSubscriptions.clear()
        existing.forEach((handle) => {
            this.sendMessage({
                type: 'subscribe_events',
                event_type: handle.eventType
            }).then((result) => {
                handle.id = result.id
                this.eventSubscriptions.set(handle.id, handle)
            }).catch(() => {})
        })
    }

    private flushQueue() {
        while (this.messageQueue.length > 0) {
            const item = this.messageQueue.shift()
            if (item && this.pendingRequests.has(item.id) && this.ws?.readyState === WebSocket.OPEN) {
                this.ws.send(item.serialized)
            }
        }
    }

    public sendMessage(payload: any, timeoutMs = 10000): Promise<any> {
        return new Promise((resolve, reject) => {
            const id = this.idCounter++

            const timeout = setTimeout(() => {
                if (this.pendingRequests.has(id)) {
                    this.pendingRequests.delete(id)
                    this.messageQueue = this.messageQueue.filter(m => m.id !== id)
                    console.warn(`⏱️ WebSocket timeout after ${timeoutMs}ms for message ID ${id}`)
                    reject(new Error(`WebSocket timeout after ${timeoutMs}ms`))
                }
            }, timeoutMs)

            this.pendingRequests.set(id, {
                resolve: (res) => { clearTimeout(timeout); resolve(res) },
                reject: (err) => { clearTimeout(timeout); reject(err) }
            })

            const serialized = JSON.stringify({
                id,
                ...payload
            })

            if (this.isConnected()) {
                this.ws!.send(serialized)
            } else {
                console.warn(`⚠️ WS Not Ready (Auth: ${this.authenticated}, State: ${this.ws?.readyState}). Buffering message ID ${id}`)
                this.messageQueue.push({ id, serialized })

                if (!this.isClosedExplicitly && (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING)) {
                    this.connect().catch(() => {})
                }
            }
        })
    }

    /**
     * Subscription-style HA WebSocket command (e.g. camera/webrtc/offer).
     * Registers the event handler BEFORE sending so zero early events are missed!
     */
    public async subscribeMessage(
        payload: any,
        callback: (event: any) => void,
        timeoutMs = 12000
    ): Promise<() => void> {
        const id = this.idCounter++
        this.messageSubscriptions.set(id, callback)

        try {
            await new Promise((resolve, reject) => {
                const timeout = setTimeout(() => {
                    if (this.pendingRequests.has(id)) {
                        this.pendingRequests.delete(id)
                        this.messageQueue = this.messageQueue.filter(m => m.id !== id)
                        reject(new Error(`WebSocket subscribeMessage timeout after ${timeoutMs}ms`))
                    }
                }, timeoutMs)

                this.pendingRequests.set(id, {
                    resolve: (res) => { clearTimeout(timeout); resolve(res) },
                    reject: (err) => { clearTimeout(timeout); reject(err) }
                })

                const serialized = JSON.stringify({ id, ...payload })
                if (this.isConnected()) {
                    this.ws!.send(serialized)
                } else {
                    this.messageQueue.push({ id, serialized })
                    if (!this.isClosedExplicitly && (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING)) {
                        this.connect().catch(() => {})
                    }
                }
            })

            return () => {
                if (this.messageSubscriptions.has(id)) {
                    this.messageSubscriptions.delete(id)
                    if (this.isConnected()) {
                        this.sendMessage({
                            type: 'unsubscribe_events',
                            subscription: id
                        }, 3000).catch(() => {})
                    }
                }
            }
        } catch (err) {
            this.messageSubscriptions.delete(id)
            throw err
        }
    }

    public isConnected(): boolean {
        return this.ws?.readyState === WebSocket.OPEN && this.authenticated
    }

    public getStatus(): string {
        return `Authenticated: ${this.authenticated}, ReadyState: ${this.ws?.readyState}, Queue: ${this.messageQueue.length}`
    }

    public async subscribeEvents(eventType: string, callback: (event: any) => void): Promise<() => void> {
        try {
            const result = await this.sendMessage({
                type: 'subscribe_events',
                event_type: eventType
            })

            const handle = { id: result.id, eventType, callback }
            this.eventSubscriptions.set(handle.id, handle)

            return () => {
                const currentId = handle.id
                if (this.eventSubscriptions.has(currentId)) {
                    this.eventSubscriptions.delete(currentId)
                    if (this.isConnected()) {
                        this.sendMessage({
                            type: 'unsubscribe_events',
                            subscription: currentId
                        }, 3000).catch(() => {})
                    }
                }
            }
        } catch (e) {
            console.error(`❌ Failed to subscribe to ${eventType}`, e)
            throw e
        }
    }

    public close() {
        this.isClosedExplicitly = true
        this.stopHeartbeat()
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer)
            this.reconnectTimer = null
        }
        this.messageQueue = []
        this.pendingRequests.forEach((p) => p.reject(new Error('WebSocket closed explicitly')))
        this.pendingRequests.clear()
        this.eventSubscriptions.clear()
        this.messageSubscriptions.clear()
        this.cleanupNativeListeners()
        if (typeof window !== 'undefined') {
            window.removeEventListener('online', this.boundOnlineHandler)
            document.removeEventListener('visibilitychange', this.boundVisibilityHandler)
        }
        try {
            this.ws?.close()
        } catch { }
        this.ws = null
        this.authenticated = false
        this.connectionPromise = null
    }
}
