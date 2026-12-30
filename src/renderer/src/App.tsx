import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { IPC_INVOKE, IPC_PUSH } from '../../shared/ipc-channels';
import type { EventSummary, StreamStats, WorkerStatus } from '../../shared/types';
import { CopyButton } from './components/CopyButton';
import { EmptyLog } from './components/EmptyLog';
import { PayloadInspector } from './components/PayloadInspector';
import { ReplayPanel } from './components/ReplayPanel';
import { RequestLog } from './components/RequestLog';
import { TrafficPulse } from './components/TrafficPulse';
import { plural, toMessage } from './format';
import { useEventStream } from './hooks/useEventStream';
import { NO_FILTER, useRequestLog } from './hooks/useRequestLog';
import { useReplayJobs } from './hooks/useReplayJobs';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const LAST_TARGET_KEY = 'last-replay-target';

function describeFailure(status: WorkerStatus): string {
  if (status.lastError?.includes('EADDRINUSE')) {
    const port = /:(\d+)\b/.exec(status.lastError)?.[1] ?? status.proxyPort;
    return `HookPulse can't receive requests because port ${port} is already in use. Close the other program, or the other copy of HookPulse, then start HookPulse again.`;
  }
  return `HookPulse can't receive requests. Start it again. Details: ${status.lastError ?? 'unknown error'}`;
}

