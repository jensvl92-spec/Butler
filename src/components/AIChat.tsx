import React, { useEffect, useRef, useState } from 'react'
import { registerPlugin } from '@capacitor/core'
import { useApp } from '../lib/AppContext'
import { useAIChatLogic } from '../lib/hooks/useAIChatLogic'
import { useDeepgramVoice } from '../lib/hooks/useDeepgramVoice'
import { supabase } from '../lib/supabase'
import { saveHAAutomation, manageHATodoItem } from '../utils/ha-api'
import {
  startNativeTimer,
  openExternalUrl,
  openTurnByTurnNavigation,
  prepareAttachmentFromFile,
  consumePendingShare,
  consumePendingNfc,
  addShareAndNfcListeners,
  getNfcMappings,
  saveNfcMapping,
  SharedPayload,
  ScannedNfcTag
} from '../lib/services/deviceControlService'
import { LiveCameraPlayer } from './LiveCameraPlayer'
import { SettingsProposalCard, SecureSetupCard } from './SettingsProposalCard'
import { SetupSuggestionBanner } from './SetupSuggestionBanner'
import { NotificationReplyProposalCard, PhonePermissionCard } from './PhoneActionCards'

import { isAndroidNative } from '../utils/platform'
import { getChartTypeDisplayLabel, normalizeChartType } from '../utils/chartTransforms'
import { scrollToGraphCard, clearAllGraphsConfirmed, undoLastGraphChange } from '../utils/graphStore'
// @ts-ignore
import { logger } from '../utils/logger'

// FloatingButton plugin interface for checking voice input intent
interface FloatingButtonPlugin {
  checkPendingVoiceInput(): Promise<{ pending: boolean }>;
}

const FloatingButton = registerPlugin<FloatingButtonPlugin>('FloatingButton');

const GraphClearProposalCard: React.FC<{
  data: { proposal_id?: string; count: number; titles?: string[] };
}> = ({ data }) => {
  const [status, setStatus] = useState<'pending' | 'cleared' | 'cancelled' | 'undone'>('pending');
  const [removedCount, setRemovedCount] = useState<number>(data.count || 0);
  const titles = Array.isArray(data.titles) ? data.titles : [];

  return (
    <div
      className="chat-widget-card"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '9px',
        padding: '12px 14px',
        borderRadius: '14px',
        background: status === 'cleared'
          ? 'rgba(239, 68, 68, 0.12)'
          : status === 'undone'
            ? 'rgba(16, 185, 129, 0.14)'
            : 'rgba(245, 158, 11, 0.12)',
        border: status === 'cleared'
          ? '1px solid rgba(239, 68, 68, 0.38)'
          : status === 'undone'
            ? '1px solid rgba(16, 185, 129, 0.38)'
            : '1px solid rgba(245, 158, 11, 0.42)'
      }}
    >
      <div style={{ fontSize: '0.86rem', fontWeight: 700, color: status === 'undone' ? '#6ee7b7' : status === 'cleared' ? '#fca5a5' : '#fde68a' }}>
        {status === 'pending' && `🗑️ Alle ${data.count} grafieken wissen?`}
        {status === 'cleared' && `✅ Alle ${removedCount} grafieken gewist`}
        {status === 'undone' && `↩️ Alle ${removedCount} grafieken hersteld!`}
        {status === 'cancelled' && '🛡️ Geannuleerd — alle grafieken behouden'}
      </div>

      {status === 'pending' && titles.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '0.76rem', color: '#cbd5e1', display: 'flex', flexDirection: 'column', gap: '2px' }}>
          {titles.slice(0, 6).map((t, idx) => (
            <li key={idx}>{t}</li>
          ))}
          {titles.length > 6 && <li>…en nog {titles.length - 6} andere</li>}
        </ul>
      )}

      {status === 'pending' && (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => {
              const res = clearAllGraphsConfirmed();
              setRemovedCount(res.removedCount);
              setStatus('cleared');
            }}
            style={{
              flex: 1,
              minWidth: '140px',
              padding: '7px 12px',
              borderRadius: '9px',
              border: 'none',
              background: 'linear-gradient(135deg, #ef4444, #dc2626)',
              color: '#ffffff',
              fontSize: '0.78rem',
              fontWeight: 700,
              cursor: 'pointer'
            }}
          >
            🗑️ Ja, wis alle {data.count} grafieken
          </button>
          <button
            type="button"
            onClick={() => setStatus('cancelled')}
            style={{
              padding: '7px 12px',
              borderRadius: '9px',
              border: '1px solid rgba(148, 163, 184, 0.35)',
              background: 'rgba(255,255,255,0.06)',
              color: '#e2e8f0',
              fontSize: '0.78rem',
              fontWeight: 600,
              cursor: 'pointer'
            }}
          >
            Annuleren
          </button>
        </div>
      )}

      {status === 'cleared' && (
        <button
          type="button"
          onClick={() => {
            const res = undoLastGraphChange();
            if (res.restored) {
              setRemovedCount(res.graphs.length);
              setStatus('undone');
            }
          }}
          style={{
            alignSelf: 'flex-start',
            padding: '6px 11px',
            borderRadius: '9px',
            border: '1px solid rgba(245, 158, 11, 0.45)',
            background: 'rgba(245, 158, 11, 0.16)',
            color: '#fde68a',
            fontSize: '0.76rem',
            fontWeight: 700,
            cursor: 'pointer'
          }}
        >
          ↩️ Ongedaan maken
        </button>
      )}
    </div>
  );
};

const ChatCameraCard: React.FC<{
  entityId: string;
  backupEntityId?: string;
  snapshotUrl: string;
  tempEntityId?: string;
  humidityEntityId?: string;
}> = ({ entityId, backupEntityId, snapshotUrl, tempEntityId, humidityEntityId }) => {
  const [liveMode, setLiveMode] = useState(false);

  if (liveMode) {
    return (
      <div style={{ marginTop: '6px', width: '100%' }}>
        <LiveCameraPlayer
          entityId={entityId}
          backupEntityId={backupEntityId}
          tempEntityId={tempEntityId}
          humidityEntityId={humidityEntityId}
          compact={true}
          defaultMuted={false}
          showEnvironmentalOverlay={true}
        />
      </div>
    );
  }

  return (
    <div className="camera-widget">
      <img src={snapshotUrl} alt="Camera snapshot" className="camera-img" />
      <div className="camera-overlay">
        <div className="camera-live-badge">
          <span className="camera-live-dot" />
          <span>{entityId}</span>
        </div>
        <button
          type="button"
          onClick={() => setLiveMode(true)}
          style={{
            padding: '4px 10px',
            borderRadius: '999px',
            border: '1px solid rgba(255,255,255,0.28)',
            background: 'rgba(79, 70, 229, 0.92)',
            color: '#ffffff',
            fontSize: '0.72rem',
            fontWeight: 700,
            cursor: 'pointer'
          }}
        >
          🎥 Live
        </button>
      </div>
    </div>
  );
};

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code key={key++} style={{ background: 'rgba(255,255,255,0.08)', padding: '1px 5px', borderRadius: '4px', fontSize: '0.88em' }}>
          {token.slice(1, -1)}
        </code>
      );
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

function getVisualToneStyle(tone?: string): { bg: string; border: string; text: string } {
  switch ((tone || '').toLowerCase()) {
    case 'good':
    case 'green':
    case 'success':
      return { bg: 'rgba(16, 185, 129, 0.14)', border: 'rgba(16, 185, 129, 0.35)', text: '#34d399' };
    case 'active':
    case 'info':
    case 'blue':
      return { bg: 'rgba(99, 102, 241, 0.16)', border: 'rgba(99, 102, 241, 0.38)', text: '#a5b4fc' };
    case 'warn':
    case 'warning':
    case 'amber':
      return { bg: 'rgba(245, 158, 11, 0.14)', border: 'rgba(245, 158, 11, 0.35)', text: '#fbbf24' };
    case 'alert':
    case 'error':
    case 'red':
      return { bg: 'rgba(239, 68, 68, 0.14)', border: 'rgba(239, 68, 68, 0.35)', text: '#f87171' };
    default:
      return { bg: 'rgba(255, 255, 255, 0.05)', border: 'rgba(255, 255, 255, 0.12)', text: 'var(--text-primary, #f1f5f9)' };
  }
}

function parseTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(c => c.trim());
}

function isTableSeparatorLine(line: string): boolean {
  return /^\|?[\s:-]+\|[\s|:-]*$/.test(line.trim());
}

