import { contextBridge, ipcRenderer } from 'electron';
import type { BubblePlacement, BubblePayload } from '../shared/ipc';

contextBridge.exposeInMainWorld('bubble', {
  onShow: (cb: (payload: BubblePayload) => void) => {
    ipcRenderer.on('bubble:show', (_e, payload) => cb(payload));
  },
  onPlacement: (cb: (placement: BubblePlacement) => void) => {
    ipcRenderer.on('bubble:placement', (_e, placement) => cb(placement));
  },
});
