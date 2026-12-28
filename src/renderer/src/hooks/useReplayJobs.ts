import { useCallback, useEffect, useRef, useState } from 'react';
import { IPC_INVOKE } from '../../../shared/ipc-channels';
import type { ReplayListResponse } from '../../../shared/types';

const REFRESH_DELAY_MS = 150;

const EMPTY: ReplayListResponse = {
  jobs: [],
  counts: { PENDING: 0, IN_FLIGHT: 0, BACKOFF: 0, DELIVERED: 0, DEAD_LETTER: 0 },
};

export interface UseReplayJobsResult {
  replays: ReplayListResponse;
  error: string | null;
  /** Ask for a refresh. Calls that arrive close together share a single query. */
  refresh: () => void;
}

export function useReplayJobs(): UseReplayJobsResult {
  const [replays, setReplays] = useState<ReplayListResponse>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(() => {
    if (timerRef.current) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      window.hookpulse
        .invoke(IPC_INVOKE.REPLAY_LIST)
        .then((next) => {
          setReplays(next);
          setError(null);
        })
        .catch((err: unknown) => setError(String(err)));
    }, REFRESH_DELAY_MS);
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    },
    []
  );

  return { replays, error, refresh };
}
