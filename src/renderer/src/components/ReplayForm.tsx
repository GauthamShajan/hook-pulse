import { useState, type CSSProperties, type JSX } from 'react';
import { IPC_INVOKE } from '../../../shared/ipc-channels';
import type { EventPayloadDetail } from '../../../shared/types';

interface ReplayFormProps {
  event: EventPayloadDetail;
  /** Endpoint used for the previous replay, so repeated replays need no retyping */
  lastTargetUrl: string | null;
  onQueued: (targetUrl: string) => void;
}

const fieldStyle: CSSProperties = {
  display: 'block',
  width: '100%',
  marginTop: 4,
  padding: 8,
  background: '#1e1e1e',
  color: '#eee',
  border: '1px solid #333',
  borderRadius: 4,
  fontFamily: 'monospace',
  fontSize: 12,
};

function parseHeaders(text: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Headers must be valid JSON');
  }
  const isStringMap =
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Object.values(parsed).every((value) => typeof value === 'string');
  if (!isStringMap) {
    throw new Error('Headers must be a JSON object with text values');
  }
  return parsed as Record<string, string>;
}

function toMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // Electron wraps errors from the main process in "Error invoking remote method '...': Error: "
  return message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
}

export function ReplayForm({ event, lastTargetUrl, onQueued }: ReplayFormProps): JSX.Element {
  const [targetUrl, setTargetUrl] = useState(lastTargetUrl ?? `http://localhost:3000${event.path}`);
  const [headersText, setHeadersText] = useState(() => JSON.stringify(event.headers, null, 2));
  const [body, setBody] = useState(event.rawBody ?? '');
  const [isSending, setIsSending] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  if (event.isTruncated) {
    return (
      <p style={{ color: '#f59e0b' }}>
        This body was cut at 512 KB when it was captured, so it can&apos;t be replayed accurately.
      </p>
    );
  }

  const submit = async (): Promise<void> => {
    setIsSending(true);
    setMessage(null);
    try {
      const job = await window.hookpulse.invoke(IPC_INVOKE.REPLAY_ENQUEUE, {
        sourceEventId: event.id,
        targetUrl: targetUrl.trim(),
        method: event.method,
        headers: parseHeaders(headersText),
        body: body === '' ? null : body,
      });
      setMessage({ kind: 'ok', text: `Queued as replay #${job.id}` });
      onQueued(job.targetUrl);
    } catch (err) {
      setMessage({ kind: 'error', text: toMessage(err) });
    } finally {
      setIsSending(false);
    }
  };

  return (
    <form
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        void submit();
      }}
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
    >
      <label>
        Target URL
        <input
          value={targetUrl}
          onChange={(change) => setTargetUrl(change.target.value)}
          spellCheck={false}
          style={fieldStyle}
        />
      </label>
      <label>
        Replay headers
        <textarea
          value={headersText}
          onChange={(change) => setHeadersText(change.target.value)}
          rows={6}
          spellCheck={false}
          style={fieldStyle}
        />
      </label>
      <label>
        Replay body
        <textarea
          value={body}
          onChange={(change) => setBody(change.target.value)}
          rows={6}
          spellCheck={false}
          style={fieldStyle}
        />
      </label>
      <button type="submit" disabled={isSending} style={{ padding: '6px 12px', cursor: 'pointer' }}>
        {isSending ? 'Queuing...' : 'Send replay'}
      </button>
      {message && (
        <p role="status" style={{ color: message.kind === 'ok' ? '#4ade80' : '#f87171' }}>
          {message.text}
        </p>
      )}
    </form>
  );
}
