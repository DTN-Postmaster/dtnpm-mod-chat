import { h } from 'preact';
import { useState, useEffect, useRef } from 'preact/hooks';
import { renderMarkdown } from '@dtnpm/web-core-ui/utils/markdown';
import { SecurityBadge } from '@dtnpm/web-core-ui/components/SecurityBadge';
import { Icon } from '@dtnpm/web-core-ui/components/Icon';
import { BundleInspectorModal } from '@dtnpm/web-core-ui/components/BundleInspectorModal';

export interface ChatMessage {
  id: string;
  conversation_peer: string;
  sender_eid: string;
  recipient_eid: string;
  content: string;
  direction: 'inbound' | 'outbound';
  status: 'queued' | 'sent' | 'received';
  is_read: boolean;
  is_sticky?: boolean;
  timestamp: number;
  expiry_timestamp?: number;
  created_at: string;
  auth_status?: string;
  delivery_status?: 'received' | 'forwarded' | 'delivered' | 'deleted';
  delivery_reason?: number;
  delivery_updated_at?: number;
}

export interface ConversationSummary {
  peer: string;
  callsign?: string;
  last_message: string;
  last_direction: 'inbound' | 'outbound';
  last_status: 'queued' | 'sent' | 'received';
  last_timestamp: number;
  last_created_at: string;
  unread_count: number;
  total_messages: number;
}

export function normalizeChatTarget(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return 'dtn:none';
  if (trimmed.startsWith('ipn:')) return trimmed;

  if (trimmed.startsWith('dtn://')) {
    const stripped = trimmed.slice(6);
    const parts = stripped.split('/').filter((p) => p.trim().length > 0);
    if (parts.length === 0) {
      return 'dtn://none/chat';
    } else if (parts.length === 1) {
      return `dtn://${parts[0].toLowerCase()}/chat`;
    } else {
      const node = parts[0].toLowerCase();
      const service = parts.slice(1).join('/');
      return `dtn://${node}/${service}`;
    }
  } else {
    const clean = trimmed.replace(/^\/+|\/+$/g, '').toLowerCase();
    return `dtn://${clean}/chat`;
  }
}

export type SseStatus = 'connected' | 'disconnected' | 'connecting';

export interface ChatViewProps {
  stationCallsign?: string;
  stationNodeId?: string;
  peerSuggestions?: string[];
  lastReceivedChatMessage?: ChatMessage | null;
  onUnreadTotalChange?: (total: number) => void;
  /** Live SSE stream state from the host shell (preferred when provided). */
  sseStatus?: SseStatus;
  /** Explicit boolean override indicating whether SSE is connected. */
  sseConnected?: boolean;
}

const FALLBACK_POLL_INTERVAL_MS = 4_000;
const MAX_EXPIRY_TIMEOUT_MS = 2_147_483_647;
const EXPIRY_TIMER_BUFFER_MS = 50;

function resolveSseConnected(sseConnected?: boolean, sseStatus?: SseStatus): boolean {
  if (typeof sseConnected === 'boolean') return sseConnected;
  if (sseStatus !== undefined) return sseStatus === 'connected';
  return true;
}

function isNearBottom(el: HTMLElement | null): boolean {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 100;
}

function messagesEqual(a: ChatMessage[], b: ChatMessage[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.status !== y.status ||
      x.is_read !== y.is_read ||
      x.is_sticky !== y.is_sticky ||
      x.content !== y.content ||
      x.auth_status !== y.auth_status ||
      x.expiry_timestamp !== y.expiry_timestamp ||
      x.delivery_status !== y.delivery_status ||
      x.delivery_updated_at !== y.delivery_updated_at
    ) {
      return false;
    }
  }
  return true;
}

// Format short UTC timestamp: "14:32 UTC" for today, or "Nov 4 14:32 UTC"
function formatMessageTime(isoStr: string | number): string {
  try {
    const d = typeof isoStr === 'number' ? new Date(isoStr) : new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const isToday =
      d.getUTCDate() === now.getUTCDate() &&
      d.getUTCMonth() === now.getUTCMonth() &&
      d.getUTCFullYear() === now.getUTCFullYear();

    const timeStr = `${d.toISOString().slice(11, 16)} UTC`;
    if (isToday) return timeStr;
    return `${d.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })} ${timeStr}`;
  } catch {
    return '';
  }
}

function isMessageExpired(expiryTimestamp: number | undefined, nowMs: number): boolean {
  return (
    typeof expiryTimestamp === 'number' &&
    Number.isFinite(expiryTimestamp) &&
    expiryTimestamp > 0 &&
    expiryTimestamp <= nowMs
  );
}

function formatExpiryTooltip(expiryTimestamp: number): string {
  if (Number.isFinite(expiryTimestamp)) {
    const d = new Date(expiryTimestamp);
    if (!Number.isNaN(d.getTime())) {
      const utc = d.toISOString().replace('T', ' ').slice(0, 19);
      return `Lifetime expired on ${utc} UTC — retained under station storage quota`;
    }
  }
  return 'Lifetime expired — retained under station storage quota';
}

