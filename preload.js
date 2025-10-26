const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // --- Fungsi Error & Proses ---
  logError: (errorDetails) => ipcRenderer.send('log-error', errorDetails),
  stopProcess: () => ipcRenderer.send('process:stop'),

  // --- Fungsi File System & Dialog ---
  selectFolder: () => ipcRenderer.invoke('dialog:openDirectory'),
  getImagePathsInFolder: (folderPath) => ipcRenderer.invoke('dialog:getImagePathsInFolder', folderPath),

  // --- Fungsi Menjalankan Proses Utama ---
  startImageGen: (options) => ipcRenderer.invoke('process:generate-image', options),
  startTextToVideo: (options) => ipcRenderer.invoke('process:text-to-video', options),
  startImageToVideo: (options) => ipcRenderer.invoke('process:image-to-video', options),
  startRemoveBg: (options) => ipcRenderer.invoke('process:remove-bg', options),

  // --- Fungsi untuk Otentikasi & Manajemen Sesi ---
  getToken: (options) => ipcRenderer.invoke('get-token-auto', options),
  clearSession: (options) => ipcRenderer.invoke('clear-session', options),


  // --- Event Listeners dari Main ke Renderer ---
  onProcessUpdate: (callback) => ipcRenderer.on('process-update', (_event, value) => callback(value)),
  onPreviewUpdate: (callback) => ipcRenderer.on('preview-update', (_event, value) => callback(value)),
  onQueueUpdate: (callback) => ipcRenderer.on('queue-update', (_event, value) => callback(value)),
  onTokenResult: (callback) => ipcRenderer.on('token-result', (_event, value) => callback(value)),

  // --- Fungsi untuk Auto Update ---
  restartAppToUpdate: () => ipcRenderer.send('restart-app-to-update'), // Untuk trigger restart
  onUpdateStatus: (callback) => ipcRenderer.on('update-status', (_event, value) => callback(value)), // Menerima teks status
  onUpdateProgress: (callback) => ipcRenderer.on('update-download-progress', (_event, value) => callback(value)), // Menerima progress %
  onUpdateReady: (callback) => ipcRenderer.on('update-ready-to-install', (_event) => callback()), // Menerima info update siap

  // *** PENAMBAHAN: Listener untuk versi aplikasi ***
  onAppVersion: (callback) => ipcRenderer.on('app-version', (_event, value) => callback(value)),

});

