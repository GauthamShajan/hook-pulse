import { useState, type JSX } from 'react';
import { IPC_INVOKE } from '../../../shared/ipc-channels';
import type { EventPayloadDetail } from '../../../shared/types';
import { toMessage } from '../format';

interface ReplayFormProps {
  event: EventPayloadDetail;
  /** Endpoint used for the previous replay, so repeated replays need no retyping */
  lastTargetUrl: string | null;
  onQueued: (targetUrl: string) => void;
}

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

export function ReplayForm({ event, lastTargetUrl, onQueued }: ReplayFormProps): JSX.Element {
  const originalHeaders = JSON.stringify(event.headers, null, 2);
  const originalBody = event.rawBody ?? '';
  const [targetUrl, setTargetUrl] = useState(lastTargetUrl ?? `http://localhost:3000${event.path}`);
  const [headersText, setHeadersText] = useState(originalHeaders);
  const [body, setBody] = useState(originalBody);
  const [isSending, setIsSending] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'fail'; text: string } | null>(null);
  const isEdited = headersText !== originalHeaders || body !== originalBody;

  if (event.isTruncated) {
    return (
      <p className="message wait">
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
      setMessage({ kind: 'ok', text: `Replay ${job.id} added to the queue` });
      onQueued(job.targetUrl);
    } catch (err) {
      setMessage({ kind: 'fail', text: toMessage(err) });
    } finally {
      setIsSending(false);
    }
  };

  return (
    <form
      className="replay"
      onSubmit={(submitEvent) => {
        submitEvent.preventDefault();
        void submit();
      }}
    >
      <label htmlFor="replay-target">Target URL</label>
      <div className="replay-target">
        <input
          id="replay-target"
          className="field code"
          value={targetUrl}
          onChange={(change) => setTargetUrl(change.target.value)}
          spellCheck={false}
        />
        <button type="submit" className="button primary" disabled={isSending}>
          Replay
        </button>
      </div>
      <p role="status" className={`message ${message?.kind ?? ''}`}>
        {message?.text}
      </p>
      <details>
        <summary>
          Edit before replaying
          {isEdited && <span className="count">Edited</span>}
        </summary>
        <label>
          Headers to send
          <textarea
            className="field code"
            value={headersText}
            onChange={(change) => setHeadersText(change.target.value)}
            rows={6}
            spellCheck={false}
          />
        </label>
        <label>
          Body to send
          <textarea
            className="field code"
            value={body}
            onChange={(change) => setBody(change.target.value)}
            rows={6}
            spellCheck={false}
          />
        </label>
        <button
          type="button"
          className="button"
          disabled={!isEdited}
          onClick={() => {
            setHeadersText(originalHeaders);
            setBody(originalBody);
          }}
        >
          Restore original
        </button>
      </details>
    </form>
  );
}
