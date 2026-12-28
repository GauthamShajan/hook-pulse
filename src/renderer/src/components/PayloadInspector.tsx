import { useEffect, useState, type JSX } from 'react';
import { IPC_INVOKE } from '../../../shared/ipc-channels';
import type { EventPayloadDetail } from '../../../shared/types';
import { ReplayForm } from './ReplayForm';

interface PayloadInspectorProps {
  eventId: number;
  lastTargetUrl: string | null;
  onReplayQueued: (targetUrl: string) => void;
  onClose: () => void;
}

function formatBody(rawBody: string | null): string {
  if (!rawBody) return '(empty body)';
  try {
    return JSON.stringify(JSON.parse(rawBody), null, 2);
  } catch {
    return rawBody;
  }
}

/** Render with `key={eventId}` so that each event starts from a clean state. */
export function PayloadInspector({
  eventId,
  lastTargetUrl,
  onReplayQueued,
  onClose,
}: PayloadInspectorProps): JSX.Element {
  const [detail, setDetail] = useState<EventPayloadDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    window.hookpulse
      .invoke(IPC_INVOKE.EVENT_GET_DETAIL, { id: eventId })
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [eventId]);

  return (
    <aside
      style={{
        width: 420,
        borderLeft: '1px solid #333',
        padding: 16,
        overflowY: 'auto',
        background: '#111',
        color: '#eee',
        fontFamily: 'monospace',
        fontSize: 12,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
        <strong>Event #{eventId}</strong>
        <button onClick={onClose} style={{ cursor: 'pointer' }}>
          Close
        </button>
      </div>

      {loading && <p>Loading payload...</p>}
      {error && <p style={{ color: 'crimson' }}>{error}</p>}

      {detail && !loading && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <strong>{detail.method}</strong> {detail.path}
            <div style={{ color: '#aaa', marginTop: 4 }}>
              Status: {detail.statusCode ?? '-'} • {detail.latencyMs}ms • {detail.bodySizeBytes}B
              {detail.isTruncated && (
                <span style={{ color: '#f59e0b', marginLeft: 8 }}>(Truncated at 512 KB)</span>
              )}
            </div>
          </div>

          <section>
            <h4 style={{ margin: '0 0 6px', color: '#9ca3af' }}>Headers</h4>
            <pre style={{ margin: 0, background: '#1e1e1e', padding: 8, overflowX: 'auto' }}>
              {JSON.stringify(detail.headers, null, 2)}
            </pre>
          </section>

          {Object.keys(detail.queryParams).length > 0 && (
            <section>
              <h4 style={{ margin: '0 0 6px', color: '#9ca3af' }}>Query Params</h4>
              <pre style={{ margin: 0, background: '#1e1e1e', padding: 8, overflowX: 'auto' }}>
                {JSON.stringify(detail.queryParams, null, 2)}
              </pre>
            </section>
          )}

          <section>
            <h4 style={{ margin: '0 0 6px', color: '#9ca3af' }}>Request Body</h4>
            <pre style={{ margin: 0, background: '#1e1e1e', padding: 8, overflowX: 'auto' }}>
              {formatBody(detail.rawBody)}
            </pre>
          </section>

          <section>
            <h4 style={{ margin: '0 0 6px', color: '#9ca3af' }}>Replay</h4>
            <ReplayForm event={detail} lastTargetUrl={lastTargetUrl} onQueued={onReplayQueued} />
          </section>
        </div>
      )}
    </aside>
  );
}