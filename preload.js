const { contextBridge, ipcRenderer } = require('electron');
// HAPUS BARIS INI: const { version } = require('./package.json'); (Sudah dihapus di versi baru)

contextBridge.exposeInMainWorld('electronAPI', {
    // UBAH BARIS INI:
    getAppVersion: () => ipcRenderer.invoke('get-app-version'), // dari: getAppVersion: () => version,

    // Interaksi Folder & Proses
    selectFolder: () => ipcRenderer.invoke('select-folder'),
    getMediaPreviews: (folderPath) => ipcRenderer.invoke('get-media-previews', folderPath),
    startProcessing: (settings) => ipcRenderer.send('start-processing', settings),
    showCancelConfirmation: () => ipcRenderer.invoke('show-cancel-confirmation'),

    // Manajemen API Key & Pengaturan
    checkApi: (apiKeys, model) => ipcRenderer.invoke('check-api', apiKeys, model),
    saveKeys: (keys) => ipcRenderer.invoke('save-keys', keys),
    loadKeys: () => ipcRenderer.invoke('load-keys'),
    deleteKeys: () => ipcRenderer.invoke('delete-keys'),
    saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
    loadSettings: () => ipcRenderer.invoke('load-settings'),
    importKeysFromTxt: () => ipcRenderer.invoke('import-keys-from-txt'),
    exportKeysToTxt: (keys) => ipcRenderer.invoke('export-keys-to-txt', keys),

    // Listener dari Main Process ke Renderer
    onLogMessage: (callback) => ipcRenderer.on('log-message', (event, logData) => callback(logData)),
    onInputFolderSelected: (callback) => ipcRenderer.on('input-folder-selected', (event, path) => callback(path)), // BARU
    onProcessingStart: (callback) => ipcRenderer.on('processing-start', () => callback()),
    onUpdateTotalCount: (callback) => ipcRenderer.on('update-total-count', (event, count) => callback(count)),
    // --- PERUBAHAN: Mengganti nama listener ---
    onUpdateImageStatus: (callback) => ipcRenderer.on('update-image-status', (event, data) => callback(data)), // Diganti dari onUpdateImageMetadata
    onProcessingFinished: (callback) => ipcRenderer.on('processing-finished', () => callback()),
});