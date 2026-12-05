import { contextBridge, ipcRenderer } from 'electron';
import type { SettingsBridge } from '../shared/ipc';

const bridge: SettingsBridge = {
  getState: () => ipcRenderer.invoke('settings:get-state'),
  patch: (part) => ipcRenderer.invoke('settings:update', part),
  close: () => ipcRenderer.send('settings:close'),
  toggleHidden: () => ipcRenderer.send('settings:toggle-hidden'),
  openPlugins: () => ipcRenderer.invoke('settings:open-plugins'),
  openRepository: () => ipcRenderer.invoke('settings:open-repository'),
  previewNatural: (key) => ipcRenderer.invoke('settings:preview-natural', key),
  onState: (cb) => ipcRenderer.on('settings:state', (_e, state) => cb(state)),
};

contextBridge.exposeInMainWorld('settings', bridge);
