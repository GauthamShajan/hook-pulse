import { useCallback, useEffect, useRef, useState } from 'react';
import { IPC_INVOKE } from '../../../shared/ipc-channels';
import type { EventPageResponse, EventSummary } from '../../../shared/types';
import { matchesQuery, toMessage, type LogQuery } from '../format';

export const MAX_LOADED_REQUESTS = 5_000;
const PAGE_SIZE = 200;
const SEARCH_DELAY_MS = 150;

export const NO_FILTER: LogQuery = { search: '', method: 'ALL' };

/** Newest first. Skips anything already in the list, so a page and a live batch can overlap. */
function addNewer(current: EventSummary[], incoming: EventSummary[]): EventSummary[] {
  const newestId = current[0]?.id ?? 0;
  const added = incoming.filter((event) => event.id > newestId);
  return added.length === 0 ? current : [...added, ...current].slice(0, MAX_LOADED_REQUESTS);
}

export interface RequestLog {
  requests: EventSummary[];
  query: LogQuery;
  setQuery: (query: LogQuery) => void;
  isLoading: boolean;
  hasOlder: boolean;
  loadOlder: () => void;
  isPaused: boolean;
  /** Requests that arrived while the log was paused */
  waitingCount: number;
  pause: () => void;
  resume: () => void;
  /** Pauses the log while the user reads further down, so rows do not move under the pointer */
  onScrolled: (scrollTop: number) => void;
  addLive: (batch: EventSummary[]) => void;
  /** Empties the log after "Delete all", then loads whatever has arrived since */
  clear: () => void;
}

export function useRequestLog(onError: (message: string) => void): RequestLog {
  const [requests, setRequests] = useState<EventSummary[]>([]);
  const [query, setQueryState] = useState<LogQuery>(NO_FILTER);
  const [isLoading, setIsLoading] = useState(true);
  const [olderExists, setOlderExists] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [waitingCount, setWaitingCount] = useState(0);

  const queryRef = useRef(NO_FILTER);
  const pausedRef = useRef<'no' | 'by-scrolling' | 'by-user'>('no');
  const waitingRef = useRef<EventSummary[]>([]);
  const latestLoadRef = useRef(0);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(
    (cursorId: number | undefined, apply: (page: EventPageResponse) => void) => {
      const loadId = ++latestLoadRef.current;
      const { search, method } = queryRef.current;
      window.hookpulse
        .invoke(IPC_INVOKE.EVENTS_GET_PAGE, {
          limit: PAGE_SIZE,
          cursorId,
          filter: { search, method },
        })
        .then((page) => {
          if (loadId !== latestLoadRef.current) return;
          apply(page);
          setOlderExists(page.nextCursorId !== null);
          setIsLoading(false);
        })
        .catch((err: unknown) => {
          if (loadId !== latestLoadRef.current) return;
          onError(toMessage(err));
          setIsLoading(false);
        });
    },
    [onError]
  );

  const loadNewest = useCallback(() => {
    // Keep live requests that arrived after the page was read
    load(undefined, (page) =>
      setRequests((current) =>
        page.items.length === 0 ? current : addNewer(page.items, current)
      )
    );
  }, [load]);

  useEffect(() => {
    loadNewest();
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, [loadNewest]);

  const setPaused = useCallback((next: 'no' | 'by-scrolling' | 'by-user') => {
    pausedRef.current = next;
    setIsPaused(next !== 'no');
  }, []);

  const setQuery = useCallback(
    (next: LogQuery) => {
      queryRef.current = next;
      waitingRef.current = [];
      latestLoadRef.current += 1;
      setQueryState(next);
      setWaitingCount(0);
      setPaused('no');
      setIsLoading(true);
      // Narrow down what is on screen at once; the database search follows when typing stops
      setRequests((current) => current.filter((event) => matchesQuery(event, next)));
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
      searchTimerRef.current = setTimeout(loadNewest, SEARCH_DELAY_MS);
    },
    [loadNewest, setPaused]
  );

  const clear = useCallback(() => {
    setQuery(NO_FILTER);
    setRequests([]);
  }, [setQuery]);

  const addLive = useCallback((batch: EventSummary[]) => {
    const incoming = batch.filter((event) => matchesQuery(event, queryRef.current)).reverse();
    if (incoming.length === 0) return;
    if (pausedRef.current !== 'no') {
      waitingRef.current = addNewer(waitingRef.current, incoming);
      setWaitingCount(waitingRef.current.length);
      return;
    }
    setRequests((current) => addNewer(current, incoming));
  }, []);

  const resume = useCallback(() => {
    const waiting = waitingRef.current;
    waitingRef.current = [];
    setWaitingCount(0);
    setPaused('no');
    setRequests((current) => addNewer(current, waiting));
  }, [setPaused]);

  const onScrolled = useCallback(
    (scrollTop: number) => {
      if (scrollTop > 20 && pausedRef.current === 'no') setPaused('by-scrolling');
      const canContinue = pausedRef.current === 'by-scrolling' && waitingRef.current.length === 0;
      if (scrollTop <= 5 && canContinue) setPaused('no');
    },
    [setPaused]
  );

  const oldestId = requests.at(-1)?.id;
  const loadOlder = useCallback(() => {
    if (oldestId === undefined) return;
    setIsLoading(true);
    load(oldestId, (page) =>
      setRequests((current) => [...current, ...page.items].slice(0, MAX_LOADED_REQUESTS))
    );
  }, [load, oldestId]);

  return {
    requests,
    query,
    setQuery,
    isLoading,
    hasOlder: olderExists || requests.length >= MAX_LOADED_REQUESTS,
    loadOlder,
    isPaused,
    waitingCount,
    pause: useCallback(() => setPaused('by-user'), [setPaused]),
    resume,
    onScrolled,
    addLive,
    clear,
  };
}
