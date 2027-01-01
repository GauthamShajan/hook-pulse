import { useEffect, useRef, useState, type JSX } from 'react';
import type { ReplayJobSummary, ReplayListResponse, ReplayStatus } from '../../../shared/types';

interface ReplayPanelProps {
  replays: ReplayListResponse;
  error: string | null;
  isPaused: boolean;
  onTogglePause: () => void;
  onOpenRequest: (eventId: number) => void;
  onDelete: (id: number) => void;
  onDeleteAll: () => void;
  onClose: () => void;
}

/** Each status has its own shape as well as its own color. Paths are drawn in a 16 x 16 box. */
const STATUS_VIEW: Record<ReplayStatus, { label: string; tone: string; icon: string }> = {
  PENDING: { label: 'Queued', tone: 'muted', icon: 'M3 5h10M3 8h10M3 11h6' },
  IN_FLIGHT: { label: 'Sending', tone: 'accent', icon: 'M3 8h10M9 4l4 4-4 4' },
  BACKOFF: { label: 'Waiting to retry', tone: 'wait', icon: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2M8 5v3l2 2' },
  DELIVERED: { label: 'Delivered', tone: 'ok', icon: 'M3 8.5l3.5 3.5L13 5' },
  DEAD_LETTER: { label: 'Failed', tone: 'fail', icon: 'M4 4l8 8M12 4l-8 8' },
};

const STATUS_ORDER = Object.keys(STATUS_VIEW) as ReplayStatus[];

function Status({ status, count }: { status: ReplayStatus; count?: number }): JSX.Element {
  const { label, tone, icon } = STATUS_VIEW[status];
  return (
    <span className={`status ${tone}`}>
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <path d={icon} />
      </svg>
      {count === undefined ? label : `${count} ${label.toLowerCase()}`}
    </span>
  );
}

function explainError(error: string | null): string {
  if (!error) return 'Failed';
  if (error.includes('ECONNREFUSED')) return 'Nothing is listening at this address (ECONNREFUSED)';
  if (error.includes('ENOTFOUND')) return 'This host name was not found (ENOTFOUND)';
  return error;
}

function describeResult(job: ReplayJobSummary, now: number, isPaused: boolean): string {
  if (job.status === 'BACKOFF' && job.nextRetryAt !== null) {
    const seconds = Math.max(0, Math.ceil((job.nextRetryAt - now) / 1_000));
    const next = seconds === 0 ? 'Trying again now' : `Next try in ${seconds} s`;
    return `${explainError(job.lastError)}. ${isPaused ? 'Sending is paused' : next}`;
  }
  if (job.status === 'DELIVERED') return `Answered ${job.lastStatusCode} in ${job.lastLatencyMs} ms`;
  if (job.status === 'DEAD_LETTER') return explainError(job.lastError);
  return '';
}

export function ReplayPanel({
  replays,
  error,
  isPaused,
  onTogglePause,
  onOpenRequest,
  onDelete,
  onDeleteAll,
  onClose,
}: ReplayPanelProps): JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  const listRef = useRef<HTMLDivElement>(null);
  const hasCountdown = replays.counts.BACKOFF > 0;

  useEffect(() => {
    if (!hasCountdown) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [hasCountdown]);

  return (
    <section aria-label="Replays" className="replays">
      <div className="replays-head">
        <h2>Replays</h2>
        {STATUS_ORDER.filter((status) => replays.counts[status] > 0).map((status) => (
          <Status key={status} status={status} count={replays.counts[status]} />
        ))}
        <span className="spacer" />
        {isPaused && <span className="wait">Sending is paused. New replays wait here.</span>}
        <button className={isPaused ? 'button primary' : 'button'} onClick={onTogglePause}>
          {isPaused ? 'Resume sending' : 'Pause sending'}
        </button>
        <button className="button" disabled={replays.jobs.length === 0} onClick={onDeleteAll}>
          Delete all replays
        </button>
        <button className="button" onClick={onClose}>
          Hide
        </button>
      </div>

      {error && (
        <p className="message fail" role="alert">
          {error}
        </p>
      )}

      <div ref={listRef} className="replays-list" tabIndex={-1}>
        {replays.jobs.length === 0 ? (
          <p className="muted">No replays yet. Select a request, then choose Replay.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Replay</th>
                <th scope="col">Status</th>
                <th scope="col">Target</th>
                <th scope="col">Tries</th>
                <th scope="col">Result</th>
                <th scope="col">
                  <span className="hidden">Original request</span>
                </th>
                <th scope="col">
                  <span className="hidden">Delete</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {replays.jobs.map((job) => (
                <tr key={job.id} data-testid={`replay-${job.id}`}>
                  <td className="muted">{job.id}</td>
                  <td>
                    <Status status={job.status} />
                  </td>
                  <td className="target">
                    <span className="method">{job.method}</span> {job.targetUrl}
                  </td>
                  <td>
                    {job.attemptCount} of {job.maxAttempts}
                  </td>
                  <td>
                    {describeResult(job, now, isPaused)}
                    {job.lastResponsePreview && (
                      <code className="preview" title={job.lastResponsePreview}>
                        {job.lastResponsePreview}
                      </code>
                    )}
                  </td>
                  <td>
                    {job.sourceEventId !== null && (
                      <button
                        className="link"
                        onClick={() => onOpenRequest(job.sourceEventId as number)}
                      >
                        Open request {job.sourceEventId}
                      </button>
                    )}
                  </td>
                  <td>
                    <button
                      className="link"
                      aria-label={`Delete replay ${job.id}`}
                      onClick={() => {
                        onDelete(job.id);
                        // This button is about to disappear, so keep the keyboard in the list
                        listRef.current?.focus();
                      }}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
