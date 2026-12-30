import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { IPC_INVOKE } from '../../../shared/ipc-channels';
import type { EventPayloadDetail } from '../../../shared/types';
import { formatClock, formatDay, formatSize, toMessage } from '../format';
import { CopyButton } from './CopyButton';
import { ReplayForm } from './ReplayForm';

interface PayloadInspectorProps {
  eventId: number;
  lastTargetUrl: string | null;
  onReplayQueued: (targetUrl: string) => void;
  onClose: () => void;
}

type Tab = 'Body' | 'Headers' | 'Query';

/** Coloring creates an element per value, which gets slow for very large bodies */
const MAX_COLORED_LENGTH = 50_000;
const JSON_TOKEN =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

function colorJson(json: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let position = 0;
  for (const match of json.matchAll(JSON_TOKEN)) {
    const [token, text, colon] = match;
    nodes.push(json.slice(position, match.index));
    const kind = colon ? 'json-key' : text ? 'json-text' : 'json-value';
    nodes.push(
      <span key={match.index} className={kind}>
        {token}
      </span>
    );
    position = match.index + token.length;
  }
  nodes.push(json.slice(position));
  return nodes;
}

function BodyView({ body }: { body: string }): JSX.Element {
  const content = useMemo(() => {
    try {
      const formatted = JSON.stringify(JSON.parse(body), null, 2);
      return formatted.length > MAX_COLORED_LENGTH ? formatted : colorJson(formatted);
    } catch {
      return body;
    }
  }, [body]);

  return (
    <>
      <CopyButton text={body} label="Copy original body" />
      <pre tabIndex={0} aria-label="Request body">
        {content}
      </pre>
    </>
  );
}

function PairsView({ pairs, empty }: { pairs: Record<string, string>; empty: string }): JSX.Element {
  const entries = Object.entries(pairs);
  if (entries.length === 0) return <p className="muted">{empty}</p>;
  return (
    <dl className="pairs">
      {entries.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function PayloadTabs({ detail }: { detail: EventPayloadDetail }): JSX.Element {
  const [active, setActive] = useState<Tab>('Body');
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  const headerCount = Object.keys(detail.headers).length;
  const queryCount = Object.keys(detail.queryParams).length;
  const tabs: Array<{ id: Tab; count?: number }> = [
    { id: 'Body' },
    { id: 'Headers', count: headerCount },
    { id: 'Query', count: queryCount },
  ];

  const handleKeyDown = (event: KeyboardEvent): void => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    const index = tabs.findIndex((tab) => tab.id === active);
    const next = tabs[(index + step + tabs.length) % tabs.length].id;
    setActive(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <section className="payload">
      <div role="tablist" aria-label="Request contents" className="tabs" onKeyDown={handleKeyDown}>
        {tabs.map(({ id, count }) => (
          <button
            key={id}
            ref={(element) => {
              tabRefs.current[id] = element;
            }}
            role="tab"
            id={`tab-${id}`}
            aria-selected={id === active}
            aria-controls="payload-panel"
            tabIndex={id === active ? 0 : -1}
            onClick={() => setActive(id)}
          >
            {id}
            {count !== undefined && <span className="muted"> {count}</span>}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="payload-panel" aria-labelledby={`tab-${active}`}>
        {active === 'Body' &&
          (detail.rawBody ? (
            <BodyView body={detail.rawBody} />
          ) : (
            <p className="muted">This request had no body.</p>
          ))}
        {active === 'Headers' && (
          <PairsView pairs={detail.headers} empty="This request had no headers." />
        )}
        {active === 'Query' && (
          <PairsView pairs={detail.queryParams} empty="This request had no query parameters." />
        )}
      </div>
    </section>
  );
}

/** Render with `key={eventId}` so that each event starts from a clean state. */
export function PayloadInspector({
  eventId,
  lastTargetUrl,
  onReplayQueued,
  onClose,
}: PayloadInspectorProps): JSX.Element {
  const [detail, setDetail] = useState<EventPayloadDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.hookpulse
      .invoke(IPC_INVOKE.EVENT_GET_DETAIL, { id: eventId })
      .then((result) => {
        if (!cancelled) setDetail(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(toMessage(err));
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [eventId]);

  const handleKeyDown = (event: KeyboardEvent): void => {
    // In a text field, Escape must not throw away what was typed
    const isTyping = (event.target as HTMLElement).matches('input, textarea');
    if (event.key === 'Escape' && !isTyping) onClose();
  };

  return (
    <aside className="inspector" aria-label={`Request ${eventId}`} onKeyDown={handleKeyDown}>
      <div className="inspector-head">
        <h2>Request {eventId}</h2>
        <button className="button" onClick={onClose}>
          Close
        </button>
      </div>

      {error && (
        <p className="message fail" role="alert">
          {error}
        </p>
      )}
      {!isLoading && !error && !detail && (
        <p>This request is no longer stored. HookPulse keeps the newest 50,000.</p>
      )}

      {detail && (
        <>
          <p className="request-line">
            <strong>{detail.method}</strong> {detail.path}
          </p>
          <dl className="facts">
            <div>
              <dt>Received</dt>
              <dd>
                {formatDay(detail.receivedAt)}, {formatClock(detail.receivedAt)}
              </dd>
            </div>
            <div>
              <dt>Answered</dt>
              <dd>
                {detail.statusCode ?? 'No answer'} in {detail.latencyMs} ms
              </dd>
            </div>
            <div>
              <dt>Body size</dt>
              <dd>{formatSize(detail.bodySizeBytes)}</dd>
            </div>
          </dl>
          <ReplayForm event={detail} lastTargetUrl={lastTargetUrl} onQueued={onReplayQueued} />
          <PayloadTabs detail={detail} />
        </>
      )}
    </aside>
  );
}
