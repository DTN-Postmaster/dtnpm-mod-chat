import { test, expect, type Route } from '@playwright/test';

const mockConversations = [
  {
    peer: 'dtn://f4jxq/chat',
    callsign: 'F4JXQ',
    last_message: '73 de F4JXQ! All copy 59.',
    last_direction: 'inbound',
    last_status: 'received',
    last_timestamp: 1730764800000,
    last_created_at: '2026-11-04T12:00:00Z',
    unread_count: 1,
    total_messages: 2,
  },
  {
    peer: 'dtn://on7knt/chat',
    callsign: 'ON7KNT',
    last_message: 'QSL via satellite pass',
    last_direction: 'outbound',
    last_status: 'sent',
    last_timestamp: 1730760000000,
    last_created_at: '2026-11-04T10:00:00Z',
    unread_count: 0,
    total_messages: 1,
  },
];

function fulfillJson(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

const baseMessages = [
  {
    id: 'msg-001',
    conversation_peer: 'dtn://f4jxq/chat',
    sender_eid: 'dtn://stata/chat',
    recipient_eid: 'dtn://f4jxq/chat',
    content: 'Hello F4JXQ de STATA',
    direction: 'outbound',
    status: 'sent',
    is_read: true,
    timestamp: 1730764500000,
    created_at: '2026-11-04T11:55:00Z',
  },
  {
    id: 'msg-002',
    conversation_peer: 'dtn://f4jxq/chat',
    sender_eid: 'dtn://f4jxq/chat',
    recipient_eid: 'dtn://stata/chat',
    content: '73 de F4JXQ! All copy 59.',
    direction: 'inbound',
    status: 'received',
    is_read: false,
    timestamp: 1730764800000,
    created_at: '2026-11-04T12:00:00Z',
  },
];

test.describe('ChatView SSE-gated polling (ADR 0012 / P1-21)', () => {
  test('emits zero periodic /api/chat/v1/* polls over >5s real time when SSE is connected', async ({ page }) => {
    const apiHits: string[] = [];

    await page.route('**/api/chat/v1/**', async (route) => {
      const url = new URL(route.request().url());
      apiHits.push(`${route.request().method()} ${url.pathname}`);
      if (url.pathname === '/api/chat/v1/conversations') {
        await fulfillJson(route, mockConversations);
      } else if (url.pathname === '/api/chat/v1/messages') {
        await fulfillJson(route, baseMessages);
      } else if (url.pathname === '/api/chat/v1/read') {
        await fulfillJson(route, { status: 'ok', marked: 1 });
      } else {
        await fulfillJson(route, {}, 404);
      }
    });

    await page.goto('/?sseStatus=connected');
    await expect(page.locator('section').locator('text=Hello F4JXQ de STATA')).toBeVisible();
    await expect(page.locator('section').locator('text=73 de F4JXQ! All copy 59.')).toBeVisible();

    // Wait briefly for initial mark-as-read to settle, then clear request log
    await page.waitForTimeout(200);
    apiHits.length = 0;

    // Wait >5 seconds in real wall-clock time; zero periodic polls may fire
    await page.waitForTimeout(5500);
    expect(apiHits).toEqual([]);

    // Live SSE message still updates the thread immediately without polling
    await page.evaluate(() => {
      window.__chatHarness?.pushChatMessage({
        id: 'msg-sse-live',
        conversation_peer: 'dtn://f4jxq/chat',
        sender_eid: 'dtn://f4jxq/chat',
        recipient_eid: 'dtn://stata/chat',
        content: 'Real-time SSE message arrived',
        direction: 'inbound',
        status: 'received',
        is_read: false,
        timestamp: Date.now(),
        created_at: new Date().toISOString(),
      });
    });
    await expect(page.locator('text=Real-time SSE message arrived')).toBeVisible();
  });

  test('resumes fallback polling when SSE disconnects, survives connecting flaps, and stops once reconnected', async ({
    page,
  }) => {
    await page.clock.install();

    let serverMessages = [...baseMessages];
    const polledPeers: string[] = [];
    let conversationGets = 0;
    let messageGets = 0;

    await page.route('**/api/chat/v1/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/chat/v1/conversations' && route.request().method() === 'GET') {
        conversationGets += 1;
        await fulfillJson(route, mockConversations);
      } else if (url.pathname === '/api/chat/v1/messages' && route.request().method() === 'GET') {
        messageGets += 1;
        polledPeers.push(url.searchParams.get('peer') ?? '');
        await fulfillJson(route, serverMessages);
      } else if (url.pathname === '/api/chat/v1/read') {
        await fulfillJson(route, { status: 'ok', marked: 1 });
      } else {
        await fulfillJson(route, {}, 404);
      }
    });

    await page.goto('/?sseStatus=connected');
    await expect(page.locator('text=Hello F4JXQ de STATA')).toBeVisible();

    // Reset counts after initial mount fetches
    conversationGets = 0;
    messageGets = 0;

    // 1. Connected for >6s: zero periodic polling
    await page.clock.runFor(6500);
    expect(conversationGets).toBe(0);
    expect(messageGets).toBe(0);

    // 2. SSE disconnects: fallback polling resumes and fetches new server message
    serverMessages = [
      ...serverMessages,
      {
        id: 'msg-fallback-003',
        conversation_peer: 'dtn://f4jxq/chat',
        sender_eid: 'dtn://f4jxq/chat',
        recipient_eid: 'dtn://stata/chat',
        content: 'Recovered via fallback poll',
        direction: 'inbound',
        status: 'received',
        is_read: false,
        timestamp: 1730765000000,
        created_at: '2026-11-04T12:03:20Z',
      },
    ];
    await page.evaluate(() => window.__chatHarness?.setSseStatus('disconnected'));
    await expect(page.getByTestId('harness-meta')).toHaveAttribute('data-sse-status', 'disconnected');

    await page.clock.runFor(4100);
    await expect(page.locator('text=Recovered via fallback poll')).toBeVisible();
    expect(conversationGets).toBe(1);
    expect(messageGets).toBe(1);

    // 3. Simulate App.tsx 3s reconnect flap (disconnected -> connecting -> disconnected):
    //    fallback 4s interval must NOT reset or starve.
    await page.clock.runFor(2900);
    await page.evaluate(() => window.__chatHarness?.setSseStatus('connecting'));
    await expect(page.getByTestId('harness-meta')).toHaveAttribute('data-sse-status', 'connecting');
    await page.evaluate(() => window.__chatHarness?.setSseStatus('disconnected'));
    await expect(page.getByTestId('harness-meta')).toHaveAttribute('data-sse-status', 'disconnected');

    await page.clock.runFor(1300);
    await expect.poll(() => conversationGets).toBe(2);
    await expect.poll(() => messageGets).toBe(2);

    // 3b. Switch active peer while disconnected: next fallback poll must target the new peer
    //     (verifying no stale closure and no duplicate intervals).
    polledPeers.length = 0;
    await page.locator('aside button', { hasText: 'dtn://on7knt/chat' }).click();
    await expect.poll(() => polledPeers).toEqual(['dtn://on7knt/chat']);
    polledPeers.length = 0;

    await page.clock.runFor(4100);
    await expect.poll(() => polledPeers).toEqual(['dtn://on7knt/chat']);
    await expect.poll(() => conversationGets).toBe(3);
    await expect.poll(() => messageGets).toBe(4);

    // 4. SSE reconnects: one-shot catch-up sync recovers missed message, then polling stops
    serverMessages = [
      ...serverMessages,
      {
        id: 'msg-catchup-004',
        conversation_peer: 'dtn://on7knt/chat',
        sender_eid: 'dtn://on7knt/chat',
        recipient_eid: 'dtn://stata/chat',
        content: 'Recovered on SSE reconnect',
        direction: 'inbound',
        status: 'received',
        is_read: false,
        timestamp: 1730765100000,
        created_at: '2026-11-04T12:05:00Z',
      },
    ];
    await page.evaluate(() => window.__chatHarness?.setSseStatus('connected'));
    await expect(page.getByTestId('harness-meta')).toHaveAttribute('data-sse-status', 'connected');
    await expect(page.locator('text=Recovered on SSE reconnect')).toBeVisible();

    // Reset counts after catch-up completes and verify zero polling for >9s (>2 intervals)
    await expect.poll(() => conversationGets).toBe(4);
    await expect.poll(() => messageGets).toBe(5);
    await page.clock.runFor(9000);
    expect(conversationGets).toBe(4);
    expect(messageGets).toBe(5);
  });

  test('supports default prop, boolean sseConnected prop, and local zero-network expiry timer', async ({
    page,
  }) => {
    const startMs = Date.UTC(2026, 11, 19, 12, 0, 0);
    await page.clock.install({ time: startMs });

    const expiringMessages = [
      {
        id: 'msg-expiring-001',
        conversation_peer: 'dtn://f4jxq/chat',
        sender_eid: 'dtn://stata/chat',
        recipient_eid: 'dtn://f4jxq/chat',
        content: 'Short-lived message',
        direction: 'outbound',
        status: 'sent',
        is_read: true,
        timestamp: startMs - 1000,
        expiry_timestamp: startMs + 2000,
        created_at: new Date(startMs - 1000).toISOString(),
      },
    ];

    let apiGets = 0;

    await page.route('**/api/chat/v1/**', async (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() === 'GET') {
        apiGets += 1;
      }
      if (url.pathname === '/api/chat/v1/conversations') {
        await fulfillJson(route, mockConversations);
      } else if (url.pathname === '/api/chat/v1/messages') {
        await fulfillJson(route, expiringMessages);
      } else if (url.pathname === '/api/chat/v1/read') {
        await fulfillJson(route, { status: 'ok', marked: 0 });
      } else {
        await fulfillJson(route, {}, 404);
      }
    });

    // Mount with neither sseStatus nor sseConnected -> defaults to connected (zero polling)
    await page.goto('/');
    const bubble = page.locator('[data-expired]').filter({ hasText: 'Short-lived message' });
    await expect(bubble).toBeVisible();
    await expect(bubble).toHaveAttribute('data-expired', 'false');

    apiGets = 0;

    // Advance 6.5s: message expires locally via setTimeout with ZERO network requests
    await page.clock.runFor(6500);
    await expect(bubble).toHaveAttribute('data-expired', 'true');
    expect(apiGets).toBe(0);

    // Explicit boolean sseConnected={false} enables fallback polling
    await page.evaluate(() => window.__chatHarness?.setSseConnected(false));
    await expect(page.getByTestId('harness-meta')).toHaveAttribute('data-sse-connected', 'false');
    await page.clock.runFor(4100);
    await expect.poll(() => apiGets).toBe(2); // 1 conversations + 1 messages

    // Switching sseConnected={true} runs one catch-up sync then stops periodic polling
    await page.evaluate(() => window.__chatHarness?.setSseConnected(true));
    await expect(page.getByTestId('harness-meta')).toHaveAttribute('data-sse-connected', 'true');
    await expect.poll(() => apiGets).toBe(4);

    await page.clock.runFor(8500);
    expect(apiGets).toBe(4);
  });

  test('prevents overlapping fallback fetch storms on slow links and cleans up timers on unmount', async ({
    page,
  }) => {
    await page.clock.install();

    let messageGets = 0;
    let releaseSlowPoll: (() => void) | null = null;

    await page.route('**/api/chat/v1/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/chat/v1/conversations') {
        await fulfillJson(route, mockConversations);
      } else if (url.pathname === '/api/chat/v1/messages' && route.request().method() === 'GET') {
        messageGets += 1;
        if (messageGets === 2) {
          // Hold the first fallback poll in-flight across multiple 4s intervals
          await new Promise<void>((resolve) => {
            releaseSlowPoll = resolve;
          });
        }
        await fulfillJson(route, baseMessages);
      } else if (url.pathname === '/api/chat/v1/read') {
        await fulfillJson(route, { status: 'ok', marked: 0 });
      } else {
        await fulfillJson(route, {}, 404);
      }
    });

    await page.goto('/?sseConnected=false');
    await expect(page.locator('text=Hello F4JXQ de STATA')).toBeVisible();
    expect(messageGets).toBe(1);

    // First 4s tick starts poll #2 and holds it open
    await page.clock.runFor(4100);
    await expect.poll(() => releaseSlowPoll).not.toBeNull();
    expect(messageGets).toBe(2);

    // Next two 4s ticks must NOT start overlapping fetches while poll #2 is in-flight
    await page.clock.runFor(8200);
    expect(messageGets).toBe(2);

    // Release poll #2, wait for response to finish settling, and verify polling resumes cleanly
    const slowResp = page.waitForResponse(
      (res) => res.url().includes('/api/chat/v1/messages') && res.request().method() === 'GET'
    );
    releaseSlowPoll!();
    await slowResp;
    await page.clock.runFor(100);
    await page.clock.runFor(4100);
    await expect.poll(() => messageGets).toBe(3);

    // Unmount ChatView while disconnected: timer must be cleared and zero further polls may fire
    await page.evaluate(() => window.__chatHarness?.setMounted(false));
    await expect(page.getByTestId('harness-meta')).toHaveAttribute('data-mounted', 'false');

    const countBeforeUnmountWait = messageGets;
    await page.clock.runFor(12000);
    expect(messageGets).toBe(countBeforeUnmountWait);
  });
});
