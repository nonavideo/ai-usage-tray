const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aiUsage', {
  getState: () => ipcRenderer.invoke('get-state'),
  refresh: (providerId) => ipcRenderer.invoke('refresh', providerId),
  login: (providerId) => ipcRenderer.invoke('login', providerId),
  logout: (providerId) => ipcRenderer.invoke('logout', providerId),
  saveApiKey: (payload) => ipcRenderer.invoke('save-apikey', payload),
  saveManual: (payload) => ipcRenderer.invoke('save-manual', payload),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  addProvider: (custom) => ipcRenderer.invoke('add-provider', custom),
  removeProvider: (providerId) => ipcRenderer.invoke('remove-provider', providerId),
  toggleProvider: (payload) => ipcRenderer.invoke('toggle-provider', payload),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  onUsageUpdated: (cb) => ipcRenderer.on('usage-updated', (_e, data) => cb(data)),
  onAccountsChanged: (cb) => ipcRenderer.on('accounts-changed', () => cb()),
});
