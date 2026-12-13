import { contextBridge, ipcRenderer } from 'electron';
import type { PetBridge } from '../shared/ipc';

const bridge: PetBridge = {
  ready: () => ipcRenderer.invoke('app:ready-bundle'),
  patch: (part) => ipcRenderer.invoke('config:patch', part),
  setPosition: (pos) => ipcRenderer.send('pet:position', pos),
  setPos: (pos) => ipcRenderer.send('pet:pos', pos),
  setShape: (rects) => ipcRenderer.send('pet:setShape', rects),
  requestFrame: () => ipcRenderer.send('pet:requestFrame'),
  openMenu: () => ipcRenderer.send('app:openMenu'),
  raise: () => ipcRenderer.send('pet:raise'),
  showBubble: (payload) => ipcRenderer.send('pet:bubble', payload),
  reportError: (message) => ipcRenderer.send('pet:reportError', String(message).slice(0, 2000)),
  flushPosition: (pos) => ipcRenderer.sendSync('pet:flush-position', pos),
  quit: () => ipcRenderer.send('app:quit'),
  realBounds: () => ipcRenderer.sendSync('pet:realBounds'),
  onConfig: (cb) => ipcRenderer.on('config:changed', (_e, cfg) => cb(cfg)),
  onFrame: (cb) => ipcRenderer.on('pet:frame', (_e, info) => cb(info)),
  onWindowMoved: (cb) => ipcRenderer.on('pet:windowMoved', (_e, origin) => cb(origin)),
  onCursor: (cb) => ipcRenderer.on('pet:cursor', (_e, pos) => cb(pos)),
  onRecenter: (cb) => ipcRenderer.on('pet:recenter', (_e, info) => cb(info)),
  onPat: (cb) => ipcRenderer.on('pet:pat', () => cb()),
  onActivity: (cb) => ipcRenderer.on('pet:activity', (_e, active) => cb(Boolean(active))),
  onPowerSaving: (cb) => ipcRenderer.on('pet:powerSaving', (_e, enabled) => cb(Boolean(enabled))),
  onNaturalPreview: (cb) => ipcRenderer.on('pet:previewNatural', (_e, key) => cb(String(key))),
  setHeld: (held) => ipcRenderer.send('pet:held', held),
  onCompanion: (cb) => ipcRenderer.on('pet:companion', (_e, state) => cb(state)),
  onCue: (cb) => ipcRenderer.on('pet:cue', (_e, cue) => cb(cue)),
};

contextBridge.exposeInMainWorld('pet', bridge);