export default function App(): JSX.Element {
  const [workerStatus, setWorkerStatus] = useState<WorkerStatus | null>(null);
  const [stats, setStats] = useState<StreamStats>({
    eventsPerMin: 0,
    avgLatencyMs: 0,
    storedCount: 0,
  });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isReplayPanelOpen, setIsReplayPanelOpen] = useState(false);
  const [lastTargetUrl, setLastTargetUrl] = useState(() => localStorage.getItem(LAST_TARGET_KEY));
  const { replays, error: replayError, refresh: refreshReplays } = useReplayJobs();
  const log = useRequestLog(setError);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const trafficRef = useRef(new Map<number, number>());

  const applyStatus = useCallback((status: WorkerStatus) => {
    setWorkerStatus(status);
    setStats((previous) => ({ ...previous, storedCount: status.storedEventCount }));
  }, []);

  useEffect(() => {
    window.hookpulse
      .invoke(IPC_INVOKE.WORKER_GET_STATUS)
      .then(applyStatus)
      .catch((err: unknown) => setError(toMessage(err)));
    return window.hookpulse.onPush(IPC_PUSH.WORKER_STATUS_CHANGED, applyStatus);
  }, [applyStatus]);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        searchRef.current?.select();
      }
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);

  const connectionState = useEventStream({
    wsPort: workerStatus?.wsPort ?? null,
    onWelcome: (status) => {
      applyStatus(status);
      refreshReplays();
    },
    onReplayUpdated: refreshReplays,
    onBatch: (batch: EventSummary[], nextStats) => {
      setStats(nextStats);
      for (const { receivedAt } of batch) {
        const second = Math.floor(receivedAt / 1_000);
        trafficRef.current.set(second, (trafficRef.current.get(second) ?? 0) + 1);
      }
      log.addLive(batch);
    },
    onStatsTick: setStats,
    onRetentionPruned: (_deletedCount, storedCount) => {
      setStats((previous) => ({ ...previous, storedCount }));
    },
  });

  const resumeLog = (): void => {
    // Jump rather than glide: scroll events on the way up would pause the log again
    scrollerRef.current?.scrollTo({ top: 0 });
    log.resume();
  };

  const closeInspector = (): void => {
    setSelectedId(null);
    listRef.current?.focus();
  };

  const toggleSending = (): void => {
    window.hookpulse
      .invoke(IPC_INVOKE.WORKER_TOGGLE_PAUSE, { paused: !workerStatus?.isForwardingPaused })
      .then(applyStatus)
      .catch((err: unknown) => setError(toMessage(err)));
  };

  const handleReplayQueued = (targetUrl: string): void => {
    localStorage.setItem(LAST_TARGET_KEY, targetUrl);
    setLastTargetUrl(targetUrl);
    setIsReplayPanelOpen(true);
  };

  const hasFailed = workerStatus?.status === 'ERROR';
  const isRunning = workerStatus?.status === 'RUNNING';
  const address = `http://127.0.0.1:${workerStatus?.proxyPort ?? 4040}`;
  const waitingReplays =
    replays.counts.PENDING + replays.counts.IN_FLIGHT + replays.counts.BACKOFF;
  const isFiltered = log.query.search.trim() !== '' || log.query.method !== 'ALL';

  return (
    <div className="app">
      <header className="top">
        <h1>HookPulse</h1>
        {isRunning && connectionState === 'OPEN' ? (
          <div className="address">
            <span>Listening on</span>
            <code>{address}</code>
            <CopyButton text={address} label="Copy address" />
          </div>
        ) : (
          <p className="address" role="status">
            {hasFailed && 'Not receiving requests'}
            {isRunning && 'Still saving requests. Reconnecting the live log…'}
            {!hasFailed && !isRunning && 'Starting…'}
          </p>
        )}
        <TrafficPulse countsRef={trafficRef} lastMinute={stats.eventsPerMin} />
        <button
          className="button"
          aria-expanded={isReplayPanelOpen}
          onClick={() => setIsReplayPanelOpen((open) => !open)}
        >
          Replays
          {waitingReplays > 0 && <span className="count">{waitingReplays} waiting</span>}
        </button>
      </header>

      {hasFailed && (
        <p className="banner" role="alert">
          {describeFailure(workerStatus)}
        </p>
      )}
      {error && (
        <div className="banner" role="alert">
          <p>{error}</p>
          <button className="button" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="workspace">
        <main>
          <div className="toolbar">
            <input
              ref={searchRef}
              type="search"
              className="field"
              aria-label="Search requests"
              placeholder="Search path or ID"
              spellCheck={false}
              value={log.query.search}
              onChange={(event) => log.setQuery({ ...log.query, search: event.target.value })}
            />
            <select
              className="field"
              aria-label="Method"
              value={log.query.method}
              onChange={(event) => log.setQuery({ ...log.query, method: event.target.value })}
            >
              <option value="ALL">All methods</option>
              {METHODS.map((method) => (
                <option key={method}>{method}</option>
              ))}
            </select>
            <span className="stored">{stats.storedCount.toLocaleString()} stored</span>
            <button
              className={log.isPaused ? 'button primary' : 'button'}
              onClick={log.isPaused ? resumeLog : log.pause}
            >
              {!log.isPaused && 'Pause log'}
              {log.isPaused && log.waitingCount === 0 && 'Resume log'}
              {log.isPaused &&
                log.waitingCount > 0 &&
                `Show ${plural(log.waitingCount, 'new request')}`}
            </button>
          </div>

          {log.requests.length > 0 ? (
            <RequestLog
              log={log}
              selectedId={selectedId}
              onSelect={setSelectedId}
              scrollerRef={scrollerRef}
              listRef={listRef}
            />
          ) : (
            <EmptyLog
              address={address}
              isLoading={log.isLoading}
              isFiltered={isFiltered}
              canReceive={isRunning}
              onClearFilter={() => {
                log.setQuery(NO_FILTER);
                searchRef.current?.focus();
              }}
              onError={setError}
            />
          )}
        </main>

        {selectedId !== null && (
          <PayloadInspector
            key={selectedId}
            eventId={selectedId}
            lastTargetUrl={lastTargetUrl}
            onReplayQueued={handleReplayQueued}
            onClose={closeInspector}
          />
        )}
      </div>

      {isReplayPanelOpen && (
        <ReplayPanel
          replays={replays}
          error={replayError}
          isPaused={workerStatus?.isForwardingPaused ?? false}
          onTogglePause={toggleSending}
          onOpenRequest={setSelectedId}
          onClose={() => setIsReplayPanelOpen(false)}
        />
      )}
    </div>
  );
}
