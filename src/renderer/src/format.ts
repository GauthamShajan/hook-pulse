import type { EventSummary } from '../../shared/types';

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

const pad = (value: number, length = 2): string => String(value).padStart(length, '0');

/** Written by hand because Intl formatting is too slow for a log that redraws while it scrolls. */
export function formatClock(ms: number): string {
  const date = new Date(ms);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export function formatDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getDate()} ${MONTHS[date.getMonth()]}`;
}

/** Clock time for today, day and time for anything older. */
export function formatLogTime(ms: number): string {
  const isToday = new Date(ms).toDateString() === new Date().toDateString();
  return isToday ? formatClock(ms) : `${formatDay(ms)} ${formatClock(ms).slice(0, 5)}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / 1_024 / 1_024).toFixed(1)} MB`;
}

export function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
}

/** Electron wraps errors from the main process in "Error invoking remote method '...': Error: " */
export function toMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
}

export interface LogQuery {
  /** Part of the path or of the sender's request ID */
  search: string;
  /** "ALL" or one HTTP method */
  method: string;
}

/** Applies the same rules as the database search to requests that arrive while it is active. */
export function matchesQuery(event: EventSummary, query: LogQuery): boolean {
  if (query.method !== 'ALL' && event.method !== query.method) return false;
  const text = query.search.trim().toLowerCase();
  if (text === '') return true;
  return (
    event.path.toLowerCase().includes(text) ||
    (event.externalId?.toLowerCase().includes(text) ?? false)
  );
}
