const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pet', {
  init: () => ipcRenderer.invoke('pet:init'),
  onUpdate: callback => { ipcRenderer.on('pet:update', (_event, data) => callback(data)); },
  onQuote: callback => { ipcRenderer.on('pet:quote', (_event, quote) => callback(quote)); },
  onChime: callback => ipcRenderer.on('pet:chime', (_event, scene) => callback(scene)),
  onCursor: callback => { ipcRenderer.on('pet:cursor', (_event, point) => callback(point)); },
  onMeasure: callback => { ipcRenderer.on('pet:measure', () => callback()); },
  setHitRegions: rects => ipcRenderer.send('pet:hit-regions', rects),
  toyNear: manual => ipcRenderer.send('pet:toy-near', manual),
  putToyAway: () => ipcRenderer.send('pet:toy-away'),
  reportQuota: () => ipcRenderer.send('pet:report-quota'),
  oneShotEnded: token => ipcRenderer.send('pet:one-shot-ended', token),
  headpat: () => ipcRenderer.send('pet:headpat'),
  startDrag: character => ipcRenderer.send('pet:drag-start', character === true),
  moveDrag: () => ipcRenderer.send('pet:drag-move'),
  finishDrag: () => ipcRenderer.invoke('pet:drag-end'),
  cancelDrag: () => ipcRenderer.send('pet:drag-cancel'),
  toggleClickOverlays: () => ipcRenderer.send('pet:toggle-click-overlays'),
  toggleHub: () => ipcRenderer.send('pet:hub-toggle'),
  openHub: () => ipcRenderer.send('pet:hub-open'),
  menu: () => ipcRenderer.send('pet:menu')
});
