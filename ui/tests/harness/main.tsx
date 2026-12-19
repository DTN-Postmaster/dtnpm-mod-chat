import { h, render } from 'preact';
import { useState, useEffect } from 'preact/hooks';
import { ChatView } from '../../src/ChatView';
import type { ChatMessage, SseStatus } from '../../src/ChatView';

interface HarnessControls {
  setSseStatus: (status: SseStatus | undefined) => void;
  setSseConnected: (connected: boolean | undefined) => void;
  pushChatMessage: (msg: ChatMessage) => void;
  setMounted: (mounted: boolean) => void;
}

declare global {
  interface Window {
    __chatHarness?: HarnessControls;
  }
}

function getInitialParams(): {
  sseStatus: SseStatus | undefined;
  sseConnected: boolean | undefined;
} {
  const params = new URLSearchParams(window.location.search);
  const rawStatus = params.get('sseStatus');
  const sseStatus: SseStatus | undefined =
    rawStatus === 'connected' || rawStatus === 'disconnected' || rawStatus === 'connecting'
      ? rawStatus
      : undefined;
  const rawConnected = params.get('sseConnected');
  const sseConnected: boolean | undefined =
    rawConnected === 'true' ? true : rawConnected === 'false' ? false : undefined;
  return { sseStatus, sseConnected };
}

function ChatTestHarness() {
  const initial = getInitialParams();
  const [sseStatus, setSseStatus] = useState<SseStatus | undefined>(initial.sseStatus);
  const [sseConnected, setSseConnected] = useState<boolean | undefined>(initial.sseConnected);
  const [lastReceivedChatMessage, setLastReceivedChatMessage] = useState<ChatMessage | null>(null);
  const [mounted, setMounted] = useState(true);
  const [unreadTotal, setUnreadTotal] = useState(0);

  useEffect(() => {
    window.__chatHarness = {
      setSseStatus,
      setSseConnected,
      pushChatMessage: (msg: ChatMessage) => setLastReceivedChatMessage({ ...msg }),
      setMounted,
    };
    return () => {
      delete window.__chatHarness;
    };
  }, []);

  return (
    <div>
      <div
        data-testid="harness-meta"
        data-sse-status={sseStatus ?? 'unset'}
        data-sse-connected={sseConnected === undefined ? 'unset' : String(sseConnected)}
        data-unread-total={String(unreadTotal)}
        data-mounted={String(mounted)}
      />
      {mounted && (
        <ChatView
          stationCallsign="STATA"
          stationNodeId="dtn://stata/"
          peerSuggestions={['F4JXQ', 'ON7KNT']}
          lastReceivedChatMessage={lastReceivedChatMessage}
          onUnreadTotalChange={setUnreadTotal}
          sseStatus={sseStatus}
          sseConnected={sseConnected}
        />
      )}
    </div>
  );
}

const root = document.getElementById('app');
if (root) {
  render(<ChatTestHarness />, root);
}
