import type { HookpulseApi } from '../../shared/ipc-channels';

declare global {
  interface Window {
    hookpulse: HookpulseApi;
  }
}