function renderRichMessage(raw: string): React.ReactNode {
  let displayText = raw;
  try {
    if (raw.trim().startsWith('{')) {
      const parsed = JSON.parse(raw);
      if (parsed?.text) displayText = parsed.text;
    }
  } catch { }

  // Defensively strip any stray dual-channel tags if an older message had them
  displayText = displayText
    .replace(/<card>[\s\S]*?<\/card>/gi, '')
    .replace(/<\/?(?:spoken|card)\b[^>]*>/gi, '')
    .trim();

  const lines = displayText.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    // Detect Markdown Table (header row with | followed by separator row |---|---|)
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = parseTableCells(lines[i]);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && !isTableSeparatorLine(lines[i])) {
        bodyRows.push(parseTableCells(lines[i]));
        i++;
      }
      blocks.push(
        <div key={`tbl-${i}`} style={{ overflowX: 'auto', margin: '4px 0', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.1)', background: 'rgba(255,255,255,0.03)' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
            <thead>
              <tr style={{ background: 'rgba(99, 102, 241, 0.12)', borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
                {headers.map((h, hi) => (
                  <th key={hi} style={{ textAlign: 'left', padding: '7px 10px', fontWeight: 700, color: '#c7d2fe', whiteSpace: 'nowrap' }}>
                    {renderInlineMarkdown(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr key={ri} style={{ borderBottom: ri < bodyRows.length - 1 ? '1px solid rgba(255,255,255,0.06)' : 'none', background: ri % 2 === 1 ? 'rgba(255,255,255,0.02)' : 'transparent' }}>
                  {row.map((cell, ci) => (
                    <td key={ci} style={{ padding: '6px 10px', color: 'var(--text-primary, #f1f5f9)' }}>
                      {renderInlineMarkdown(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    if (!trimmed) {
      blocks.push(<div key={`sp-${i}`} style={{ height: '4px' }} />);
      i++;
      continue;
    }

    const headingMatch = trimmed.match(/^#{1,4}\s+(.*)$/);
    if (headingMatch) {
      blocks.push(
        <div key={`hd-${i}`} style={{ fontWeight: 700, fontSize: '0.96rem', marginTop: i > 0 ? '4px' : 0 }}>
          {renderInlineMarkdown(headingMatch[1])}
        </div>
      );
      i++;
      continue;
    }

    const bulletMatch = trimmed.match(/^[-*•]\s+(.*)$/);
    if (bulletMatch) {
      blocks.push(
        <div key={`bl-${i}`} style={{ display: 'flex', gap: '6px', paddingLeft: '4px' }}>
          <span style={{ opacity: 0.7 }}>•</span>
          <span>{renderInlineMarkdown(bulletMatch[1])}</span>
        </div>
      );
      i++;
      continue;
    }

    blocks.push(<div key={`ln-${i}`}>{renderInlineMarkdown(lines[i])}</div>);
    i++;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', lineHeight: 1.5 }}>
      {blocks}
    </div>
  );
}

interface AIChatProps {
  disableGlobalVoiceListeners?: boolean;
}

export function AIChat({ disableGlobalVoiceListeners = false }: AIChatProps = {}) {
  const { activeConnection, uiState, shouldTriggerVoice, setShouldTriggerVoice } = useApp()
  const { messages, setMessages, sendMessage, loading, isSpeaking, stopCurrentSpeech, conversationMode } = useAIChatLogic()
  const [inputText, setInputText] = useState('')
  const [completedTodos, setCompletedTodos] = useState<Record<string, boolean>>({})
  const [activatedAutomations, setActivatedAutomations] = useState<Record<string, boolean>>({})
  const [activatingAutomations, setActivatingAutomations] = useState<Record<string, boolean>>({})
  const [copiedYaml, setCopiedYaml] = useState<string | null>(null)
  const [expandedYaml, setExpandedYaml] = useState<Record<string, boolean>>({})
  const [expandedIngredients, setExpandedIngredients] = useState<Record<string, boolean>>({})
  const [startedTimers, setStartedTimers] = useState<Record<string, boolean>>({})
  const [pendingAttachments, setPendingAttachments] = useState<Array<{ kind: 'image' | 'pdf'; mimeType: string; fileName?: string; dataUrl?: string; nativeFilePath?: string; rawFile?: File; sizeBytes?: number; fileUri?: string; pageDataUrls?: string[]; totalPages?: number }>>([])
  const [unmappedNfcTag, setUnmappedNfcTag] = useState<ScannedNfcTag | null>(null)
  const [nfcCommandInput, setNfcCommandInput] = useState('')
  const [nfcLabelInput, setNfcLabelInput] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const chatEndRef = useRef<HTMLDivElement>(null)

  const isWhisperRef = useRef(false)
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const suppressNextClickRef = useRef(false)

  const {
    isListening,
    isStarting,
    isFinalizing,
    partialTranscript,
    audioLevel,
    isHoldMode,
    activeEngine,
    startListening,
    stopListening,
    setHoldMode,
    error: voiceError,
    isWhisper
  } = useDeepgramVoice({
    language: uiState.language,
    onTranscript: (text) => setInputText(text),
    onFinalTranscript: (text) => {
      const wasWhispering = isWhisperRef.current;
      setInputText('');
      sendMessage(text, { isWhisper: wasWhispering });
    }
  });

  useEffect(() => {
    isWhisperRef.current = isWhisper;
  }, [isWhisper]);

  // Global Voice Trigger (Deep Links / Widget) — only active on primary AIChat instance
  useEffect(() => {
    if (disableGlobalVoiceListeners) return;
    if (shouldTriggerVoice) {
      if (!isListening && !isStarting) {
        logger.info('🎙️ Global Voice Trigger Activated');
        startListening();
      }
      setShouldTriggerVoice(false);
    }
  }, [disableGlobalVoiceListeners, shouldTriggerVoice, isListening, isStarting, startListening, setShouldTriggerVoice]);

  useEffect(() => {
    const timer = setTimeout(() => {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }, 100);
    return () => clearTimeout(timer);
  }, [messages, partialTranscript, loading])

  // Check for pending voice input on mount (from Android floating button tap)
  useEffect(() => {
    if (disableGlobalVoiceListeners || !activeConnection || !isAndroidNative()) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const checkPendingVoice = async () => {
      try {
        const result = await FloatingButton.checkPendingVoiceInput();
        if (result.pending) {
          timer = setTimeout(() => startListening(), 500);
        }
      } catch { }
    };
    checkPendingVoice();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [disableGlobalVoiceListeners, activeConnection?.id]);

  // Conversation Mode: Auto-listen after TTS finishes
  useEffect(() => {
    if (disableGlobalVoiceListeners) return;
    const handleAutoListen = () => {
      if (!isListening && !loading) {
        startListening();
      }
    };
    window.addEventListener('butler-auto-listen', handleAutoListen);
    return () => window.removeEventListener('butler-auto-listen', handleAutoListen);
  }, [disableGlobalVoiceListeners, isListening, loading, startListening]);

  // Conversational Settings Help Trigger (from Settings `?` buttons, Setup Suggestion Banner, or Onboarding)
  useEffect(() => {
    if (disableGlobalVoiceListeners) return;
    const handleSettingsHelp = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      const prompt = String(detail?.prompt || '').trim();
      if (!prompt) return;
      if (detail?.autoSend !== false) {
        sendMessage(prompt, { settingsAssistantMode: true });
      } else {
        setInputText(prompt);
      }
    };
    window.addEventListener('butler-ask-settings-help', handleSettingsHelp);
    return () => window.removeEventListener('butler-ask-settings-help', handleSettingsHelp);
  }, [disableGlobalVoiceListeners, sendMessage]);

  // Native Android Share Receiver (Text, Images/Receipts, PDFs) & Foreground NFC Tag Handler
  useEffect(() => {
    if (disableGlobalVoiceListeners) return;

    const handleShare = (share: SharedPayload) => {
      if (!share) return;
      if (share.kind === 'text' && share.text) {
        setInputText(prev => (prev ? `${prev}\n${share.text}` : share.text || ''));
      } else if ((share.kind === 'image' || share.kind === 'pdf') && (share.dataUrl || share.nativeFilePath)) {
        setPendingAttachments(prev => [
          ...prev.slice(-2),
          {
            kind: share.kind as 'image' | 'pdf',
            mimeType: share.mimeType,
            fileName: share.fileName || (share.kind === 'pdf' ? 'document.pdf' : 'foto.jpg'),
            ...(share.dataUrl ? { dataUrl: share.dataUrl } : {}),
            ...(share.nativeFilePath ? { nativeFilePath: share.nativeFilePath } : {}),
            ...(typeof share.sizeBytes === 'number' ? { sizeBytes: share.sizeBytes } : {}),
            ...(Array.isArray(share.pageDataUrls) && share.pageDataUrls.length > 0
              ? { pageDataUrls: share.pageDataUrls, totalPages: share.totalPages }
              : {})
          }
        ]);
        if (share.text) setInputText(share.text);
      }
    };

    const handleNfc = (tag: ScannedNfcTag) => {
      if (!tag) return;
      // 1. Direct NDEF text command (e.g. "Zet woonkamerlicht op 30%")
      if (tag.text && tag.text.trim().length >= 3) {
        sendMessage(tag.text.trim());
        return;
      }
      // 2. NDEF butler://cmd?q=... URI
      if (tag.uri && tag.uri.toLowerCase().startsWith('butler://')) {
        try {
          const u = new URL(tag.uri.replace(/^butler:\/\//i, 'https://butler.local/'));
          const q = u.searchParams.get('q') || u.searchParams.get('cmd');
          if (q) {
            sendMessage(q);
            return;
          }
        } catch { }
      }
      // 3. Saved local UID mapping
      if (tag.uid) {
        const mapped = getNfcMappings().find(m => m.uid.toUpperCase() === tag.uid.toUpperCase());
        if (mapped && mapped.command) {
          sendMessage(mapped.command);
          return;
        }
        // Prompt user to assign a command to this new NFC sticker!
        setUnmappedNfcTag(tag);
        setNfcLabelInput('');
        setNfcCommandInput('');
      }
    };

    let removeListeners: (() => void) | null = null;
    consumePendingShare().then(s => { if (s) handleShare(s); });
    consumePendingNfc().then(n => { if (n) handleNfc(n); });
    addShareAndNfcListeners(handleShare, handleNfc).then(fn => { removeListeners = fn; });

    return () => {
      removeListeners?.();
    };
  }, [disableGlobalVoiceListeners, sendMessage]);

  // Load History with cancellation guard
  useEffect(() => {
    if (!activeConnection?.id) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    const loadHistory = async () => {
      const { data } = await supabase
        .from('chat_history')
        .select('*')
        .eq('connection_id', activeConnection.id)
        .order('created_at', { ascending: false })
        .limit(50);

      if (cancelled || !Array.isArray(data)) return;

      const mapped = [...data].reverse().map((d: any) => {
        let aiText = '';
        if (typeof d.ai_response === 'string') {
          try {
            const parsed = JSON.parse(d.ai_response);
            aiText = parsed.text || (parsed.actions && parsed.actions.length > 0 ? 'Actie uitgevoerd.' : '');
          } catch {
            aiText = d.ai_response;
          }
        } else if (d.ai_response && typeof d.ai_response === 'object') {
          aiText = d.ai_response.text || (d.ai_response.actions && d.ai_response.actions.length > 0 ? 'Actie uitgevoerd.' : '');
        }
        if (!aiText && d.actions_taken && d.actions_taken.length > 0) {
          aiText = 'Actie uitgevoerd.';
        }
        return {
          id: d.id,
          connection_id: d.connection_id,
          user_message: d.user_message,
          ai_response: aiText,
          language: d.language || d.metadata?.language || 'nl',
          actions_taken: d.actions_taken || [],
          created_at: d.created_at
        };
      });
      setMessages(mapped as any);
    };
    loadHistory();
    return () => { cancelled = true; };
  }, [activeConnection?.id, setMessages]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if ((!inputText.trim() && pendingAttachments.length === 0) || loading) return;
    const toSend = inputText;
    const atts = pendingAttachments;
    setInputText('');
    setPendingAttachments([]);
    sendMessage(toSend, atts.length > 0 ? { attachments: atts } : undefined);
  };

  const handleFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const prepared = await prepareAttachmentFromFile(file);
      setPendingAttachments(prev => [...prev.slice(-2), prepared]);
    } catch (err: any) {
      alert(err?.message || 'Kon bijlage niet laden.');
    }
  };

  const handleToggleTodo = async (listEntityId: string, itemSummary: string) => {
    const key = `${listEntityId}_${itemSummary}`;
    const prevState = !!completedTodos[key];
    const nextState = !prevState;
    setCompletedTodos(prev => ({ ...prev, [key]: nextState }));

    const apiUrl = activeConnection?.api_url;
    const apiToken = activeConnection?.api_token || activeConnection?.token;
    if (apiUrl && apiToken) {
      try {
        await manageHATodoItem(apiUrl, apiToken, 'update', {
          listEntityId: listEntityId || 'todo.shopping_list',
          item: itemSummary,
          status: nextState ? 'completed' : 'needs_action'
        });
      } catch (err: any) {
        // Revert optimistic update on error
        setCompletedTodos(prev => ({ ...prev, [key]: prevState }));
        logger.error('Failed to update todo item:', err);
      }
    }
  };

  const handleActivateAutomation = async (autoData: any) => {
    if (!autoData?.id || activatingAutomations[autoData.id] || activatedAutomations[autoData.id]) return;
    const apiUrl = activeConnection?.api_url;
    const apiToken = activeConnection?.api_token || activeConnection?.token;
    if (!apiUrl || !apiToken) {
      alert('Geen actieve Home Assistant verbinding met token.');
      return;
    }

    setActivatingAutomations(prev => ({ ...prev, [autoData.id]: true }));
    try {
      await saveHAAutomation(apiUrl, apiToken, autoData);
      setActivatedAutomations(prev => ({ ...prev, [autoData.id]: true }));
    } catch (err: any) {
      alert(`Activeren mislukt: ${err?.message || 'Onbekende fout'}`);
    } finally {
      setActivatingAutomations(prev => ({ ...prev, [autoData.id]: false }));
    }
  };

  const handleCopyYaml = async (autoData: any) => {
    const cleanConfig = {
      alias: autoData.alias || 'Butler Automatisering',
      description: autoData.description || '',
      trigger: autoData.trigger || [],
      condition: autoData.condition || [],
      action: autoData.action || [],
      mode: autoData.mode || 'single'
    };
    // Valid JSON is 100% valid YAML 1.2 in Home Assistant
    const yamlText = JSON.stringify(cleanConfig, null, 2);
    try {
      await navigator.clipboard.writeText(yamlText);
      setCopiedYaml(autoData.id);
      setTimeout(() => setCopiedYaml(null), 3000);
    } catch {
      alert('Kon niet naar klembord kopiëren op dit apparaat.');
    }
  };

  if (!activeConnection) return <div className="chat-empty">Kies een verbinding om te beginnen met chatten</div>

  return (
    <div className="ai-chat" style={{ position: 'relative' }}>
      {/* Sleek Floating Hands-Free Mode Indicator */}
      {conversationMode && (
        <div style={{
          position: 'absolute',
          top: '8px',
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 10,
          background: 'rgba(16, 185, 129, 0.2)',
          backdropFilter: 'blur(10px)',
          border: '1px solid rgba(16, 185, 129, 0.4)',
          color: '#34d399',
          padding: '4px 12px',
          borderRadius: '16px',
          fontSize: '11px',
          fontWeight: 600,
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          boxShadow: '0 2px 10px rgba(16, 185, 129, 0.2)'
        }}>
          <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#10b981' }} />
          Hands-Free Modus Actief
        </div>
      )}

      <div className="chat-messages">
        {messages.map((msg) => (
          <React.Fragment key={msg.id}>
            {/* 1. User Message */}
            {msg.user_message && (
              <div className="message-group">
                <div className="message user">
                  <p>{msg.user_message}</p>
                </div>
              </div>
            )}

            {/* 2. AI Response */}
            <div className="message-group">
              <div className="message ai">
                {msg.ai_response ? (
                  renderRichMessage(msg.ai_response)
                ) : (
                  <div className="typing-indicator">
                    <span>.</span><span>.</span><span>.</span>
                  </div>
                )}

                {/* 3. Rich Action Widgets */}
                {(() => {
                  let actions = msg.actions_taken;
                  let scheduled = msg.scheduled_actions;
                  if ((!actions || actions.length === 0) && msg.ai_response?.trim().startsWith('{')) {
                    try {
                      const parsed = JSON.parse(msg.ai_response);
                      actions = parsed.actions || [];
                      scheduled = parsed.scheduled_actions || [];
                    } catch (e) { }
                  }

                  if (!actions && !scheduled) return null;

                  // Filter out gas energy cards if an electricity card is present in the same message
                  const hasElectricityAction = actions?.some((act: any) => 
                    act.type === 'energy' && (act.data?.energy_type === 'electricity' || act.data?.unit?.includes('kWh') || (!act.data?.unit?.includes('m³') && !act.data?.unit?.includes('m3')))
                  );
                  const displayActions = actions?.filter((act: any) => {
                    if (act.type === 'energy' && hasElectricityAction) {
                      const isGas = act.data?.energy_type === 'gas' || act.data?.unit?.includes('m³') || act.data?.unit?.includes('m3') || (act.data?.source && act.data?.source.toLowerCase().includes('gas'));
                      if (isGas) return false;
                    }
                    return true;
                  });

                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' }}>
                      {displayActions?.map((a: any, i: number) => {
                        // A. Weather Widget Card
                        if (a.type === 'weather' && a.data?.current) {
                          const cur = a.data.current;
                          const temp = cur.temperature_c ?? cur.temperature;
                          const desc = cur.condition_nl || cur.weather_description || 'Weersoverzicht';
                          const wind = cur.wind_speed_kmh ?? cur.wind_speed;
                          const gusts = cur.wind_gusts_kmh ?? cur.wind_gusts;
                          const dew = cur.dew_point_c ?? cur.dew_point;
                          const hum = cur.relative_humidity;
                          const rain = cur.precipitation_mm ?? cur.precipitation;
                          const isDay = cur.is_day ?? (new Date().getHours() >= 7 && new Date().getHours() < 22);

                          return (
                            <div key={i} className="chat-widget-card weather-widget">
                              <div className="weather-header">
                                <div>
                                  <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                                    {a.data.location?.requested_name || a.data.location?.name || 'Huidige Locatie'}
                                  </div>
                                  <div className="weather-temp">{temp !== undefined ? `${temp}°C` : '–'}</div>
                                </div>
                                <div style={{ fontSize: '2rem' }}>
                                  {isDay ? '☀️' : '🌙'}
                                </div>
                              </div>
                              <div style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                                {desc}
                              </div>
                              <div className="weather-badges">
                                {wind !== undefined && <span className="weather-chip">💨 {wind} km/h{gusts ? ` (stoten ${gusts} km/h)` : ''}</span>}
                                {dew !== undefined && <span className="weather-chip">💧 Dauwpunt {dew}°C</span>}
                                {hum !== undefined && <span className="weather-chip">💦 Vocht {hum}%</span>}
                                {rain > 0 && (
                                  <span className="weather-chip" style={{ color: '#60a5fa' }}>🌧️ {rain} mm</span>
                                )}
                              </div>
                            </div>
                          );
                        }

                        // B. Energy Spot Price Widget Card
                        if (a.type === 'energy' && (a.data?.hourly_prices_today || a.data?.hourly_curve_today || a.data?.current_price !== undefined)) {
                          const unit = a.data.unit || '€/kWh';
                          const isGas = a.data?.energy_type === 'gas' || unit.includes('m³') || unit.includes('m3') || (a.data.source && a.data.source.toLowerCase().includes('gas'));
                          const priceTitle = isGas ? 'Gasprijs' : 'Stroomprijs';
                          const curPrice = a.data.current_price;
                          const hourly = a.data.hourly_prices_today || a.data.hourly_curve_today || [];
                          const cheapestObj = Array.isArray(a.data.cheapest_hours_today) && a.data.cheapest_hours_today.length > 0
                            ? a.data.cheapest_hours_today[0]
                            : a.data.cheapest_slot_today;
                          const cheapestTime = cheapestObj?.hour || cheapestObj?.time;
                          const cheapestPrice = cheapestObj?.price;
                          const avgPrice = a.data.average_price_today ?? a.data.today_summary?.average;

                          return (
                            <div key={i} className="chat-widget-card energy-widget">
                              <div className="energy-summary-row">
                                <div>
                                  <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                                    {priceTitle} ({a.data.source || a.data.provider || 'EPEX Spot'})
                                  </div>
                                  <div className="energy-current-price">
                                    {curPrice !== undefined ? Number(curPrice).toFixed(3) : '–'} {unit}
                                  </div>
                                </div>
                                {cheapestTime && (
                                  <div className="energy-cheapest-pill">
                                    🏷️ Goedkoopst: {cheapestTime} ({cheapestPrice !== undefined ? Number(cheapestPrice).toFixed(3) : ''} {unit})
                                  </div>
                                )}
                              </div>

                              {Array.isArray(hourly) && hourly.length > 0 && (
                                <div>
                                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginBottom: '4px' }}>
                                    24-uurs prijscurve vandaag
                                  </div>
                                  <div className="energy-bars-container">
                                    {(() => {
                                      const prices = hourly.map((h: any) => Number(h?.price)).filter((p: number) => Number.isFinite(p));
                                      const minP = prices.length > 0 ? Math.min(...prices) : 0;
                                      const maxP = prices.length > 0 ? Math.max(...prices) : 0.5;
                                      const range = Math.max(0.01, maxP - minP);
                                      const currentHourPrefix = `${new Date().getHours().toString().padStart(2, '0')}:`;

                                      return hourly.map((h: any, idx: number) => {
                                        const hTime = String(h?.hour || h?.time || `${idx.toString().padStart(2, '0')}:00`);
                                        const hPrice = Number(h?.price);
                                        if (!Number.isFinite(hPrice)) return null;
                                        const normalized = Math.max(0.15, (hPrice - minP) / range);
                                        const heightPercent = Math.round(normalized * 100);
                                        const isCurrent = hTime.startsWith(currentHourPrefix);
                                        const isCheapest = hTime === cheapestTime;
                                        const isAboveAvg = avgPrice !== undefined && hPrice > avgPrice;
                                        const bg = isCheapest ? '#10b981' : isCurrent ? '#6366f1' : isAboveAvg ? '#ef4444' : '#3b82f6';

                                        return (
                                          <div key={idx} className="energy-bar-col" title={`${hTime}: ${hPrice.toFixed(3)} ${unit}`}>
                                            <div className="energy-bar-fill" style={{ height: `${heightPercent}%`, background: bg, opacity: isCurrent || isCheapest ? 1 : 0.65 }} />
                                          </div>
                                        );
                                      });
                                    })()}
                                  </div>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.65rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                                    <span>00:00</span>
                                    <span>12:00</span>
                                    <span>23:00</span>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        }

                        // C1. Live Ultra-Low-Latency WebRTC Camera / Baby Monitor Stream
                        if (a.type === 'camera_live' && (a.data?.entity_id || a.entity_id)) {
                          return (
                            <div key={i} style={{ marginTop: '6px', width: '100%' }}>
                              <LiveCameraPlayer
                                entityId={a.data?.entity_id || a.entity_id}
                                backupEntityId={a.data?.backup_entity_id}
                                title={a.data?.title}
                                tempEntityId={a.data?.temp_entity_id}
                                humidityEntityId={a.data?.humidity_entity_id}
                                compact={true}
                                defaultMuted={false}
                                showEnvironmentalOverlay={true}
                              />
                            </div>
                          );
                        }

                        // C2. Camera Snapshot Widget (with 1-tap upgrade to Live WebRTC!)
                        if (a.type === 'camera' && a.data?.snapshot_data_url) {
                          return (
                            <ChatCameraCard
                              key={i}
                              entityId={a.data?.entity_id || a.entity_id}
                              backupEntityId={a.data?.backup_entity_id}
                              snapshotUrl={a.data.snapshot_data_url}
                              tempEntityId={a.data?.temp_entity_id}
                              humidityEntityId={a.data?.humidity_entity_id}
                            />
                          );
                        }

                        // D. Todo Checklist Widget
                        if (a.type === 'todo' && a.data && a.data.action !== 'remove') {
                          const listId = a.data.list_entity_id || a.entity_id || 'todo.shopping_list';
                          return (
                            <div key={i} className="chat-widget-card todo-widget">
                              <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#a5b4fc', display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <span>📋</span>
                                <span>{listId}</span>
                              </div>
                              {Array.isArray(a.data.pending_items) && a.data.pending_items.length > 0 ? (
                                a.data.pending_items.map((item: any, idx: number) => {
                                  const itemText = typeof item === 'string' ? item : item.summary;
                                  const isDone = completedTodos[`${listId}_${itemText}`];
                                  return (
                                    <div key={idx} className="todo-row" onClick={() => handleToggleTodo(listId, itemText)}>
                                      <div className={`todo-checkbox-box ${isDone ? 'checked' : ''}`}>
                                        {isDone ? '✓' : ''}
                                      </div>
                                      <span className={`todo-text ${isDone ? 'checked' : ''}`}>{itemText}</span>
                                    </div>
                                  );
                                })
                              ) : a.data.item ? (
                                <div className="todo-row" onClick={() => handleToggleTodo(listId, a.data.item)}>
                                  <div className={`todo-checkbox-box ${completedTodos[`${listId}_${a.data.item}`] || a.data.action === 'complete' ? 'checked' : ''}`}>
                                    {completedTodos[`${listId}_${a.data.item}`] || a.data.action === 'complete' ? '✓' : ''}
                                  </div>
                                  <span className={`todo-text ${completedTodos[`${listId}_${a.data.item}`] || a.data.action === 'complete' ? 'checked' : ''}`}>{a.data.item}</span>
                                </div>
                              ) : null}
                            </div>
                          );
                        }

                        // E. Calendar Widget (with date + time & Invalid Date safety)
                        if (a.type === 'calendar' && Array.isArray(a.data?.events) && a.data.events.length > 0) {
                          return (
                            <div key={i} className="chat-widget-card" style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                              <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#f59e0b', display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <span>📅</span>
                                <span>Afspraken & Kalender</span>
                              </div>
                              {a.data.events.slice(0, 6).map((ev: any, idx: number) => {
                                const rawStart = String(ev?.start || '');
                                const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(rawStart);
                                const d = rawStart ? new Date(isDateOnly ? `${rawStart}T12:00:00` : rawStart) : null;
                                const timeLabel = d && !isNaN(d.getTime())
                                  ? (isDateOnly
                                    ? d.toLocaleDateString('nl-BE', { weekday: 'short', day: 'numeric', month: 'short' })
                                    : d.toLocaleString('nl-BE', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))
                                  : rawStart;
                                return (
                                  <div key={idx} style={{ padding: '6px 8px', background: 'rgba(255,255,255,0.04)', borderRadius: '8px', fontSize: '0.8rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                                    <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{ev.summary}</span>
                                    <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{timeLabel}</span>
                                  </div>
                                );
                              })}
                            </div>
                          );
                        }

                        // F. Automation Preview / Verified Live Card Widget
                        if (a.type === 'automation' && a.data) {
                          const isActivating = !!activatingAutomations[a.data.id];
                          const isActivated = Boolean(
                            activatedAutomations[a.data.id] ||
                            a.data.verified_in_ha === true ||
                            a.data.saved_in_ha === true ||
                            a.result === 'success'
                          );
                          return (
                            <div key={i} className="chat-widget-card automation-widget">
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                                <div>
                                  <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#c084fc', display: 'flex', alignItems: 'center', gap: '6px' }}>
                                    <span>⚡</span>
                                    <span>{a.data.alias || 'Nieuwe Automatisering'}</span>
                                  </div>
                                  <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '2px' }}>
                                    {a.data.description}
                                  </div>
                                </div>
                                <button onClick={() => setExpandedYaml(prev => ({ ...prev, [a.data.id]: !prev[a.data.id] }))}
                                  style={{ background: 'none', border: 'none', color: '#a5b4fc', fontSize: '0.75rem', cursor: 'pointer' }}>
                                  {expandedYaml[a.data.id] ? 'Verberg JSON/YAML' : 'Bekijk config'}
                                </button>
                              </div>

                              {expandedYaml[a.data.id] && (
                                <pre className="automation-yaml-toggle">
                                  {JSON.stringify({
                                    alias: a.data.alias,
                                    trigger: a.data.trigger,
                                    condition: a.data.condition,
                                    action: a.data.action
                                  }, null, 2)}
                                </pre>
                              )}

                              <div className="automation-buttons-row">
                                <button className="btn-activate-ha"
                                  onClick={() => handleActivateAutomation(a.data)}
                                  disabled={isActivated || isActivating}>
                                  {isActivated ? '✅ Geactiveerd in HA!' : isActivating ? '⏳ Activeren...' : '⚡ Activeer in Home Assistant'}
                                </button>
                                <button className="btn-copy-yaml" onClick={() => handleCopyYaml(a.data)}>
                                  {copiedYaml === a.data.id ? '✓ Gekopieerd' : '📋 Kopieer'}
                                </button>
                              </div>
                            </div>
                          );
                        }

                        // F2. Graph Created Confirmation Pill (instant jump to graph when chatting on Graphs page)
                        if (a.type === 'create_graph' && a.data) {
                          const chartMeta = getChartTypeDisplayLabel(normalizeChartType(a.data.chartType || a.data.chart_type));
                          return (
                            <div
                              key={i}
                              className="chat-widget-card"
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '10px',
                                padding: '10px 12px',
                                borderRadius: '12px',
                                background: 'rgba(99, 102, 241, 0.14)',
                                border: '1px solid rgba(99, 102, 241, 0.35)'
                              }}
                            >
                              <div style={{ minWidth: 0 }}>
                                <div style={{ fontSize: '0.84rem', fontWeight: 700, color: '#e0e7ff' }}>
                                  {chartMeta.icon} {a.data.title || 'Grafiek toegevoegd'}
                                </div>
                                <div style={{ fontSize: '0.72rem', color: '#a5b4fc', marginTop: '2px' }}>
                                  {chartMeta.label}
                                  {a.data.chartType !== 'widget' && a.data.chartType !== 'gauge' && a.data.period ? ` • ${a.data.period}` : ''}
                                  {(a.data.highResolution || a.data.chartType === 'gauge') ? ' • ⚡ Live 1s' : ''}
                                </div>
                              </div>
                              <button
                                onClick={() => scrollToGraphCard(a.data.id)}
                                style={{
                                  padding: '6px 10px',
                                  borderRadius: '8px',
                                  border: '1px solid rgba(165, 180, 252, 0.4)',
                                  background: 'rgba(99, 102, 241, 0.28)',
                                  color: '#f8fafc',
                                  fontSize: '0.75rem',
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                  whiteSpace: 'nowrap'
                                }}
                              >
                                ⬆️ Bekijk
                              </button>
                            </div>
                          );
                        }

                        // F2b. Safe Human-in-the-loop Clear All Graphs Confirmation Card
                        if (a.type === 'graph_clear_proposal' && a.data) {
                          return <GraphClearProposalCard key={a.data.proposal_id || i} data={a.data} />;
                        }

                        // F2c. Clean Manage Graphs Action Pill (Undo / Update / Delete)
                        if (a.type === 'manage_graphs' && a.data) {
                          const act = a.data.action;
                          const pillText =
                            act === 'undo'
                              ? `↩️ Vorige grafieken hersteld (${a.data.restored_count ?? ''})`
                              : act === 'delete'
                                ? `🗑️ Grafiek verwijderd: ${a.data.title || ''}`
                                : act === 'update'
                                  ? `✏️ Grafiek aangepast: ${a.data.title || ''}`
                                  : `📊 Grafieken bijgewerkt`;
                          return (
                            <div
                              key={i}
                              className="action-badge"
                              style={{
                                alignSelf: 'flex-start',
                                background: act === 'delete' ? 'rgba(245, 158, 11, 0.14)' : 'rgba(16, 185, 129, 0.14)',
                                color: act === 'delete' ? '#fde68a' : '#6ee7b7',
                                border: act === 'delete' ? '1px solid rgba(245, 158, 11, 0.35)' : '1px solid rgba(16, 185, 129, 0.35)'
                              }}
                            >
                              {pillText}
                            </div>
                          );
                        }

                        // F3. Honest Capability Gap Card (Pillar 2 — transparent explanation when Butler cannot do something)
                        if (a.type === 'capability_gap' && a.data) {
                          const catLabels: Record<string, string> = {
                            missing_entity: 'Ontbrekende sensor/entiteit',
                            platform_limit: 'Apparaatbeperking',
                            missing_integration: 'Koppeling ontbreekt',
                            unsupported_feature: 'Nog niet ondersteund',
                            permission_required: 'Toestemming vereist',
                            api_error: 'Technische fout'
                          };
                          return (
                            <div
                              key={i}
                              className="chat-widget-card"
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '8px',
                                padding: '12px 14px',
                                borderRadius: '14px',
                                background: 'rgba(245, 158, 11, 0.1)',
                                border: '1px solid rgba(245, 158, 11, 0.38)'
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                                <div style={{ fontSize: '0.86rem', fontWeight: 700, color: '#fde68a', display: 'flex', alignItems: 'center', gap: '6px' }}>
                                  <span>⚠️</span>
                                  <span>Dit kan ik (nog) niet</span>
                                </div>
                                {a.data.category && (
                                  <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '2px 7px', borderRadius: '999px', background: 'rgba(245,158,11,0.2)', color: '#fcd34d' }}>
                                    {catLabels[a.data.category] || 'Beperking'}
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: '0.8rem', color: '#f8fafc', lineHeight: 1.45 }}>
                                <strong>Reden:</strong> {a.data.reason}
                              </div>
                              {a.data.missing_requirement && (
                                <div style={{ fontSize: '0.76rem', color: '#cbd5e1', lineHeight: 1.4 }}>
                                  <strong>Wat ontbreekt:</strong> {a.data.missing_requirement}
                                </div>
                              )}
                              {a.data.closest_alternative && (
                                <div style={{ fontSize: '0.76rem', color: '#a7f3d0', background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.28)', borderRadius: '8px', padding: '7px 9px', lineHeight: 1.4 }}>
                                  <strong>💡 Wel mogelijk:</strong> {a.data.closest_alternative}
                                </div>
                              )}
                            </div>
                          );
                        }

                        // G0. Glanceable Visual Summary Card (KPI highlights, key-value rows, compact tables)
                        if (a.type === 'visual_card' && a.data) {
                          const card = a.data;
                          const highlights = Array.isArray(card.highlights) ? card.highlights : [];
                          const rows = Array.isArray(card.rows) ? card.rows : [];
                          const columns = Array.isArray(card.columns) ? card.columns : [];
                          const tableRows = Array.isArray(card.table) ? card.table : [];

                          return (
                            <div
                              key={i}
                              className="chat-widget-card"
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '10px',
                                padding: '12px 14px',
                                borderRadius: '14px',
                                background: 'linear-gradient(145deg, rgba(30, 41, 59, 0.72), rgba(15, 23, 42, 0.85))',
                                border: '1px solid rgba(148, 163, 184, 0.18)',
                                boxShadow: '0 4px 16px rgba(0, 0, 0, 0.22)'
                              }}
                            >
                              {/* Card Header */}
                              {(card.title || card.subtitle) && (
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                                    {card.icon && <span style={{ fontSize: '1.15rem', lineHeight: 1 }}>{card.icon}</span>}
                                    <div style={{ minWidth: 0 }}>
                                      {card.title && (
                                        <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#f8fafc', letterSpacing: '-0.01em' }}>
                                          {card.title}
                                        </div>
                                      )}
                                      {card.subtitle && (
                                        <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary, #94a3b8)', marginTop: '1px' }}>
                                          {card.subtitle}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              )}

                              {/* KPI Highlights Grid — instant 1-glance comprehension */}
                              {highlights.length > 0 && (
                                <div style={{
                                  display: 'grid',
                                  gridTemplateColumns: highlights.length === 1 ? '1fr' : 'repeat(auto-fit, minmax(115px, 1fr))',
                                  gap: '8px'
                                }}>
                                  {highlights.map((h: any, hi: number) => {
                                    const tone = getVisualToneStyle(h.tone);
                                    return (
                                      <div
                                        key={hi}
                                        style={{
                                          padding: '9px 11px',
                                          borderRadius: '11px',
                                          background: tone.bg,
                                          border: `1px solid ${tone.border}`,
                                          display: 'flex',
                                          flexDirection: 'column',
                                          gap: '2px'
                                        }}
                                      >
                                        <span style={{ fontSize: '0.68rem', textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--text-secondary, #94a3b8)', fontWeight: 600 }}>
                                          {h.label}
                                        </span>
                                        <span style={{ fontSize: '1.15rem', fontWeight: 800, color: tone.text, lineHeight: 1.2 }}>
                                          {h.value}{h.unit ? ` ${h.unit}` : ''}
                                        </span>
                                        {h.sub && (
                                          <span style={{ fontSize: '0.72rem', color: 'rgba(226, 232, 240, 0.78)' }}>
                                            {h.sub}
                                          </span>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}

                              {/* Key-Value Rows */}
                              {rows.length > 0 && (
                                <div style={{
                                  display: 'flex',
                                  flexDirection: 'column',
                                  borderRadius: '10px',
                                  background: 'rgba(255, 255, 255, 0.03)',
                                  border: '1px solid rgba(255, 255, 255, 0.07)',
                                  overflow: 'hidden'
                                }}>
                                  {rows.map((r: any, ri: number) => {
                                    const badgeTone = r.badge ? getVisualToneStyle(r.tone) : null;
                                    return (
                                      <div
                                        key={ri}
                                        style={{
                                          display: 'flex',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: '10px',
                                          padding: '7px 10px',
                                          borderBottom: ri < rows.length - 1 ? '1px solid rgba(255, 255, 255, 0.06)' : 'none',
                                          fontSize: '0.82rem'
                                        }}
                                      >
                                        <span style={{ color: 'var(--text-secondary, #cbd5e1)' }}>{r.label}</span>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', textAlign: 'right' }}>
                                          <span style={{ fontWeight: 700, color: '#f8fafc' }}>{r.value}</span>
                                          {r.badge && badgeTone && (
                                            <span style={{
                                              fontSize: '0.68rem',
                                              fontWeight: 700,
                                              padding: '2px 7px',
                                              borderRadius: '999px',
                                              background: badgeTone.bg,
                                              color: badgeTone.text,
                                              border: `1px solid ${badgeTone.border}`
                                            }}>
                                              {r.badge}
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}

                              {/* Compact Scannable Table */}
                              {tableRows.length > 0 && (
                                <div style={{ overflowX: 'auto', borderRadius: '10px', border: '1px solid rgba(255, 255, 255, 0.09)', background: 'rgba(255, 255, 255, 0.02)' }}>
                                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                                    {columns.length > 0 && (
                                      <thead>
                                        <tr style={{ background: 'rgba(99, 102, 241, 0.12)', borderBottom: '1px solid rgba(255, 255, 255, 0.09)' }}>
                                          {columns.map((col: string, ci: number) => (
                                            <th key={ci} style={{ textAlign: ci === columns.length - 1 ? 'right' : 'left', padding: '6px 9px', fontWeight: 700, color: '#c7d2fe', whiteSpace: 'nowrap' }}>
                                              {col}
                                            </th>
                                          ))}
                                        </tr>
                                      </thead>
                                    )}
                                    <tbody>
                                      {tableRows.map((tr: any[], ri: number) => (
                                        <tr key={ri} style={{ borderBottom: ri < tableRows.length - 1 ? '1px solid rgba(255, 255, 255, 0.05)' : 'none', background: ri % 2 === 1 ? 'rgba(255, 255, 255, 0.02)' : 'transparent' }}>
                                          {(Array.isArray(tr) ? tr : []).map((cell: any, ci: number) => (
                                            <td key={ci} style={{ textAlign: ci === tr.length - 1 ? 'right' : 'left', padding: '6px 9px', color: ci === 0 ? '#e2e8f0' : '#f8fafc', fontWeight: ci === tr.length - 1 ? 600 : 400 }}>
                                              {String(cell ?? '')}
                                            </td>
                                          ))}
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}

                              {/* Footer Tip */}
                              {card.footer && (
                                <div style={{ fontSize: '0.73rem', color: 'var(--text-secondary, #94a3b8)', borderTop: '1px solid rgba(255, 255, 255, 0.07)', paddingTop: '6px' }}>
                                  💡 {card.footer}
                                </div>
                              )}
                            </div>
                          );
                        }

                        // G. Adaptive Deep Reasoning escalation badge
                        if (a.type === 'deep_reasoning' && a.data) {
                          const depthLabel = a.data.depth === 'high' ? 'Diep (High)' : 'Nauwkeurig (Medium)';
                          return (
                            <div
                              key={i}
                              className="action-badge"
                              style={{
                                alignSelf: 'flex-start',
                                background: 'rgba(139, 92, 246, 0.14)',
                                color: '#c4b5fd',
                                border: '1px solid rgba(139, 92, 246, 0.35)'
                              }}
                            >
                              🧠 Adaptief geëscaleerd → {a.data.model_used || 'Deep Reasoner'} ({depthLabel})
                            </div>
                          );
                        }

                        // G1. Interactive Step-by-Step Cooking Assistant Card
                        if (a.type === 'cooking' && a.data?.active && a.data?.current_step) {
                          const ck = a.data;
                          const stepNum = Number(ck.step_number) || 1;
                          const totalSteps = Math.max(1, Number(ck.total_steps) || 1);
                          const pct = Math.min(100, Math.round((stepNum / totalSteps) * 100));
                          const cardKey = `${msg.id || i}_${ck.recipe_id || 'recipe'}_${stepNum}`;
                          const showIng = !!expandedIngredients[cardKey];
                          const timerMins = Number(ck.suggested_timer_minutes) || 0;
                          const timerStarted = !!startedTimers[cardKey];

                          return (
                            <div
                              key={i}
                              className="chat-widget-card"
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '10px',
                                padding: '14px',
                                borderRadius: '14px',
                                background: 'linear-gradient(145deg, rgba(245, 158, 11, 0.14), rgba(15, 23, 42, 0.9))',
                                border: '1px solid rgba(245, 158, 11, 0.35)'
                              }}
                            >
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                                <div style={{ fontWeight: 700, fontSize: '0.92rem', color: '#fde68a', display: 'flex', alignItems: 'center', gap: '6px' }}>
                                  <span>🍳</span>
                                  <span>{ck.title}</span>
                                </div>
                                <span style={{
                                  fontSize: '0.72rem',
                                  fontWeight: 700,
                                  padding: '3px 8px',
                                  borderRadius: '999px',
                                  background: 'rgba(245, 158, 11, 0.22)',
                                  color: '#fbbf24',
                                  whiteSpace: 'nowrap'
                                }}>
                                  Stap {stepNum} / {totalSteps}
                                </span>
                              </div>

                              {/* Progress Bar */}
                              <div style={{ height: '5px', borderRadius: '999px', background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
                                <div style={{ width: `${pct}%`, height: '100%', background: 'linear-gradient(90deg, #f59e0b, #fbbf24)', borderRadius: '999px', transition: 'width 0.3s ease' }} />
                              </div>

                              {/* Current Step Instruction */}
                              <div style={{ fontSize: '0.9rem', lineHeight: 1.48, color: '#f8fafc', fontWeight: 500 }}>
                                {ck.current_step}
                              </div>

                              {ck.tip && (
                                <div style={{ fontSize: '0.76rem', color: '#fde68a', background: 'rgba(245, 158, 11, 0.1)', padding: '6px 9px', borderRadius: '8px' }}>
                                  👨‍🍳 Tip: {ck.tip}
                                </div>
                              )}

                              {/* Primary Cooking Navigation & Timer Buttons */}
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '7px' }}>
                                <button
                                  type="button"
                                  disabled={ck.is_first_step || loading}
                                  onClick={() => sendMessage('Vorige stap')}
                                  style={{
                                    padding: '7px 11px',
                                    borderRadius: '9px',
                                    border: '1px solid rgba(255,255,255,0.14)',
                                    background: 'rgba(255,255,255,0.06)',
                                    color: ck.is_first_step ? 'rgba(255,255,255,0.35)' : '#f8fafc',
                                    fontSize: '0.78rem',
                                    fontWeight: 600,
                                    cursor: ck.is_first_step ? 'not-allowed' : 'pointer'
                                  }}
                                >
                                  ⬅ Vorige
                                </button>
                                <button
                                  type="button"
                                  disabled={loading}
                                  onClick={() => sendMessage(ck.is_last_step ? 'Kookmodus afronden, ik ben klaar' : 'Volgende stap')}
                                  style={{
                                    flex: 1,
                                    minWidth: '120px',
                                    padding: '7px 12px',
                                    borderRadius: '9px',
                                    border: 'none',
                                    background: ck.is_last_step ? 'linear-gradient(135deg, #10b981, #059669)' : 'linear-gradient(135deg, #f59e0b, #d97706)',
                                    color: '#0f172a',
                                    fontSize: '0.8rem',
                                    fontWeight: 800,
                                    cursor: 'pointer'
                                  }}
                                >
                                  {ck.is_last_step ? '✅ Gerecht Afronden' : 'Volgende stap ➡'}
                                </button>
                                {timerMins > 0 && (
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      await startNativeTimer(timerMins * 60, `${ck.title} (stap ${stepNum})`);
                                      setStartedTimers(prev => ({ ...prev, [cardKey]: true }));
                                    }}
                                    style={{
                                      padding: '7px 11px',
                                      borderRadius: '9px',
                                      border: '1px solid rgba(56, 189, 248, 0.4)',
                                      background: timerStarted ? 'rgba(16, 185, 129, 0.2)' : 'rgba(56, 189, 248, 0.16)',
                                      color: timerStarted ? '#6ee7b7' : '#7dd3fc',
                                      fontSize: '0.78rem',
                                      fontWeight: 700,
                                      cursor: 'pointer'
                                    }}
                                  >
                                    {timerStarted ? `✅ Timer ${timerMins}m loopt` : `⏱️ Timer ${timerMins} min`}
                                  </button>
                                )}
                              </div>

                              {/* Secondary Row: Ingredients Toggle + Send to Shopping List */}
                              {Array.isArray(ck.ingredients) && ck.ingredients.length > 0 && (
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '7px', paddingTop: '2px' }}>
                                  <button
                                    type="button"
                                    onClick={() => setExpandedIngredients(prev => ({ ...prev, [cardKey]: !prev[cardKey] }))}
                                    style={{
                                      padding: '5px 10px',
                                      borderRadius: '8px',
                                      border: '1px solid rgba(255,255,255,0.12)',
                                      background: 'rgba(255,255,255,0.04)',
                                      color: '#cbd5e1',
                                      fontSize: '0.74rem',
                                      fontWeight: 600,
                                      cursor: 'pointer'
                                    }}
                                  >
                                    {showIng ? '▲ Verberg ingrediënten' : `📋 Ingrediënten (${ck.servings} pers.)`}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={loading}
                                    onClick={() => sendMessage(`Zet alle ingrediënten voor "${ck.title}" (${ck.servings} personen) op mijn boodschappenlijst.`)}
                                    style={{
                                      padding: '5px 10px',
                                      borderRadius: '8px',
                                      border: '1px solid rgba(16, 185, 129, 0.35)',
                                      background: 'rgba(16, 185, 129, 0.12)',
                                      color: '#6ee7b7',
                                      fontSize: '0.74rem',
                                      fontWeight: 600,
                                      cursor: 'pointer'
                                    }}
                                  >
                                    🛒 Op boodschappenlijst
                                  </button>
                                </div>
                              )}

                              {showIng && Array.isArray(ck.ingredients) && (
                                <ul style={{ margin: '2px 0 0 0', paddingLeft: '18px', fontSize: '0.78rem', color: '#e2e8f0', display: 'flex', flexDirection: 'column', gap: '3px' }}>
                                  {ck.ingredients.map((ing: string, idx: number) => (
                                    <li key={idx}>{ing}</li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          );
                        }

                        // G2. Navigation & OSRM Route Card
                        if (a.type === 'navigation' && a.data?.found) {
                          const nav = a.data;
                          const dist = nav.distance_km ?? nav.estimated_distance_km;
                          const mins = nav.duration_minutes ?? nav.estimated_duration_minutes;
                          return (
                            <div
                              key={i}
                              className="chat-widget-card"
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '9px',
                                padding: '12px 14px',
                                borderRadius: '14px',
                                background: 'linear-gradient(145deg, rgba(59, 130, 246, 0.16), rgba(15, 23, 42, 0.88))',
                                border: '1px solid rgba(59, 130, 246, 0.35)'
                              }}
                            >
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                                <div style={{ fontWeight: 700, fontSize: '0.88rem', color: '#93c5fd' }}>
                                  🗺️ Route & Reistijd
                                </div>
                                {nav.eta_arrival_time && (
                                  <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#34d399' }}>
                                    Aankomst ~{nav.eta_arrival_time}
                                  </span>
                                )}
                              </div>
                              <div style={{ display: 'flex', gap: '12px', alignItems: 'baseline' }}>
                                <span style={{ fontSize: '1.25rem', fontWeight: 800, color: '#f8fafc' }}>{mins} min</span>
                                <span style={{ fontSize: '0.88rem', color: '#cbd5e1', fontWeight: 600 }}>{dist} km</span>
                              </div>
                              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  onClick={() => openTurnByTurnNavigation(nav.destination, nav.mode || 'driving')}
                                  style={{
                                    padding: '7px 12px',
                                    borderRadius: '9px',
                                    border: 'none',
                                    background: 'linear-gradient(135deg, #3b82f6, #2563eb)',
                                    color: '#ffffff',
                                    fontSize: '0.78rem',
                                    fontWeight: 700,
                                    cursor: 'pointer'
                                  }}
                                >
                                  🧭 Start Navigatie
                                </button>
                                {(nav.maps_url || nav.url) && (
                                  <button
                                    type="button"
                                    onClick={() => openExternalUrl(nav.maps_url || nav.url)}
                                    style={{
                                      padding: '7px 11px',
                                      borderRadius: '9px',
                                      border: '1px solid rgba(148, 163, 184, 0.3)',
                                      background: 'rgba(255,255,255,0.05)',
                                      color: '#e2e8f0',
                                      fontSize: '0.78rem',
                                      fontWeight: 600,
                                      cursor: 'pointer'
                                    }}
                                  >
                                    🔗 Open in Maps
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        }

                        // G3. Direct Open-Link Action Chip for Google Docs / Sheets / YouTube / Calendar / WhatsApp
                        if (
                          ['google_docs', 'google_sheets', 'youtube', 'calendar', 'communicate'].includes(a.type) &&
                          (a.data?.url || a.data?.videos?.[0]?.url) &&
                          a.result !== 'error'
                        ) {
                          const targetUrl = a.data?.url || a.data?.videos?.[0]?.url;
                          const labelMap: Record<string, string> = {
                            google_docs: `📄 Open "${a.data?.title || 'Google Doc'}"`,
                            google_sheets: `📊 Open "${a.data?.title || 'Google Sheet'}"`,
                            youtube: `▶️ Open op YouTube`,
                            calendar: `📅 Bekijk in Google Calendar`,
                            communicate: `💬 Open WhatsApp`
                          };
                          return (
                            <button
                              key={i}
                              type="button"
                              onClick={() => openExternalUrl(targetUrl)}
                              className="action-badge"
                              style={{
                                alignSelf: 'flex-start',
                                cursor: 'pointer',
                                background: 'rgba(59, 130, 246, 0.16)',
                                color: '#93c5fd',
                                border: '1px solid rgba(59, 130, 246, 0.38)',
                                fontWeight: 600
                              }}
                            >
                              {labelMap[a.type] || '🔗 Openen'} ↗
                            </button>
                          );
                        }

                        // G4. Friendly Phone Hardware Control Badge
                        if (a.type === 'phone_control') {
                          const isErr = a.result === 'error';
                          let label = a.service || 'phone_control';
                          if (!isErr && a.data) {
                            if (a.service === 'phone.flashlight') label = a.data.enabled ? '🔦 Zaklamp AAN' : '🔦 Zaklamp UIT';
                            else if (a.service === 'phone.volume') label = `🔊 Volume (${a.data.stream || 'media'}): ${a.data.percent ?? ''}%`;
                            else if (a.service === 'phone.ringer_mode') label = `🔕 Modus: ${a.data.mode}`;
                            else if (a.service === 'phone.do_not_disturb') label = a.data.mode === 'off' ? '🔔 Niet Storen UIT' : `🌙 Niet Storen (${a.data.mode || 'aan'})`;
                            else if (a.service === 'phone.brightness') label = a.data.auto ? '☀️ Helderheid: Automatisch' : `☀️ Helderheid: ${a.data.percent ?? ''}%`;
                            else if (a.service === 'phone.media_control') label = `🎛️ Media: ${a.data.command}`;
                            else if (a.service === 'phone.now_playing') label = a.data.title ? `🎵 ${a.data.title}${a.data.artist ? ` — ${a.data.artist}` : ''}` : '🎵 Geen actieve media';
                            else if (a.service === 'phone.read_clipboard') label = a.data.hasText ? '📋 Klembord gelezen' : '📋 Klembord is leeg';
                            else if (a.service === 'phone.write_clipboard') label = '📋 Gekopieerd naar klembord';
                            else if (a.service === 'phone.open_system_panel') label = `🎚️ Paneel geopend: ${a.data.panel}`;
                            else if (a.service === 'phone.clock_manage') label = `⏰ Klok: ${a.data.action}`;
                            else if (a.service === 'phone.dismiss_notifications') label = `🧹 ${a.data.dismissed ?? 0} melding(en) opgeruimd`;
                            else if (a.service === 'phone.battery') label = `🔋 Batterij: ${a.data.percent}%${a.data.isCharging ? ' ⚡' : ''}`;
                            else if (a.service === 'phone.device_context') label = `📱 Context: ${a.data.batteryPercent ?? '?'}% · ${a.data.audioRoute || 'speaker'} · ${a.data.networkType || ''}`;
                            else if (a.service === 'phone.open_app') label = `📱 App geopend: ${a.data.app}`;
                          }
                          return (
                            <div
                              key={i}
                              className="action-badge"
                              style={{
                                alignSelf: 'flex-start',
                                ...(isErr
                                  ? { background: 'rgba(239, 68, 68, 0.15)', color: '#fca5a5', border: '1px solid rgba(239, 68, 68, 0.35)' }
                                  : { background: 'rgba(16, 185, 129, 0.14)', color: '#6ee7b7', border: '1px solid rgba(16, 185, 129, 0.32)' })
                              }}
                            >
                              {isErr ? `❌ ${a.data?.error || label}` : label}
                            </div>
                          );
                        }

                        // G5. Interactive Conversational Settings Proposal Card (Confirm / Cancel / Undo)
                        if (a.type === 'settings_proposal' && a.data?.changes) {
                          return (
                            <SettingsProposalCard
                              key={a.data.proposal_id || i}
                              proposal={a.data}
                              connectionId={activeConnection?.id}
                              onAskMore={(q) => sendMessage(q, { settingsAssistantMode: true })}
                            />
                          );
                        }

                        // G6. Secure Setup Card (Google OAuth / Spotify OAuth / HA / BYOK — never exposes secrets to LLM!)
                        if (a.type === 'secure_setup_trigger' && a.data?.target) {
                          return <SecureSetupCard key={i} data={a.data} />;
                        }

                        // G7. Human-in-the-loop Direct Reply Confirmation Card (Android RemoteInput)
                        if (a.type === 'notification_reply_proposal' && a.data?.key) {
                          return <NotificationReplyProposalCard key={a.data.proposal_id || i} proposal={a.data} />;
                        }

                        // G8. One-Tap Native Android Permission Card (Notifications / DND / Brightness)
                        if (a.type === 'phone_permission_card' && a.data?.permission) {
                          return <PhonePermissionCard key={i} data={a.data} />;
                        }

                        // H. Fallback for device actions / proactive workers / generic actions
                        const isError = a.result === 'error';
                        return (
                          <div
                            key={i}
                            className="action-badge"
                            style={{
                              alignSelf: 'flex-start',
                              ...(isError ? { background: 'rgba(239, 68, 68, 0.15)', color: '#fca5a5', border: '1px solid rgba(239, 68, 68, 0.35)' } : {})
                            }}
                          >
                            {isError ? '❌' : '✅'} {a.service || a.type} {a.entity_id || ''}
                          </div>
                        );
                      })}

                      {scheduled?.map((s: any, i: number) => (
                        <div key={i} className="action-badge" style={{ background: 'rgba(234, 179, 8, 0.15)', color: '#fbbf24', border: '1px solid rgba(234, 179, 8, 0.3)', alignSelf: 'flex-start' }}>
                          ⏰ {s.title} ({s.delay_seconds || Math.round((s.wait_ms || 0) / 1000)}s)
                        </div>
                      ))}
                    </div>
                  );
                })()}
              </div>
            </div>
          </React.Fragment>
        ))}
        <div ref={chatEndRef} />
      </div>

      {/* Habit-Based Proactive Setup Suggestion Banner (opt-in, deduplicated) */}
      {!disableGlobalVoiceListeners && (
        <SetupSuggestionBanner connectionId={activeConnection?.id} />
      )}

      {/* Voice Error Banner */}
      {voiceError && (
        <div style={{ padding: '6px 12px', margin: '4px 12px', borderRadius: '10px', background: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.3)', color: '#fca5a5', fontSize: '0.78rem' }}>
          🎤 {voiceError}
        </div>
      )}

      {/* Speaking Indicator with quick mute */}
      {isSpeaking && !isListening && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', padding: '5px 12px', background: 'rgba(99, 102, 241, 0.12)', border: '1px solid rgba(99, 102, 241, 0.28)', borderRadius: '12px', margin: '4px 12px' }}>
          <span style={{ fontSize: '0.78rem', color: '#a5b4fc', fontWeight: 600 }}>🔊 Butler spreekt...</span>
          <button
            type="button"
            onClick={() => stopCurrentSpeech()}
            style={{ background: 'rgba(255,255,255,0.1)', border: 'none', color: '#e2e8f0', borderRadius: '8px', padding: '2px 8px', fontSize: '0.74rem', cursor: 'pointer', fontWeight: 600 }}
          >
            🔇 Stop
          </button>
        </div>
      )}

      {/* Voice Transcript & Listening Waveform Indicator */}
      {isListening && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', padding: '6px 12px', background: isFinalizing ? 'rgba(99, 102, 241, 0.12)' : isHoldMode ? 'rgba(245, 158, 11, 0.14)' : 'rgba(239, 68, 68, 0.08)', borderRadius: '12px', margin: '4px 12px' }}>
          <div className="waveform-bars">
            {[0.55, 0.85, 1.0, 0.8, 0.5].map((weight, idx) => {
              const dynamicHeight = isFinalizing
                ? 8
                : Math.max(5, Math.min(22, Math.round(5 + (audioLevel / 100) * 17 * weight)));
              return (
                <div
                  key={idx}
                  className="waveform-bar"
                  style={{
                    background: isFinalizing ? '#818cf8' : isHoldMode ? '#f59e0b' : '#ef4444',
                    height: `${dynamicHeight}px`,
                    animation: activeEngine === 'deepgram' ? 'none' : undefined,
                    transition: 'height 80ms ease-out'
                  }}
                />
              );
            })}
          </div>
          <span style={{ fontSize: '0.8rem', color: isFinalizing ? '#a5b4fc' : isHoldMode ? '#fbbf24' : '#ef4444', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {partialTranscript
              ? `${isHoldMode ? '🔒 ' : isWhisper ? '🤫 ' : ''}${partialTranscript}${isFinalizing ? ' …' : ''}`
              : isFinalizing
                ? 'Even verwerken...'
                : isHoldMode
                  ? '🔒 Blijf vasthouden — laat los om te versturen'
                  : 'Butler luistert...'}
          </span>
        </div>
      )}

      {/* Unmapped NFC Sticker Quick-Assign Banner */}
      {unmappedNfcTag && (
        <div style={{
          margin: '4px 12px',
          padding: '10px 12px',
          borderRadius: '12px',
          background: 'linear-gradient(135deg, rgba(16, 185, 129, 0.14), rgba(99, 102, 241, 0.14))',
          border: '1px solid rgba(52, 211, 153, 0.4)',
          display: 'flex',
          flexDirection: 'column',
          gap: '6px'
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.8rem', fontWeight: 700, color: '#6ee7b7' }}>
            <span>🏷️ Nieuwe NFC-tag gescand ({unmappedNfcTag.uid})</span>
            <button type="button" onClick={() => setUnmappedNfcTag(null)} style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
          </div>
          <input
            type="text"
            value={nfcLabelInput}
            onChange={e => setNfcLabelInput(e.target.value)}
            placeholder="Naam (bv. Nachtkastje of Wasmachine)"
            style={{ padding: '6px 9px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.14)', background: 'rgba(15,23,42,0.7)', color: '#fff', fontSize: '0.78rem' }}
          />
          <input
            type="text"
            value={nfcCommandInput}
            onChange={e => setNfcCommandInput(e.target.value)}
            placeholder="Butler commando (bv. Ik ga slapen, alles uit en Niet Storen aan)"
            style={{ padding: '6px 9px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.14)', background: 'rgba(15,23,42,0.7)', color: '#fff', fontSize: '0.78rem' }}
          />
          <button
            type="button"
            disabled={!nfcCommandInput.trim()}
            onClick={() => {
              saveNfcMapping({
                uid: unmappedNfcTag.uid,
                label: nfcLabelInput.trim() || `NFC ${unmappedNfcTag.uid.slice(0, 8)}`,
                command: nfcCommandInput.trim()
              });
              const cmd = nfcCommandInput.trim();
              setUnmappedNfcTag(null);
              sendMessage(cmd);
            }}
            style={{ padding: '7px 11px', borderRadius: '8px', border: 'none', background: '#10b981', color: '#fff', fontWeight: 700, fontSize: '0.78rem', cursor: 'pointer' }}
          >
            💾 Opslaan & Direct Uitvoeren
          </button>
        </div>
      )}

      {/* Pending Multimodal Attachments Preview (Camera / Photo / PDF / Shared) */}
      {pendingAttachments.length > 0 && (
        <div style={{ display: 'flex', gap: '8px', padding: '4px 12px', flexWrap: 'wrap' }}>
          {pendingAttachments.map((att, idx) => (
            <div
              key={idx}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                padding: '4px 8px',
                borderRadius: '10px',
                background: 'rgba(99, 102, 241, 0.18)',
                border: '1px solid rgba(129, 140, 248, 0.4)',
                fontSize: '0.74rem',
                color: '#e0e7ff'
              }}
            >
              {att.kind === 'image' ? (
                <img src={att.dataUrl} alt={att.fileName} style={{ width: '24px', height: '24px', objectFit: 'cover', borderRadius: '5px' }} />
              ) : (
                <span>📄</span>
              )}
              <span style={{ maxWidth: '130px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.fileName}</span>
              <button
                type="button"
                onClick={() => setPendingAttachments(prev => prev.filter((_, i) => i !== idx))}
                style={{ background: 'none', border: 'none', color: '#fca5a5', cursor: 'pointer', fontSize: '0.85rem', padding: 0 }}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Input Bar */}
      <form onSubmit={handleSubmit} className="chat-input-form">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,application/pdf"
          onChange={handleFilePicked}
          style={{ display: 'none' }}
        />
        <div className="input-group">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title="Foto, bonnetje, screenshot of PDF meesturen voor Gemini Vision"
            style={{
              padding: '0 10px',
              borderRadius: '10px',
              border: '1px solid rgba(255,255,255,0.12)',
              background: pendingAttachments.length > 0 ? 'rgba(99,102,241,0.28)' : 'rgba(255,255,255,0.05)',
              color: '#e2e8f0',
              fontSize: '1.05rem',
              cursor: 'pointer',
              flexShrink: 0
            }}
          >
            📎
          </button>
          <input
            type="text"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            placeholder={pendingAttachments.length > 0 ? 'Wat wil je met deze bijlage doen?' : 'Vraag Butler iets of tik/houd microfoon vast...'}
            disabled={false}
          />
          <button
            type="button"
            className={`voice-btn ${isListening ? 'listening' : ''} ${isStarting ? 'connecting' : ''}`}
            onPointerDown={() => {
              if (isStarting || isListening) return;
              if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
              holdTimerRef.current = setTimeout(() => {
                holdTimerRef.current = null;
                suppressNextClickRef.current = true;
                stopCurrentSpeech();
                startListening();
                setHoldMode(true);
              }, 380);
            }}
            onPointerUp={() => {
              if (holdTimerRef.current) {
                clearTimeout(holdTimerRef.current);
                holdTimerRef.current = null;
              }
              if (isHoldMode) {
                setHoldMode(false);
              }
            }}
            onPointerCancel={() => {
              if (holdTimerRef.current) {
                clearTimeout(holdTimerRef.current);
                holdTimerRef.current = null;
              }
              if (isHoldMode) {
                setHoldMode(false);
              }
            }}
            onContextMenu={(e) => e.preventDefault()}
            onClick={() => {
              if (suppressNextClickRef.current) {
                suppressNextClickRef.current = false;
                return;
              }
              stopCurrentSpeech();
              if (isListening) {
                stopListening('user_tap');
              } else {
                startListening();
              }
            }}
            disabled={isStarting}
            style={{
              backgroundColor: isHoldMode ? '#f59e0b' : isListening ? '#ef4444' : isStarting ? '#eab308' : undefined,
              touchAction: 'none',
              userSelect: 'none'
            }}
            title={isListening ? 'Tik om direct te verzenden' : 'Tik (handsfree) of houd ingedrukt (push-to-talk)'}
          >
            {isHoldMode ? '🔒' : isListening ? '🛑' : isStarting ? '⏳' : '🎙️'}
          </button>
          <button type="submit" disabled={loading || (!inputText.trim() && pendingAttachments.length === 0)}>
            {loading ? '...' : 'Verstuur'}
          </button>
        </div>
      </form>
    </div>
  )
}
