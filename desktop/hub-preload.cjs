const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hub', {
  init: () => ipcRenderer.invoke('hub:init'),
  refresh: () => ipcRenderer.invoke('hub:refresh'),
  close: () => ipcRenderer.send('hub:close'),
  focus: () => ipcRenderer.send('hub:focus'),
  reply: payload => ipcRenderer.invoke('hub:reply', payload),
  newChat: payload => ipcRenderer.invoke('hub:new-chat', payload),
  decideApproval: payload => ipcRenderer.invoke('hub:decide-approval', payload),
  onUpdate: callback => { ipcRenderer.on('hub:update', (_event, data) => callback(data)); }
});
