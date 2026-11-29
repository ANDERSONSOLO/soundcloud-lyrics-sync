const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const handler = (event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('overlayAPI', {
  onPlayback: (callback) => subscribe('playback-state', callback),
  onLyrics: (callback) => subscribe('lyrics', callback),
  onConfig: (callback) => subscribe('config', callback),
  onEditMode: (callback) => subscribe('edit-mode', callback),

  getConfig: () => ipcRenderer.invoke('get-config'),
  setConfig: (patch) => ipcRenderer.invoke('set-config', patch),

  setEditMode: (enabled) => ipcRenderer.send('set-edit-mode', enabled),
  touch: () => ipcRenderer.send('overlay-touch'),

  sendFeedback: (payload) => ipcRenderer.send('overlay-feedback', payload),

  quit: () => ipcRenderer.send('quit'),
  hide: () => ipcRenderer.send('hide'),
});
