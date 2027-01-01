import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { app, BrowserWindow, ipcMain, utilityProcess, type UtilityProcess } from 'electron';
import { IPC_INVOKE, IPC_PUSH, type IpcContract } from '../shared/ipc-channels';
import type { WorkerStatus } from '../shared/types';
import type { MainToWorkerMessage, WorkerToMainMessage } from '../shared/worker-protocol';

function readPort(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${name} must be a port number, got "${raw}"`);
  }
  return port;
}

const PROXY_PORT = readPort('HOOKPULSE_PROXY_PORT', 4040);
const WS_PORT = readPort('HOOKPULSE_WS_PORT', 4041);

/** Origins the app's own window can have: a file in production, the Vite server in development. */
function getAllowedOrigins(): string[] {
  const devServerUrl = process.env['ELECTRON_RENDERER_URL'];
  return devServerUrl ? ['file://', new URL(devServerUrl).origin] : ['file://'];
}

const RPC_TIMEOUT_MS = 10_000;
/** Erasing a very large database takes longer than any other request */
const DELETE_ALL_TIMEOUT_MS = 5 * 60_000;

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export class WorkerManager {
  private child: UtilityProcess | null = null;
  private pending = new Map<string, PendingRpc>();
  private latestStatus: WorkerStatus = {
    status: 'STARTING',
    proxyPort: PROXY_PORT,
    wsPort: WS_PORT,
    uptimeMs: 0,
    storedEventCount: 0,
    maxRetentionEvents: 50_000,
    pendingReplayCount: 0,
    isForwardingPaused: false,
    dbSizeBytes: 0,
  };

  public start(): void {
    if (this.child) return;

    const workerMjs = path.join(__dirname, 'worker.mjs');
    const workerJs = path.join(__dirname, 'worker.js');
    const workerPath = fs.existsSync(workerMjs) ? workerMjs : workerJs;
    const dbPath = path.join(app.getPath('userData'), 'hookpulse.db');
    const migrationsFolder = app.isPackaged
      ? path.join(process.resourcesPath, 'drizzle')
      : path.join(app.getAppPath(), 'drizzle');

    this.child = utilityProcess.fork(workerPath, [], {
      serviceName: 'HookPulseIngestionWorker',
    });

    this.child.on('message', (raw) => {
      const msg = raw as WorkerToMainMessage;
      if (msg.type === 'STATUS') {
        this.latestStatus = msg.status;
        this.broadcastStatus(msg.status);
        return;
      }

      if (msg.type === 'RPC_RES') {
        const entry = this.pending.get(msg.requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(msg.requestId);

        if (msg.ok) {
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(msg.error ?? 'Unknown worker RPC error'));
        }
      }
    });

    this.child.on('exit', (code) => {
      this.child = null;
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Worker exited unexpectedly with code ${code}`));
        this.pending.delete(id);
      }

      if (code !== 0) {
        this.latestStatus = {
          ...this.latestStatus,
          status: 'ERROR',
          lastError: `Ingestion worker exited with code ${code}`,
        };
        this.broadcastStatus(this.latestStatus);
      }
    });

    this.post({
      type: 'INIT',
      config: {
        dbPath,
        migrationsFolder,
        proxyPort: PROXY_PORT,
        wsPort: WS_PORT,
        allowedOrigins: getAllowedOrigins(),
      },
    });
  }

  public registerIpcHandlers(): void {
    const forwardedChannels: Array<keyof IpcContract> = [
      IPC_INVOKE.EVENTS_GET_PAGE,
      IPC_INVOKE.EVENT_GET_DETAIL,
      IPC_INVOKE.REPLAY_ENQUEUE,
      IPC_INVOKE.REPLAY_LIST,
      IPC_INVOKE.REPLAY_DELETE,
      IPC_INVOKE.REPLAY_DELETE_ALL,
      IPC_INVOKE.DATA_DELETE_ALL,
      IPC_INVOKE.WORKER_TOGGLE_PAUSE,
    ];

    for (const channel of forwardedChannels) {
      ipcMain.handle(channel, (_event, payload) => this.rpc(channel, payload));
    }

    ipcMain.handle(IPC_INVOKE.WORKER_GET_STATUS, async () => {
      if (!this.child) return this.latestStatus;
      return this.rpc(IPC_INVOKE.WORKER_GET_STATUS, undefined);
    });
  }

  public async stop(): Promise<void> {
    if (!this.child) return;
    this.post({ type: 'SHUTDOWN' });
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        this.child?.kill();
        resolve();
      }, 2_000);

      this.child?.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  private rpc<K extends keyof IpcContract>(
    channel: K,
    payload: IpcContract[K]['req']
  ): Promise<IpcContract[K]['res']> {
    if (!this.child) {
      return Promise.reject(new Error('HookPulse ingestion worker is not running'));
    }

    const timeoutMs =
      channel === IPC_INVOKE.DATA_DELETE_ALL ? DELETE_ALL_TIMEOUT_MS : RPC_TIMEOUT_MS;
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Worker RPC timeout on channel ${String(channel)}`));
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      this.post({
        type: 'RPC_REQ',
        requestId,
        channel,
        payload,
      });
    });
  }

  private post(msg: MainToWorkerMessage): void {
    this.child?.postMessage(msg);
  }

  private broadcastStatus(status: WorkerStatus): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_PUSH.WORKER_STATUS_CHANGED, status);
      }
    }
  }
}