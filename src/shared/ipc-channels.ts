import type {
  CreateReplayInput,
  EventPageRequest,
  EventPageResponse,
  EventPayloadDetail,
  ReplayJobSummary,
  ReplayListResponse,
  WorkerStatus,
} from './types';

export const IPC_INVOKE = {
  EVENTS_GET_PAGE: 'events:get-page',
  EVENT_GET_DETAIL: 'events:get-detail',
  REPLAY_ENQUEUE: 'replay:enqueue',
  REPLAY_LIST: 'replay:list',
  REPLAY_DELETE: 'replay:delete',
  REPLAY_DELETE_ALL: 'replay:delete-all',
  DATA_DELETE_ALL: 'data:delete-all',
  WORKER_GET_STATUS: 'worker:get-status',
  WORKER_TOGGLE_PAUSE: 'worker:toggle-pause',
} as const;

export const IPC_PUSH = {
  WORKER_STATUS_CHANGED: 'worker:status-changed',
} as const;

export interface IpcContract {
  [IPC_INVOKE.EVENTS_GET_PAGE]: { req: EventPageRequest; res: EventPageResponse };
  [IPC_INVOKE.EVENT_GET_DETAIL]: { req: { id: number }; res: EventPayloadDetail | null };
  [IPC_INVOKE.REPLAY_ENQUEUE]: { req: CreateReplayInput; res: ReplayJobSummary };
  [IPC_INVOKE.REPLAY_LIST]: { req: void; res: ReplayListResponse };
  [IPC_INVOKE.REPLAY_DELETE]: { req: { id: number }; res: void };
  [IPC_INVOKE.REPLAY_DELETE_ALL]: { req: void; res: void };
  [IPC_INVOKE.DATA_DELETE_ALL]: { req: void; res: WorkerStatus };
  [IPC_INVOKE.WORKER_GET_STATUS]: { req: void; res: WorkerStatus };
  [IPC_INVOKE.WORKER_TOGGLE_PAUSE]: { req: { paused: boolean }; res: WorkerStatus };
}

export interface IpcPushContract {
  [IPC_PUSH.WORKER_STATUS_CHANGED]: WorkerStatus;
}

export interface HookpulseApi {
  invoke<K extends keyof IpcContract>(
    channel: K,
    ...args: IpcContract[K]['req'] extends void ? [] : [req: IpcContract[K]['req']]
  ): Promise<IpcContract[K]['res']>;

  onPush<K extends keyof IpcPushContract>(
    channel: K,
    listener: (payload: IpcPushContract[K]) => void
  ): () => void;
}