const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('stack', {
  init: () => ipcRenderer.invoke('stack:init'),
  onUpdate: callback => { ipcRenderer.on('stack:update', (_event, data) => callback(data)); },
  resize: height => ipcRenderer.send('stack:resize', height),
  openConversation: conversationId => ipcRenderer.send('stack:open-conversation', { conversationId, tab: 'conversations' }),
  openNewChat: () => ipcRenderer.send('stack:open-conversation', { tab: 'new-chat' }),
  openHub: () => ipcRenderer.send('stack:open-conversation', { tab: 'conversations' }),
  collapse: () => ipcRenderer.send('stack:collapse'),
  decideApproval: payload => ipcRenderer.invoke('stack:decide-approval', payload)
});
