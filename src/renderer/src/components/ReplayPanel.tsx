import { useEffect, useState, type JSX } from 'react';
import type { ReplayJobSummary, ReplayListResponse, ReplayStatus } from '../../../shared/types';

interface ReplayPanelProps {
  replays: ReplayListResponse;
  error: string | null;
  isPaused: boolean;
  onTogglePause: () => void;
  onClose: () => void;
}

const STATUS_VIEW: Record<ReplayStatus, { label: string; color: string }> = {
  PENDING: { label: 'Pending', color: '#9ca3af' },
  IN_FLIGHT: { label: 'Sending', color: '#60a5fa' },
  BACKOFF: { label: 'Waiting to retry', color: '#f59e0b' },
  DELIVERED: { label: 'Delivered', color: '#4ade80' },
  DEAD_LETTER: { label: 'Gave up', color: '#f87171' },
};

const STATUS_ORDER = Object.keys(STATUS_VIEW) as ReplayStatus[];

function describeResult(job: ReplayJobSummary, now: number, isPaused: boolean): string {
  if (job.status === 'BACKOFF' && job.nextRetryAt !== null) {
    const seconds = Math.max(0, Math.ceil((job.nextRetryAt - now) / 1_000));
    const when = isPaused ? 'paused' : seconds === 0 ? 'retrying now' : `next try in ${seconds}s`;
    return `${job.lastError ?? 'Failed'} (${when})`;
  }
  if (job.status === 'DELIVERED') return `${job.lastStatusCode} in ${job.lastLatencyMs}ms`;
  if (job.status === 'DEAD_LETTER') return job.lastError ?? 'Failed';
  return '';
}

export function ReplayPanel({
  replays,
  error,
  isPaused,
  onTogglePause,
  onClose,
}: ReplayPanelProps): JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  const hasCountdown = replays.counts.BACKOFF > 0;

  useEffect(() => {
    if (!hasCountdown) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [hasCountdown]);

  return (
    <section
      aria-label="Replays"
      style={{
        height: 240,
        display: 'flex',
        flexDirection: 'column',
        borderTop: '1px solid #333',
        background: '#111',
        fontFamily: 'monospace',
        fontSize: 12,
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 14,
          alignItems: 'center',
          padding: '8px 12px',
          borderBottom: '1px solid #222',
        }}
      >
        <strong>Replays</strong>
        {STATUS_ORDER.map((status) => (
          <span key={status} style={{ color: STATUS_VIEW[status].color }}>
            {STATUS_VIEW[status].label}: {replays.counts[status]}
          </span>
        ))}
        <span style={{ flex: 1 }} />
        <button onClick={onTogglePause} style={{ cursor: 'pointer' }}>
          {isPaused ? 'Resume sending' : 'Pause sending'}
        </button>
        <button onClick={onClose} style={{ cursor: 'pointer' }}>
          Hide
        </button>
      </div>

      {error && <p style={{ color: '#f87171', padding: '8px 12px' }}>{error}</p>}

      <div style={{ flex: 1, overflowY: 'auto' }}>
        {replays.jobs.length === 0 ? (
          <p style={{ padding: 12, color: '#9ca3af' }}>
            No replays yet. Select an event and choose Replay to send it to an endpoint.
          </p>
        ) : (
          replays.jobs.map((job) => (
            <div
              key={job.id}
              data-testid={`replay-${job.id}`}
              title={job.lastResponsePreview ?? undefined}
              style={{
                display: 'grid',
                gridTemplateColumns: '48px 130px 44px 56px minmax(0, 1fr) minmax(0, 1.2fr)',
                gap: 8,
                padding: '6px 12px',
                borderBottom: '1px solid #1f1f1f',
              }}
            >
              <span style={{ color: '#9ca3af' }}>#{job.id}</span>
              <span style={{ color: STATUS_VIEW[job.status].color }}>
                {STATUS_VIEW[job.status].label}
              </span>
              <span>
                {job.attemptCount}/{job.maxAttempts}
              </span>
              <strong>{job.method}</strong>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {job.targetUrl}
              </span>
              <span style={{ color: '#9ca3af', overflowWrap: 'anywhere' }}>
                {describeResult(job, now, isPaused)}
              </span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