function getMessageBubbleClasses(isOutbound: boolean, isExpired: boolean): string {
  if (isExpired) {
    return isOutbound
      ? 'bg-slate-600/85 dark:bg-slate-700 text-slate-50 dark:text-slate-200 border border-dashed border-slate-500 dark:border-slate-500 rounded-br-none'
      : 'bg-slate-100 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300 border border-dashed border-slate-300 dark:border-slate-600 rounded-bl-none';
  }
  return isOutbound
    ? 'bg-emerald-600 text-white dark:bg-emerald-700 rounded-br-none'
    : 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-bl-none';
}

function getMessageFooterClasses(isOutbound: boolean, isExpired: boolean): string {
  if (isExpired) {
    return isOutbound
      ? 'text-slate-200 dark:text-slate-300'
      : 'text-slate-500 dark:text-slate-400';
  }
  return isOutbound ? 'text-emerald-100' : 'text-slate-400';
}

export function ChatView({
  stationCallsign,
  stationNodeId = 'dtn://station/',
  peerSuggestions = [],
  lastReceivedChatMessage,
  onUnreadTotalChange,
  sseStatus,
  sseConnected,
}: ChatViewProps) {
  const isSseConnected = resolveSseConnected(sseConnected, sseStatus);
  const isExplicitlyDisconnected =
    sseConnected === false || (sseConnected === undefined && sseStatus === 'disconnected');

  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedPeer, setSelectedPeer] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [lifetime, setLifetime] = useState('3600');
  const [showRoutingOptions, setShowRoutingOptions] = useState(false);
  const [hopLimit, setHopLimit] = useState('');
  const [aprsPath, setAprsPath] = useState('');
  const [sprayQuota, setSprayQuota] = useState('');
  const [statusReports, setStatusReports] = useState(false);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [searchFilter, setSearchFilter] = useState('');
  const [showNewChatModal, setShowNewChatModal] = useState(false);
  const [newChatInput, setNewChatInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [expiryTick, setExpiryTick] = useState(0);
  const [inspectBundleId, setInspectBundleId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const activePeerRef = useRef<string | null>(null);
  const messagesEpochRef = useRef(0);
  const initialLoadAbortRef = useRef<AbortController | null>(null);
  const messagesFetchAbortRef = useRef<AbortController | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const hasBeenDisconnectedRef = useRef(false);
  const recentlySentRef = useRef<Map<string, number>>(new Map());
  const scrollModeRef = useRef<'none' | 'auto' | 'smooth'>('auto');
  const onUnreadTotalChangeRef = useRef(onUnreadTotalChange);
  onUnreadTotalChangeRef.current = onUnreadTotalChange;

  const abortPendingPoll = () => {
    if (pollAbortRef.current) {
      pollAbortRef.current.abort();
      pollAbortRef.current = null;
    }
  };

  const abortMessagesFetch = () => {
    if (messagesFetchAbortRef.current) {
      messagesFetchAbortRef.current.abort();
      messagesFetchAbortRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      initialLoadAbortRef.current?.abort();
      initialLoadAbortRef.current = null;
      abortMessagesFetch();
      abortPendingPoll();
    };
  }, []);

  const reconcileMessages = (prev: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] => {
    const now = Date.now();
    const seen = new Set<string>();
    const next: ChatMessage[] = [];

    for (const msg of incoming) {
      if (!seen.has(msg.id)) {
        seen.add(msg.id);
        next.push(msg);
        recentlySentRef.current.delete(msg.id);
      }
    }

    for (const [id, expiresAt] of recentlySentRef.current.entries()) {
      if (now > expiresAt) {
        recentlySentRef.current.delete(id);
      }
    }

    for (const msg of prev) {
      if (!seen.has(msg.id) && recentlySentRef.current.has(msg.id)) {
        seen.add(msg.id);
        next.push(msg);
      }
    }

    if (messagesEqual(prev, next)) {
      return prev;
    }

    if (next.length > prev.length && isNearBottom(messagesContainerRef.current)) {
      scrollModeRef.current = 'smooth';
    }
    return next;
  };

  // Fetch all conversation summaries
  const fetchConversations = async (keepSelection?: string, signal?: AbortSignal) => {
    try {
      const res = await fetch('/api/chat/v1/conversations', signal ? { signal } : undefined);
      if (!mountedRef.current || signal?.aborted) return;
      if (res.ok) {
        const data = await res.json();
        if (!mountedRef.current || signal?.aborted) return;
        if (Array.isArray(data)) {
          setConversations(data);

          // Update total unread
          const totalUnread = data.reduce((acc, c) => acc + (c.unread_count || 0), 0);
          onUnreadTotalChangeRef.current?.(totalUnread);

          // Auto-select first conversation if none selected and on desktop
          if (!keepSelection && !activePeerRef.current && data.length > 0 && window.innerWidth >= 768) {
            selectConversation(data[0].peer);
          }
        }
      }
    } catch (e: any) {
      if (e?.name === 'AbortError' || signal?.aborted || !mountedRef.current) return;
      console.error('Failed to load chat conversations', e);
    }
  };

  // Fetch message history for a peer
  const fetchMessages = async (peer: string) => {
    const reqEpoch = ++messagesEpochRef.current;
    abortPendingPoll();
    abortMessagesFetch();
    const controller = new AbortController();
    messagesFetchAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/chat/v1/messages?peer=${encodeURIComponent(peer)}`, {
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      if (res.ok) {
        const data = await res.json();
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          reqEpoch !== messagesEpochRef.current ||
          activePeerRef.current !== peer
        ) {
          return;
        }
        if (Array.isArray(data)) {
          setMessages((prev) => reconcileMessages(prev, data));
        }

        // Mark as read immediately on viewing (ignore if offline)
        fetch('/api/chat/v1/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ peer }),
        }).catch(() => {});

        // Update local unread status for this conversation
        setConversations((prev) =>
          prev.map((c) => (c.peer === peer ? { ...c, unread_count: 0 } : c))
        );
      } else {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || `HTTP ${res.status}`);
      }
    } catch (e: any) {
      if (e?.name === 'AbortError' || controller.signal.aborted || !mountedRef.current) return;
      setError(e.message || 'Failed to load conversation history');
    } finally {
      if (messagesFetchAbortRef.current === controller) {
        messagesFetchAbortRef.current = null;
        if (mountedRef.current) {
          setLoading(false);
        }
      }
    }
  };

  // Select a conversation thread
  const selectConversation = (peer: string) => {
    activePeerRef.current = peer;
    messagesEpochRef.current += 1;
    abortPendingPoll();
    scrollModeRef.current = 'auto';
    setSelectedPeer(peer);
    fetchMessages(peer);
  };

  // Initial load
  useEffect(() => {
    const controller = new AbortController();
    initialLoadAbortRef.current = controller;
    fetchConversations(undefined, controller.signal);
    return () => {
      controller.abort();
      if (initialLoadAbortRef.current === controller) {
        initialLoadAbortRef.current = null;
      }
    };
  }, []);

  // Handle incoming live SSE chat messages
  useEffect(() => {
    if (!lastReceivedChatMessage) return;
    const msg = lastReceivedChatMessage;
    const currentPeer = activePeerRef.current;
    const controller = new AbortController();

    // Refresh conversation list to get updated snippets & counts
    fetchConversations(currentPeer || undefined, controller.signal);

    // If belongs to currently opened conversation, append dynamically
    const normSelected = currentPeer ? normalizeChatTarget(currentPeer) : '';
    if (
      currentPeer &&
      (normalizeChatTarget(msg.conversation_peer || '') === normSelected ||
        normalizeChatTarget(msg.sender_eid) === normSelected)
    ) {
      setMessages((prev) => {
        // Update existing message in place (e.g., live delivery receipt via SSE)
        if (prev.some((m) => m.id === msg.id)) {
          return prev.map((m) => (m.id === msg.id ? msg : m));
        }
        if (isNearBottom(messagesContainerRef.current)) {
          scrollModeRef.current = 'smooth';
        }
        return [...prev, msg];
      });

      // Automatically mark as read if active
      if (msg.direction === 'inbound') {
        fetch('/api/chat/v1/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ peer: currentPeer }),
        }).catch(() => {});
      }
    }

    return () => {
      controller.abort();
    };
  }, [lastReceivedChatMessage]);

  // Local zero-network timer to re-render when the earliest visible message expires (ADR 16)
  useEffect(() => {
    const now = Date.now();
    let nextExpiryMs: number | null = null;
    for (const m of messages) {
      if (
        typeof m.expiry_timestamp === 'number' &&
        Number.isFinite(m.expiry_timestamp) &&
        m.expiry_timestamp > now
      ) {
        if (nextExpiryMs === null || m.expiry_timestamp < nextExpiryMs) {
          nextExpiryMs = m.expiry_timestamp;
        }
      }
    }
    if (nextExpiryMs === null) return;

    const delay = Math.min(
      Math.max(nextExpiryMs - now, 0) + EXPIRY_TIMER_BUFFER_MS,
      MAX_EXPIRY_TIMEOUT_MS
    );
    const timer = window.setTimeout(() => {
      setExpiryTick((t) => t + 1);
    }, delay);

    return () => {
      window.clearTimeout(timer);
    };
  }, [messages, expiryTick]);

  // Track explicit SSE disconnections so reconnect triggers a one-shot catch-up sync
  useEffect(() => {
    if (isExplicitlyDisconnected) {
      hasBeenDisconnectedRef.current = true;
    }
  }, [isExplicitlyDisconnected]);

  // Fallback periodic sync ONLY when SSE is disconnected/unavailable (ADR 0012).
  // While SSE is connected, updates rely purely on real-time `chat_message` events.
  useEffect(() => {
    const runFallbackSync = async () => {
      if (!mountedRef.current || pollAbortRef.current !== null) return;
      const controller = new AbortController();
      pollAbortRef.current = controller;

      const reqPeer = activePeerRef.current;
      const reqEpoch = messagesEpochRef.current;

      try {
        const tasks: Promise<unknown>[] = [
          fetchConversations(reqPeer || undefined, controller.signal),
        ];

        if (reqPeer) {
          tasks.push(
            fetch(`/api/chat/v1/messages?peer=${encodeURIComponent(reqPeer)}`, {
              signal: controller.signal,
            })
              .then((res) => (res.ok ? res.json() : null))
              .then((data: ChatMessage[] | null) => {
                if (!mountedRef.current || controller.signal.aborted || !Array.isArray(data)) {
                  return;
                }
                if (reqEpoch !== messagesEpochRef.current || activePeerRef.current !== reqPeer) {
                  return;
                }
                setMessages((prev) => reconcileMessages(prev, data));
              })
              .catch(() => {})
          );
        }

        await Promise.allSettled(tasks);
      } finally {
        if (pollAbortRef.current === controller) {
          pollAbortRef.current = null;
        }
      }
    };

    if (isSseConnected) {
      abortPendingPoll();
      if (hasBeenDisconnectedRef.current) {
        hasBeenDisconnectedRef.current = false;
        void runFallbackSync();
      }
      return () => {
        abortPendingPoll();
      };
    }

    const timer = window.setInterval(() => {
      hasBeenDisconnectedRef.current = true;
      void runFallbackSync();
    }, FALLBACK_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
      abortPendingPoll();
    };
  }, [isSseConnected]);

  // Scroll to bottom only when explicitly requested (initial load, send, or near-bottom new message)
  useEffect(() => {
    const mode = scrollModeRef.current;
    if (mode === 'none' || messages.length === 0) return;
    scrollModeRef.current = 'none';
    messagesEndRef.current?.scrollIntoView({ behavior: mode });
  }, [messages]);

  // Escape key closes modal
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && showNewChatModal) {
        setShowNewChatModal(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showNewChatModal]);

  // Send message
  const handleSendMessage = async (e?: Event) => {
    if (e) e.preventDefault();
    const content = inputText.trim();
    if (!content || !selectedPeer || sending) return;

    setSending(true);
    setError(null);
    messagesEpochRef.current += 1;
    abortPendingPoll();

    try {
      const lifetimeSecs = parseInt(lifetime, 10);
      const validLifetime = !isNaN(lifetimeSecs) && lifetimeSecs > 0 ? lifetimeSecs : 3600;

      const payload: Record<string, unknown> = {
        peer: selectedPeer,
        content,
        lifetime: validLifetime,
      };
      const rawHop = hopLimit.trim();
      if (rawHop.length > 0) {
        if (!/^\d+$/.test(rawHop)) {
          setError('Hop Limit must be an integer between 1 and 255');
          setSending(false);
          return;
        }
        const parsedHopLimit = Number(rawHop);
        if (parsedHopLimit < 1 || parsedHopLimit > 255) {
          setError('Hop Limit must be an integer between 1 and 255');
          setSending(false);
          return;
        }
        payload.hop_limit = parsedHopLimit;
      }
      const trimmedAprs = aprsPath.trim();
      if (trimmedAprs.length > 0) {
        payload.aprs_path = trimmedAprs;
      }
      const rawSpray = sprayQuota.trim();
      if (rawSpray.length > 0) {
        if (!/^\d+$/.test(rawSpray)) {
          setError('Spray Quota must be a positive integer (>= 1)');
          setSending(false);
          return;
        }
        const parsedSprayQuota = Number(rawSpray);
        if (parsedSprayQuota < 1 || parsedSprayQuota > 4294967295) {
          setError('Spray Quota must be a positive integer (>= 1)');
          setSending(false);
          return;
        }
        payload.spray_quota = parsedSprayQuota;
      }
      if (statusReports) {
        payload.status_reports = true;
      }

      const res = await fetch('/api/chat/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!mountedRef.current) return;

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Failed to send: HTTP ${res.status}`);
      }

      const sentMsg: ChatMessage = await res.json();
      if (!mountedRef.current) return;
      messagesEpochRef.current += 1;
      abortPendingPoll();
      recentlySentRef.current.set(sentMsg.id, Date.now() + 10_000);
      scrollModeRef.current = 'smooth';
      setMessages((prev) => (prev.some((m) => m.id === sentMsg.id) ? prev : [...prev, sentMsg]));
      setInputText('');

      // Refresh list to show latest snippet
      fetchConversations(selectedPeer);

      // Focus back to input
      inputRef.current?.focus();
    } catch (err: any) {
      if (!mountedRef.current) return;
      setError(err.message || 'Failed to dispatch chat message');
    } finally {
      if (mountedRef.current) {
        setSending(false);
      }
    }
  };

  // Start new conversation from modal
  const handleStartNewChat = async () => {
    const raw = newChatInput.trim();
    if (!raw) return;

    const target = normalizeChatTarget(raw);
    setShowNewChatModal(false);
    setNewChatInput('');

    try {
      await fetch('/api/chat/v1/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ peer: target }),
      });
      await fetchConversations(target);
    } catch (e) {
      console.error('Failed to create persistent conversation', e);
    }

    if (mountedRef.current) {
      selectConversation(target);
    }
  };

  // Filter conversations
  const filteredConversations = conversations.filter((c) => {
    const q = searchFilter.toLowerCase();
    return (
      c.peer.toLowerCase().includes(q) ||
      (c.last_message && c.last_message.toLowerCase().includes(q))
    );
  });

  const selectedConv = conversations.find((c) => c.peer === selectedPeer);
  const activeTitle = selectedPeer || '';

  return (
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
      {/* Top Banner / Breadcrumb */}
      <div class="mb-4 flex items-center justify-between">
        <div>
          <h1 class="text-2xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center space-x-2">
            <Icon name="message-square" size={20} className="text-slate-500 dark:text-slate-400" />
            <span>Interactive Chat</span>
          </h1>
          <p class="text-sm text-slate-500 dark:text-slate-400">
            Amateur radio store-and-forward messaging via endpoint{' '}
            <code class="px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 font-mono text-xs text-emerald-700 dark:text-emerald-300">
              {stationNodeId.replace(/\/$/, '')}/chat
            </code>
          </p>
        </div>

        <button
          onClick={() => setShowNewChatModal(true)}
          class="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-lg text-sm font-medium bg-emerald-600 hover:bg-emerald-500 text-white shadow-sm transition-colors"
        >
          <Icon name="square-pen" size={14} />
          <span>New Chat</span>
        </button>
      </div>

      {/* Main Dual-Pane Window */}
      <div class="bg-white dark:bg-slate-800 rounded-2xl shadow-sm border border-slate-200 dark:border-slate-700 overflow-hidden flex h-[720px] max-h-[82vh]">
        {/* Left Sidebar: Conversations List */}
        <aside
          class={`w-full md:w-80 lg:w-96 flex-shrink-0 border-r border-slate-200 dark:border-slate-700 flex flex-col bg-slate-50/50 dark:bg-slate-800/50 ${
            selectedPeer ? 'hidden md:flex' : 'flex'
          }`}
        >
          {/* Search Header */}
          <div class="p-3.5 border-b border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800">
            <div class="relative">
              <span class="absolute inset-y-0 left-0 pl-3 flex items-center text-slate-400 text-sm">
                <Icon name="search" size={14} className="text-slate-400" />
              </span>
              <input
                type="text"
                placeholder="Search callsign or EID..."
                aria-label="Search conversations"
                value={searchFilter}
                onInput={(e) => setSearchFilter((e.target as HTMLInputElement).value)}
                class="w-full pl-9 pr-3 py-1.5 text-sm bg-slate-100 dark:bg-slate-700/60 text-slate-900 dark:text-white rounded-lg border border-transparent focus:border-emerald-500 focus:bg-white dark:focus:bg-slate-800 outline-none transition"
              />
            </div>
          </div>

          {/* Conversations Thread List */}
          <div class="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-700/50">
            {filteredConversations.length === 0 ? (
              <div class="p-8 text-center text-slate-400">
                <span class="flex justify-center mb-2"><Icon name="inbox" size={28} className="text-slate-300 dark:text-slate-600" /></span>
                <p class="text-sm font-medium text-slate-600 dark:text-slate-300">
                  No conversations yet
                </p>
                <p class="text-xs text-slate-400 mt-1">
                  Click "+ New Chat" above to reach a station or wait for incoming bundles.
                </p>
              </div>
            ) : (
              filteredConversations.map((c) => {
                const isSelected = c.peer === selectedPeer;
                const title = c.peer;

                return (
                  <button
                    key={c.peer}
                    onClick={() => selectConversation(c.peer)}
                    class={`w-full text-left p-3.5 flex items-start space-x-3 transition-colors ${
                      isSelected
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-l-4 border-emerald-600 dark:border-emerald-500'
                        : 'hover:bg-slate-100/70 dark:hover:bg-slate-750'
                    }`}
                  >
                    {/* Station Avatar Icon */}
                    <div class="w-10 h-10 rounded-full flex-shrink-0 flex items-center justify-center font-bold text-xs bg-emerald-600 text-white shadow-sm font-mono">
                      {c.peer.replace(/^dtn:\/\//, '').substring(0, 2).toUpperCase()}
                    </div>

                    <div class="flex-1 min-w-0">
                      <div class="flex items-center justify-between mb-0.5">
                        <span class="font-bold text-sm text-slate-900 dark:text-white truncate font-mono">
                          {title}
                        </span>
                        <span class="text-xs text-slate-400 whitespace-nowrap ml-2">
                          {formatMessageTime(c.last_created_at)}
                        </span>
                      </div>

                      <p class="text-xs text-slate-500 dark:text-slate-400 truncate flex items-center space-x-1">
                        <span class="opacity-70">
                          <Icon name={c.last_direction === 'outbound' ? 'arrow-up-right' : 'arrow-down-left'} size={13} className="text-slate-400" />
                        </span>
                        <span class="truncate">{c.last_message || '(No message)'}</span>
                      </p>
                    </div>

                    {/* Unread badge */}
                    {c.unread_count > 0 && (
                      <span class="ml-2 inline-flex items-center justify-center px-2 py-0.5 text-xs font-bold leading-none text-white bg-emerald-600 rounded-full shadow-sm">
                        {c.unread_count}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Pane: Active Thread */}
        <section
          class={`flex-1 flex flex-col bg-white dark:bg-slate-800 ${
            !selectedPeer ? 'hidden md:flex' : 'flex'
          }`}
        >
          {selectedPeer ? (
            <>
              {/* Active Conversation Header */}
              <div class="px-4 py-3.5 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between bg-slate-50/70 dark:bg-slate-800/80">
                <div class="flex items-center space-x-3">
                  {/* Back button for mobile */}
                  <button
                    onClick={() => {
                      activePeerRef.current = null;
                      messagesEpochRef.current += 1;
                      abortPendingPoll();
                      abortMessagesFetch();
                      setLoading(false);
                      setSelectedPeer(null);
                    }}
                    aria-label="Back to conversations"
                    class="md:hidden p-1.5 text-slate-500 hover:text-slate-800 dark:hover:text-white rounded-lg"
                  >
                    ←
                  </button>

                  <div class="w-9 h-9 rounded-full flex items-center justify-center font-bold text-xs bg-emerald-600 text-white font-mono">
                    {selectedPeer.replace(/^dtn:\/\//, '').substring(0, 2).toUpperCase()}
                  </div>

                  <div>
                    <h2 class="font-bold text-slate-900 dark:text-white flex items-center space-x-2">
                      <span class="font-mono">{selectedPeer}</span>
                    </h2>
                    <p class="text-xs font-mono text-slate-500 dark:text-slate-400">
                      Destination EID: {selectedPeer}
                    </p>
                  </div>
                </div>

                <div class="flex items-center space-x-2">
                  <button
                    onClick={() => fetchMessages(selectedPeer)}
                    title="Reload thread"
                    aria-label="Reload thread"
                    class="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg transition"
                  >
                    <Icon name="refresh-cw" size={14} />
                  </button>
                </div>
              </div>

              {/* Error Alert */}
              {error && (
                <div role="alert" class="mx-4 my-2 p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs text-red-600 dark:text-red-400">
                  {error}
                </div>
              )}

              {/* Messages Bubble Thread */}
              <div
                ref={messagesContainerRef}
                class="flex-1 p-4 overflow-y-auto space-y-3 bg-slate-100/40 dark:bg-slate-900/40"
              >
                {loading && messages.length === 0 ? (
                  <div class="flex justify-center items-center h-full text-slate-400 text-sm">
                    <span>Loading conversation...</span>
                  </div>
                ) : messages.length === 0 ? (
                  <div class="flex flex-col items-center justify-center h-full text-slate-400 text-center">
                    <span class="mb-2"><Icon name="message-square" size={32} className="text-slate-300 dark:text-slate-600" /></span>
                    <p class="font-medium text-slate-600 dark:text-slate-300">No messages yet</p>
                    <p class="text-xs text-slate-400 mt-1 max-w-sm">
                      Type your message below and press Enter to transmit to{' '}
                      <span class="font-mono text-emerald-600 dark:text-emerald-400">{activeTitle}</span>.
                    </p>
                  </div>
                ) : (
                  (() => {
                    const nowMs = Date.now();
                    return messages.map((m) => {
                      const isOutbound = m.direction === 'outbound';
                      const isExpired = isMessageExpired(m.expiry_timestamp, nowMs);
                      const expiryTooltip = isExpired
                        ? formatExpiryTooltip(m.expiry_timestamp!)
                        : undefined;

                      return (
                        <div
                          key={m.id}
                          class={`flex flex-col ${isOutbound ? 'items-end' : 'items-start'}`}
                        >
                          <div
                            data-expired={isExpired ? 'true' : 'false'}
                            class={`max-w-[80%] sm:max-w-[70%] rounded-2xl px-4 py-2.5 shadow-sm text-sm ${getMessageBubbleClasses(
                              isOutbound,
                              isExpired
                            )}`}
                          >
                            {/* Markdown message body */}
                            <div
                              class="prose prose-sm dark:prose-invert break-words"
                              dangerouslySetInnerHTML={{ __html: renderMarkdown(m.content) }}
                            />

                            {/* Footer: timestamp, expiry & delivery status */}
                            <div
                              class={`mt-1 flex items-center justify-end space-x-1 text-[10px] ${getMessageFooterClasses(
                                isOutbound,
                                isExpired
                              )}`}
                            >
                              <SecurityBadge status={m.auth_status} compact={true} className="mr-0.5" />
                              {m.is_sticky && (
                                <span title="Pinned/sticky: protected against quota eviction" class="inline-flex"><Icon name="pin" size={12} /></span>
                              )}
                              {isExpired && expiryTooltip && (
                                <span
                                  role="img"
                                  aria-label={expiryTooltip}
                                  class="cursor-help"
                                  title={expiryTooltip}
                                >
                                  <Icon name="clock" size={12} />
                                </span>
                              )}
                            <span>{formatMessageTime(m.created_at)}</span>
                            <button
                              type="button"
                              data-testid="inspect-chat-bundle-btn"
                              onClick={() => setInspectBundleId(m.id)}
                              title="Inspect BPv7 bundle"
                              aria-label="Inspect BPv7 bundle"
                              class="inline-flex items-center opacity-60 hover:opacity-100 transition-opacity p-0.5 rounded"
                            >
                              <Icon name="search" size={11} />
                            </button>
                            {isOutbound && (
                              <span
                                title={
                                  m.delivery_status
                                    ? `RFC 9171 status: ${m.delivery_status}${m.delivery_reason !== undefined ? ` (reason ${m.delivery_reason})` : ''}`
                                    : m.status === 'queued'
                                    ? 'Queued in local BPA Outbox (awaiting contact window or active session)'
                                    : 'Sent'
                                }
                              >
                                {m.delivery_status === 'delivered' ? (
                                  <Icon name="check-check" size={12} />
                                ) : m.delivery_status === 'forwarded' ? (
                                  <Icon name="arrow-up-right" size={12} />
                                ) : m.delivery_status === 'received' ? (
                                  <Icon name="check" size={12} />
                                ) : m.delivery_status === 'deleted' ? (
                                  <Icon name="x" size={12} />
                                ) : m.status === 'queued' ? (
                                  <Icon name="clock" size={12} />
                                ) : (
                                  <Icon name="send" size={12} />
                                )}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  });
                  })()
                )}
                <div ref={messagesEndRef} />
              </div>

              {/* Message Input Box */}
              <div class="p-3.5 border-t border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800">
                <form onSubmit={handleSendMessage} class="flex items-end space-x-2">
                  <div class="flex-1 relative">
                    <textarea
                      ref={inputRef}
                      rows={2}
                      value={inputText}
                      aria-label="Message text"
                      placeholder={`Message ${activeTitle}... (Markdown & emojis supported)`}
                      onInput={(e) => setInputText((e.target as HTMLTextAreaElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          handleSendMessage();
                        }
                      }}
                      class="w-full resize-none p-2.5 text-sm bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white rounded-xl border border-slate-200 dark:border-slate-700 focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500 outline-none transition"
                    />
                    <div class="text-[10px] text-slate-400 absolute right-2.5 bottom-2 hidden sm:block">
                      Press <kbd class="px-1 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300">Enter</kbd> to send
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={sending || !inputText.trim()}
                    class="h-[48px] px-4 rounded-xl font-medium text-sm bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white flex items-center justify-center space-x-1.5 shadow-sm transition"
                  >
                    <Icon name={sending ? 'loader-2' : 'send'} size={14} className={sending ? 'animate-spin' : ''} />
                    <span class="hidden sm:inline">Send</span>
                  </button>
                </form>

                {/* Sub-bar: Message Lifetime configuration */}
                <div class="mt-2.5 pt-2 border-t border-slate-100 dark:border-slate-700/60 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div class="flex items-center space-x-2">
                    <label class="flex items-center space-x-1 font-medium text-slate-600 dark:text-slate-300">
                      <Icon name="timer" size={14} className="text-slate-400" />
                      <span>Lifetime:</span>
                    </label>
                    <div class="flex items-center space-x-1.5">
                      <input
                        type="number"
                        min="10"
                        value={lifetime}
                        onInput={(e) => setLifetime((e.target as HTMLInputElement).value)}
                        placeholder="3600"
                        class="w-20 px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-800 dark:text-slate-200 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-emerald-500 transition"
                        title="Bundle lifetime in seconds"
                      />
                      <span class="text-[11px] font-mono text-slate-400">s</span>
                    </div>

                    {/* Quick duration presets */}
                    <div class="flex items-center space-x-1 ml-1">
                      {[
                        { label: '1h', secs: 3600 },
                        { label: '6h', secs: 21600 },
                        { label: '24h', secs: 86400 },
                        { label: '72h', secs: 259200 },
                        { label: '1w', secs: 604800 },
                      ].map((p) => {
                        const isActive = lifetime === p.secs.toString();
                        return (
                          <button
                            key={p.secs}
                            type="button"
                            onClick={() => setLifetime(p.secs.toString())}
                            class={`px-2 py-0.5 rounded text-[11px] font-mono transition ${
                              isActive
                                ? 'bg-emerald-100 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 font-semibold border border-emerald-300 dark:border-emerald-700'
                                : 'bg-slate-100 dark:bg-slate-900 text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200 border border-slate-200 dark:border-slate-700'
                            }`}
                          >
                            {p.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div class="flex items-center space-x-2">
                    {(() => {
                      const activeRoutingCount =
                        (hopLimit.trim() ? 1 : 0) +
                        (aprsPath.trim() ? 1 : 0) +
                        (sprayQuota.trim() ? 1 : 0) +
                        (statusReports ? 1 : 0);
                      return (
                        <button
                          type="button"
                          onClick={() => setShowRoutingOptions((v) => !v)}
                          aria-expanded={showRoutingOptions}
                          class={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition flex items-center space-x-1 ${
                            showRoutingOptions || activeRoutingCount > 0
                              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-700'
                              : 'bg-slate-100 dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                          }`}
                        >
                          <Icon name="compass" size={14} className="text-slate-400" />
                          <span>
                            {activeRoutingCount > 0
                              ? `Routing Options (${activeRoutingCount})`
                              : 'Routing Options'}
                          </span>
                        </button>
                      );
                    })()}
                    <span class="text-[11px] text-slate-400 hidden sm:inline">
                      Default 1h · Transit lifetime (retained locally under storage quota)
                    </span>
                  </div>
                </div>

                {showRoutingOptions && (
                  <div class="mt-2.5 pt-2.5 border-t border-slate-100 dark:border-slate-700/60 grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs">
                    <div>
                      <label class="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Hop Limit
                      </label>
                      <input
                        type="number"
                        min="1"
                        max="255"
                        value={hopLimit}
                        aria-label="Hop Limit"
                        placeholder="Default"
                        onInput={(e) => setHopLimit((e.target as HTMLInputElement).value)}
                        class="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-800 dark:text-slate-200 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      />
                    </div>
                    <div>
                      <label class="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        APRS Path
                      </label>
                      <input
                        type="text"
                        value={aprsPath}
                        aria-label="APRS Path"
                        placeholder="e.g. WIDE1-1,WIDE2-1"
                        onInput={(e) => setAprsPath((e.target as HTMLInputElement).value)}
                        class="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-800 dark:text-slate-200 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      />
                    </div>
                    <div>
                      <label class="block text-[11px] font-medium text-slate-500 dark:text-slate-400 mb-1">
                        Spray Quota
                      </label>
                      <input
                        type="number"
                        min="1"
                        value={sprayQuota}
                        aria-label="Spray Quota"
                        placeholder="None"
                        onInput={(e) => setSprayQuota((e.target as HTMLInputElement).value)}
                        class="w-full px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-800 dark:text-slate-200 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-emerald-500"
                      />
                    </div>
                    <div class="flex items-end justify-between pb-1">
                      <label class="flex items-center space-x-1.5 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={statusReports}
                          aria-label="Request Delivery Receipt"
                          onChange={(e) => setStatusReports((e.target as HTMLInputElement).checked)}
                          class="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                        />
                        <span>Delivery Receipt</span>
                      </label>
                      {(hopLimit.trim() || aprsPath.trim() || sprayQuota.trim() || statusReports) && (
                        <button
                          type="button"
                          onClick={() => {
                            setHopLimit('');
                            setAprsPath('');
                            setSprayQuota('');
                            setStatusReports(false);
                          }}
                          class="text-[11px] text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 underline"
                        >
                          Reset
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            /* Empty State when no conversation selected */
            <div class="flex-1 flex flex-col items-center justify-center p-8 text-center bg-slate-50/50 dark:bg-slate-850">
              <div class="w-16 h-16 rounded-2xl bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center text-3xl shadow-sm mb-4">
                <Icon name="message-square" size={28} />
              </div>
              <h3 class="text-lg font-bold text-slate-800 dark:text-white">
                DTN Chat
              </h3>
              <p class="text-sm text-slate-500 dark:text-slate-400 mt-1 max-w-md">
                Select a conversation thread from the left or start a new direct chat with an amateur radio correspondent.
              </p>
              <button
                onClick={() => setShowNewChatModal(true)}
                class="mt-4 px-4 py-2 rounded-xl text-sm font-semibold bg-emerald-600 hover:bg-emerald-500 text-white shadow-sm transition"
              >
                + Start New Chat
              </button>
            </div>
          )}
        </section>
      </div>

      {/* New Chat Modal */}
      {showNewChatModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="new-chat-title"
          class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm"
        >
          <div class="bg-white dark:bg-slate-800 rounded-2xl shadow-xl max-w-md w-full border border-slate-200 dark:border-slate-700 overflow-hidden">
            <div class="px-5 py-4 border-b border-slate-100 dark:border-slate-700 flex items-center justify-between">
              <h3 id="new-chat-title" class="font-bold text-slate-900 dark:text-white flex items-center space-x-2">
                <Icon name="square-pen" size={18} className="text-slate-500 dark:text-slate-400" />
                <span>Start New Chat</span>
              </h3>
              <button
                onClick={() => setShowNewChatModal(false)}
                aria-label="Close modal"
                class="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 text-lg leading-none"
              >
                <Icon name="x" size={16} />
              </button>
            </div>

            <div class="p-5 space-y-4">
              <div>
                <label for="new-chat-input" class="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                  Correspondent Callsign or EID
                </label>
                <input
                  id="new-chat-input"
                  type="text"
                  placeholder="e.g. F4JXQ or dtn://f4jxq/"
                  value={newChatInput}
                  onInput={(e) => setNewChatInput((e.target as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleStartNewChat();
                    }
                  }}
                  autoFocus
                  class="w-full px-3.5 py-2 text-sm bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white rounded-xl border border-slate-300 dark:border-slate-600 focus:border-emerald-500 outline-none"
                />
                <p class="text-xs text-slate-400 mt-1">
                  Bundles will be dispatched to endpoint{' '}
                  <span class="font-mono text-emerald-600 dark:text-emerald-400">
                    {newChatInput.trim() ? normalizeChatTarget(newChatInput) : 'dtn://<callsign>/chat'}
                  </span>
                </p>
              </div>

              {/* Suggestions chips */}
              {peerSuggestions.length > 0 && (
                <div>
                  <label class="block text-xs font-medium text-slate-500 mb-1.5">
                    Known Station Peers:
                  </label>
                  <div class="flex flex-wrap gap-1.5">
                    {peerSuggestions.map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => setNewChatInput(p)}
                        class="px-2.5 py-1 text-xs rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-700 dark:hover:bg-slate-600 text-slate-700 dark:text-slate-200 font-mono transition"
                      >
                        {p}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div class="px-5 py-3.5 bg-slate-50 dark:bg-slate-750 flex justify-end space-x-2">
              <button
                type="button"
                onClick={() => setShowNewChatModal(false)}
                class="px-4 py-2 text-sm text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-700 rounded-xl transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!newChatInput.trim()}
                onClick={handleStartNewChat}
                class="px-4 py-2 text-sm font-semibold bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-xl shadow-sm transition"
              >
                Open Chat
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Shared Bundle Inspector Modal */}
      <BundleInspectorModal
        bundleId={inspectBundleId}
        onClose={() => setInspectBundleId(null)}
      />
    </div>
  );
}
