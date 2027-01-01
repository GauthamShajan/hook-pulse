import { useEffect, useRef, useState } from 'react';
import type {
  EventSummary,
  ReplayJobSummary,
  StreamStats,
  WorkerStatus,
  WsMessage,
} from '../../../shared/types';

export type StreamConnectionState = 'CONNECTING' | 'OPEN' | 'RECONNECTING';

export interface UseEventStreamOptions {
  /** Null until the worker has reported which port it uses */
  wsPort: number | null;
  onBatch: (items: EventSummary[], stats: StreamStats) => void;
  onStatsTick?: (stats: StreamStats) => void;
  onWelcome?: (status: WorkerStatus) => void;
  onRetentionPruned?: (deletedCount: number, totalStoredCount: number) => void;
  onReplayUpdated?: (job: ReplayJobSummary) => void;
  onDataCleared?: () => void;
}

export function useEventStream(options: UseEventStreamOptions): StreamConnectionState {
  const [connectionState, setConnectionState] = useState<StreamConnectionState>('CONNECTING');
  const callbacksRef = useRef(options);

  useEffect(() => {
    callbacksRef.current = options;
  });

  const { wsPort } = options;

  useEffect(() => {
    if (wsPort === null) return;

    let disposed = false;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const connect = (): void => {
      if (disposed) return;
      setConnectionState(attempt === 0 ? 'CONNECTING' : 'RECONNECTING');

      socket = new WebSocket(`ws://127.0.0.1:${wsPort}`);

      socket.onopen = () => {
        if (disposed) return;
        attempt = 0;
        setConnectionState('OPEN');
      };

      socket.onmessage = (event) => {
        if (disposed || typeof event.data !== 'string') return;
        try {
          const msg = JSON.parse(event.data) as WsMessage;
          const cb = callbacksRef.current;

          switch (msg.type) {
            case 'WELCOME':
              cb.onWelcome?.(msg.status);
              break;
            case 'EVENT_BATCH':
              cb.onBatch(msg.items, msg.stats);
              break;
            case 'STATS_TICK':
              cb.onStatsTick?.(msg.stats);
              break;
            case 'RETENTION_PRUNED':
              cb.onRetentionPruned?.(msg.deletedCount, msg.totalStoredCount);
              break;
            case 'REPLAY_UPDATED':
              cb.onReplayUpdated?.(msg.job);
              break;
            case 'DATA_CLEARED':
              cb.onDataCleared?.();
              break;
          }
        } catch (err) {
          console.error('[HookPulse WS] Failed to parse frame:', err);
        }
      };

      socket.onclose = () => {
        if (disposed) return;
        setConnectionState('RECONNECTING');
        const delayMs = Math.min(3_000, 250 * Math.pow(2, attempt));
        attempt += 1;
        retryTimer = setTimeout(connect, delayMs);
      };

      socket.onerror = () => {
        socket?.close();
      };
    };

    connect();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      socket?.close();
    };
  }, [wsPort]);

  return connectionState;
}