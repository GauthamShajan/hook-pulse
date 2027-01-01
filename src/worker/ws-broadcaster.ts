import { WebSocket, WebSocketServer } from 'ws';
import type {
  EventSummary,
  ReplayJobSummary,
  StreamStats,
  WorkerStatus,
  WsMessage,
} from '../shared/types';

export interface WsBroadcasterOptions {
  port: number;
  host?: string;
  /**
   * Browsers let any website open a WebSocket to localhost, so without this check a page the user
   * happens to visit could read their webhook traffic.
   */
  allowedOrigins: string[];
  getStatus: () => WorkerStatus;
}

interface RollingSample {
  ts: number;
  count: number;
  latencySum: number;
}

export class WsBroadcaster {
  private readonly wss: WebSocketServer;
  private readonly getStatus: () => WorkerStatus;
  private readonly clients = new Set<WebSocket>();
  private readonly windowSamples: RollingSample[] = [];
  private statsTimer: NodeJS.Timeout | null = null;
  private latestStoredCount = 0;

  constructor(options: WsBroadcasterOptions) {
    const host = options.host ?? '127.0.0.1';
    this.getStatus = options.getStatus;
    const allowedOrigins = new Set(options.allowedOrigins);
    this.wss = new WebSocketServer({
      port: options.port,
      host,
      // Browsers always send an Origin; tools such as wscat do not, and already run on this machine
      verifyClient: ({ origin }: { origin?: string }) => !origin || allowedOrigins.has(origin),
    });

    this.wss.on('connection', (socket) => {
      this.clients.add(socket);

      const status = this.getStatus();
      this.latestStoredCount = status.storedEventCount;
      this.send(socket, { type: 'WELCOME', status });

      socket.on('close', () => {
        this.clients.delete(socket);
      });

      socket.on('error', () => {
        this.clients.delete(socket);
      });
    });

    this.statsTimer = setInterval(() => {
      if (this.clients.size === 0) return;
      this.broadcast({
        type: 'STATS_TICK',
        stats: this.computeStats(this.latestStoredCount),
      });
    }, 1_000);
  }

  public broadcastBatch(items: EventSummary[], totalStoredCount: number): void {
    if (items.length === 0) return;
    this.latestStoredCount = totalStoredCount;

    const now = Date.now();
    const latencySum = items.reduce((acc, item) => acc + item.latencyMs, 0);
    this.windowSamples.push({ ts: now, count: items.length, latencySum });

    const stats = this.computeStats(totalStoredCount, now);
    this.broadcast({
      type: 'EVENT_BATCH',
      items,
      stats,
    });
  }

  public broadcastPruned(deletedCount: number, totalStoredCount: number): void {
    this.latestStoredCount = totalStoredCount;
    this.broadcast({
      type: 'RETENTION_PRUNED',
      deletedCount,
      totalStoredCount,
    });
  }

  public broadcastCleared(): void {
    this.latestStoredCount = 0;
    this.broadcast({ type: 'DATA_CLEARED' });
  }

  public broadcastReplay(job: ReplayJobSummary): void {
    this.broadcast({ type: 'REPLAY_UPDATED', job });
  }

  public async close(): Promise<void> {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }

    for (const client of this.clients) {
      client.terminate();
    }
    this.clients.clear();

    await new Promise<void>((resolve, reject) => {
      this.wss.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private computeStats(storedCount: number, now = Date.now()): StreamStats {
    const cutoff = now - 60_000;
    while (this.windowSamples.length > 0 && this.windowSamples[0].ts < cutoff) {
      this.windowSamples.shift();
    }

    let eventsPerMin = 0;
    let totalLatency = 0;
    for (const sample of this.windowSamples) {
      eventsPerMin += sample.count;
      totalLatency += sample.latencySum;
    }

    return {
      eventsPerMin,
      avgLatencyMs: eventsPerMin > 0 ? Math.round(totalLatency / eventsPerMin) : 0,
      storedCount,
    };
  }

  private broadcast(message: WsMessage): void {
    if (this.clients.size === 0) return;
    const serialized = JSON.stringify(message);
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  private send(socket: WebSocket, message: WsMessage): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }
}