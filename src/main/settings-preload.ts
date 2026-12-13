import { contextBridge, ipcRenderer } from 'electron';
import type { SettingsBridge } from '../shared/ipc';

const bridge: SettingsBridge = {
  getState: () => ipcRenderer.invoke('settings:get-state'),
  patch: (part) => ipcRenderer.invoke('settings:update', part),
  close: () => ipcRenderer.send('settings:close'),
  toggleHidden: () => ipcRenderer.send('settings:toggle-hidden'),
  openRepository: () => ipcRenderer.invoke('settings:open-repository'),
  previewNatural: (key) => ipcRenderer.invoke('settings:preview-natural', key),
  getCompanion: () => ipcRenderer.invoke('settings:get-companion'),
  companion: (action) => ipcRenderer.invoke('settings:companion', action),
  onState: (cb) => ipcRenderer.on('settings:state', (_e, state) => cb(state)),
  onCompanion: (cb) => ipcRenderer.on('settings:companion', (_e, snapshot) => cb(snapshot)),
};

contextBridge.exposeInMainWorld('settings', bridge);
