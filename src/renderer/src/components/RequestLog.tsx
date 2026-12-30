import { type JSX, type KeyboardEvent, type RefObject } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { formatLogTime, formatSize } from '../format';
import { MAX_LOADED_REQUESTS, type RequestLog as RequestLogState } from '../hooks/useRequestLog';

const ROW_HEIGHT = 34;

interface RequestLogProps {
  log: RequestLogState;
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  scrollerRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
}

/** One tab stop: arrow keys move through the requests, as in a mail client. */
export function RequestLog({
  log,
  selectedId,
  onSelect,
  scrollerRef,
  listRef,
}: RequestLogProps): JSX.Element {
  const { requests } = log;
  const virtualizer = useVirtualizer({
    count: requests.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });
  const rows = virtualizer.getVirtualItems();
  const isSelectedOnScreen = rows.some((row) => requests[row.index]?.id === selectedId);

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      onSelect(null);
      return;
    }
    const last = requests.length - 1;
    const current = requests.findIndex((request) => request.id === selectedId);
    const page = Math.max(1, Math.floor((scrollerRef.current?.clientHeight ?? 0) / ROW_HEIGHT) - 1);
    const targets: Record<string, number> = {
      ArrowDown: current + 1,
      ArrowUp: current === -1 ? 0 : current - 1,
      PageDown: current + page,
      PageUp: current - page,
      Home: 0,
      End: last,
    };
    if (!(event.key in targets)) return;
    event.preventDefault();
    const next = Math.min(last, Math.max(0, targets[event.key]));
    onSelect(requests[next].id);
    virtualizer.scrollToIndex(next);
  };

  return (
    <>
      <div className="log-row log-head" aria-hidden="true">
        <span>Time</span>
        <span>Method</span>
        <span>Path</span>
        <span className="number">Size</span>
      </div>
      <div
        ref={scrollerRef}
        className="log"
        onScroll={(event) => log.onScrolled(event.currentTarget.scrollTop)}
      >
        <div
          ref={listRef}
          role="listbox"
          aria-label="Requests, newest first"
          aria-activedescendant={isSelectedOnScreen ? `request-${selectedId}` : undefined}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          className="log-list"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {rows.map((row) => {
            const request = requests[row.index];
            return (
              <div
                key={request.id}
                id={`request-${request.id}`}
                role="option"
                aria-selected={request.id === selectedId}
                className="log-row"
                onClick={() => onSelect(request.id)}
                style={{ height: row.size, transform: `translateY(${row.start}px)` }}
              >
                <span className="muted">{formatLogTime(request.receivedAt)}</span>
                <span className="method">{request.method}</span>
                <span className="path" title={request.path}>
                  {request.path}
                </span>
                <span className="muted number">{formatSize(request.bodySizeBytes)}</span>
              </div>
            );
          })}
        </div>
        {log.hasOlder && (
          <div className="log-end">
            {requests.length >= MAX_LOADED_REQUESTS ? (
              <p>
                Showing the newest {MAX_LOADED_REQUESTS.toLocaleString()}. Search to find older
                requests.
              </p>
            ) : (
              <button className="button" onClick={log.loadOlder} disabled={log.isLoading}>
                Load older requests
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
