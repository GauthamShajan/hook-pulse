import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { IPC_INVOKE, IPC_PUSH } from '../../shared/ipc-channels';
import type { EventSummary, StreamStats, WorkerStatus } from '../../shared/types';
import { PayloadInspector } from './components/PayloadInspector';
import { ReplayPanel } from './components/ReplayPanel';
import { useEventStream } from './hooks/useEventStream';
import { useReplayJobs } from './hooks/useReplayJobs';

const ROW_HEIGHT = 34;
const MAX_VISIBLE_EVENTS = 5_000;

export default function App(): JSX.Element {
  const [workerStatus, setWorkerStatus] = useState<WorkerStatus | null>(null);
  const [events, setEvents] = useState<EventSummary[]>([]);
  const [stats, setStats] = useState<StreamStats>({
    eventsPerMin: 0,
    avgLatencyMs: 0,
    storedCount: 0,
  });
  const [selectedEventId, setSelectedEventId] = useState<number | null>(null);
  const [isAutoPaused, setIsAutoPaused] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [isReplayPanelOpen, setIsReplayPanelOpen] = useState(false);
  const [lastTargetUrl, setLastTargetUrl] = useState<string | null>(null);
  const { replays, error: replayError, refresh: refreshReplays } = useReplayJobs();

  const scrollParentRef = useRef<HTMLDivElement>(null);
  const pendingBufferRef = useRef<EventSummary[]>([]);
  const isPausedRef = useRef(false);

  const updateAutoPaused = useCallback((paused: boolean) => {
    isPausedRef.current = paused;
    setIsAutoPaused(paused);
  }, []);

  useEffect(() => {
    window.hookpulse
      .invoke(IPC_INVOKE.WORKER_GET_STATUS)
      .then((status) => {
        setWorkerStatus(status);
        setStats((prev) => ({ ...prev, storedCount: status.storedEventCount }));
      })
      .catch((err: unknown) => setError(String(err)));

    window.hookpulse
      .invoke(IPC_INVOKE.EVENTS_GET_PAGE, { limit: 200 })
      .then((page) => {
        setEvents(page.items);
        setStats((prev) => ({ ...prev, storedCount: page.totalStoredCount }));
      })
      .catch((err: unknown) => setError(String(err)));

    return window.hookpulse.onPush(IPC_PUSH.WORKER_STATUS_CHANGED, (status) => {
      setWorkerStatus(status);
    });
  }, []);

  const handleBatch = useCallback((incoming: EventSummary[], nextStats: StreamStats) => {
    setStats(nextStats);
    const reversed = [...incoming].reverse();

    if (isPausedRef.current) {
      pendingBufferRef.current = [...reversed, ...pendingBufferRef.current].slice(0, MAX_VISIBLE_EVENTS);
      setPendingCount(pendingBufferRef.current.length);
      return;
    }

    setEvents((prev) => [...reversed, ...prev].slice(0, MAX_VISIBLE_EVENTS));
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollParentRef.current;
    if (!el) return;
    if (el.scrollTop > 20 && !isPausedRef.current) {
      updateAutoPaused(true);
    } else if (el.scrollTop <= 5 && isPausedRef.current && pendingBufferRef.current.length === 0) {
      updateAutoPaused(false);
    }
  }, [updateAutoPaused]);

  const resumeLiveStream = useCallback(() => {
    const buffered = pendingBufferRef.current;
    pendingBufferRef.current = [];
    setPendingCount(0);
    updateAutoPaused(false);

    if (buffered.length > 0) {
      setEvents((prev) => [...buffered, ...prev].slice(0, MAX_VISIBLE_EVENTS));
    }
    scrollParentRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [updateAutoPaused]);

  const toggleSending = useCallback(() => {
    window.hookpulse
      .invoke(IPC_INVOKE.WORKER_TOGGLE_PAUSE, { paused: !workerStatus?.isForwardingPaused })
      .then(setWorkerStatus)
      .catch((err: unknown) => setError(String(err)));
  }, [workerStatus?.isForwardingPaused]);

  const handleReplayQueued = useCallback((targetUrl: string) => {
    setLastTargetUrl(targetUrl);
    setIsReplayPanelOpen(true);
  }, []);

  const connectionState = useEventStream({
    wsPort: workerStatus?.wsPort ?? null,
    onWelcome: (status) => {
      setWorkerStatus(status);
      setStats((prev) => ({ ...prev, storedCount: status.storedEventCount }));
      refreshReplays();
    },
    onReplayUpdated: refreshReplays,
    onBatch: handleBatch,
    onStatsTick: setStats,
    onRetentionPruned: (_deletedCount, totalStoredCount) => {
      setStats((prev) => ({ ...prev, storedCount: totalStoredCount }));
    },
  });

  const rowVirtualizer = useVirtualizer({
    count: events.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  if (error) {
    return <pre style={{ color: 'crimson', padding: 16 }}>Error: {error}</pre>;
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100vw',
        height: '100vh',
        background: '#0b0b0b',
        color: '#eee',
        position: 'relative',
      }}
    >
{isAutoPaused && (
            <button
              onClick={resumeLiveStream}
              style={{
                position: 'absolute',
                top: 32,
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: 10,
                background: '#2563eb',
                color: '#fff',
                border: 'none',
                borderRadius: 999,
                padding: '6px 14px',
                fontSize: 12,
                fontFamily: 'monospace',
                whiteSpace: 'nowrap',
                boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
                cursor: 'pointer',
              }}
            >
              {pendingCount > 0 ? `${pendingCount} new — Resume` : 'Paused — Resume'}
            </button>
          )}
      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <header
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 20,
              padding: '10px 16px',
              borderBottom: '1px solid #333',
              fontFamily: 'monospace',
              fontSize: 13,
              alignItems: 'center',
            }}
          >
            <strong>HookPulse</strong>
            <span>Worker: {workerStatus?.status ?? 'STARTING'}</span>
            <span>WS: {connectionState}</span>
            <span>Rate: {stats.eventsPerMin} req/min</span>
            <span>Avg: {stats.avgLatencyMs}ms</span>
            <span>Stored: {stats.storedCount.toLocaleString()}</span>
            <button
              onClick={() => setIsReplayPanelOpen((open) => !open)}
              style={{ marginLeft: 'auto', cursor: 'pointer', whiteSpace: 'nowrap' }}
            >
              Replays ({replays.counts.PENDING + replays.counts.IN_FLIGHT + replays.counts.BACKOFF}{' '}
              waiting)
            </button>
          </header>

          <div
            ref={scrollParentRef}
            onScroll={handleScroll}
            style={{ flex: 1, overflowY: 'auto', fontFamily: 'monospace' }}
          >
            {events.length === 0 ? (
              <p style={{ padding: 16, margin: 0, color: '#9ca3af' }}>
                Waiting for webhooks on http://127.0.0.1:{workerStatus?.proxyPort ?? 4040}...
              </p>
            ) : (
              <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
                {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                  const ev = events[virtualRow.index];
                  const isSelected = ev.id === selectedEventId;

                  return (
                    <div
                      key={ev.id}
                      onClick={() => setSelectedEventId(ev.id)}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        height: `${virtualRow.size}px`,
                        transform: `translateY(${virtualRow.start}px)`,
                        display: 'grid',
                        gridTemplateColumns: '76px 70px 56px 1fr 72px 84px',
                        gap: 8,
                        alignItems: 'center',
                        padding: '0 12px',
                        borderBottom: '1px solid #1f1f1f',
                        fontSize: 12.5,
                        cursor: 'pointer',
                        background: isSelected ? '#1e293b' : 'transparent',
                      }}
                    >
                      <span style={{ color: '#9ca3af' }}>#{ev.id}</span>
                      <strong>{ev.method}</strong>
                      <span style={{ color: ev.statusCode && ev.statusCode >= 400 ? '#f87171' : '#4ade80' }}>
                        {ev.statusCode ?? '-'}
                      </span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {ev.path}
                      </span>
                      <span>{ev.latencyMs}ms</span>
                      <span style={{ color: '#9ca3af' }}>{ev.bodySizeBytes}B</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {selectedEventId !== null && (
          <PayloadInspector
            key={selectedEventId}
            eventId={selectedEventId}
            lastTargetUrl={lastTargetUrl}
            onReplayQueued={handleReplayQueued}
            onClose={() => setSelectedEventId(null)}
          />
        )}
      </div>

      {isReplayPanelOpen && (
        <ReplayPanel
          replays={replays}
          error={replayError}
          isPaused={workerStatus?.isForwardingPaused ?? false}
          onTogglePause={toggleSending}
          onClose={() => setIsReplayPanelOpen(false)}
        />
      )}
    </div>
  );
}