import type { IpcContract } from './ipc-channels';
import type { WorkerStatus } from './types';

export interface WorkerInitConfig {
  dbPath: string;
  migrationsFolder: string;
  proxyPort: number;
  wsPort: number;
  /** Page origins allowed to read the live event stream */
  allowedOrigins: string[];
}

export type MainToWorkerMessage =
  | {
      type: 'INIT';
      config: WorkerInitConfig;
    }
  | {
      type: 'RPC_REQ';
      requestId: string;
      channel: keyof IpcContract;
      payload: unknown;
    }
  | {
      type: 'SHUTDOWN';
    };

export type WorkerToMainMessage =
  | {
      type: 'STATUS';
      status: WorkerStatus;
    }
  | {
      type: 'RPC_RES';
      requestId: string;
      ok: boolean;
      data?: unknown;
      error?: string;
    };