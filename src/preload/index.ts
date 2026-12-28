import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import {
  IPC_INVOKE,
  IPC_PUSH,
  type HookpulseApi,
  type IpcContract,
  type IpcPushContract,
} from '../shared/ipc-channels';

const ALLOWED_INVOKE = new Set<string>(Object.values(IPC_INVOKE));
const ALLOWED_PUSH = new Set<string>(Object.values(IPC_PUSH));

const api: HookpulseApi = {
  invoke(channel, ...args) {
    if (!ALLOWED_INVOKE.has(channel)) {
      return Promise.reject(new Error(`Blocked IPC invoke channel: ${String(channel)}`));
    }
    return ipcRenderer.invoke(channel, args[0]) as Promise<IpcContract[typeof channel]['res']>;
  },

  onPush(channel, listener) {
    if (!ALLOWED_PUSH.has(channel)) {
      throw new Error(`Blocked IPC push channel: ${String(channel)}`);
    }
    const wrapped = (_event: IpcRendererEvent, payload: IpcPushContract[typeof channel]): void => {
      listener(payload);
    };
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
};

contextBridge.exposeInMainWorld('hookpulse', api);