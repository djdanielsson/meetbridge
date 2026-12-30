const { contextBridge, ipcRenderer } = require('electron');

if (window.location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('meetBridge', {
    openMeeting: (value) => ipcRenderer.invoke('open-meeting', value),
    setView: (name) => ipcRenderer.invoke('set-view', name),
    onState: (callback) => ipcRenderer.on('state', (_event, state) => callback(state)),
    getOpenMeetHome: () => ipcRenderer.invoke('get-open-meet-home'),
    setOpenMeetHome: (enabled) => ipcRenderer.invoke('set-open-meet-home', enabled),
    forgetMeetMediaApproval: () => ipcRenderer.invoke('forget-meet-media-approval'),
    getStreamDeckControls: () => ipcRenderer.invoke('get-stream-deck-controls'),
    copyStreamDeckControlURL: (actionId) => ipcRenderer.invoke('copy-stream-deck-control-url', actionId),
  });
}
