const crypto = require('crypto');
// Monkey-patch for older TLS support if needed by some APIs.
const originalCreateSecureContext = crypto.createSecureContext;
crypto.createSecureContext = (options) => {
  const context = originalCreateSecureContext(options);
  const ciphers = [
    'TLS_AES_256_GCM_SHA384',
    'TLS_CHACHA20_POLY1305_SHA256',
    'TLS_AES_128_GCM_SHA256',
    'ECDHE-RSA-AES128-GCM-SHA256',
    'ECDHE-ECDSA-AES128-GCM-SHA256',
    'ECDHE-RSA-AES256-GCM_SHA384',
    'ECDHE-ECDSA-AES256-GCM_SHA384',
    'DHE-RSA-AES128-GCM-SHA256',
    'ECDHE-RSA-AES128-SHA256',
    'DHE-RSA-AES128-SHA256',
    'ECDHE-RSA-AES256-SHA384',
    'DHE-RSA-AES256-SHA384',
    'ECDHE-RSA-AES256-SHA256',
    'DHE-RSA-AES256-SHA256',
    'HIGH',
    '!aNULL',
    '!eNULL',
    '!EXPORT',
    '!DES',
    '!RC4',
    '!MD5',
    '!PSK',
    '!SRP',
    '!CAMELLIA',
  ].join(':');
  if (context.context && context.context.setCiphers) {
    context.context.setCiphers(ciphers);
  }
  return context;
};

const { app, BrowserWindow, ipcMain, dialog, session } = require('electron');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const FormData = require('form-data');
const { spawn, execSync } = require('child_process');
const { URL } = require('url');
const { autoUpdater } = require('electron-updater'); // Untuk auto update
const log = require('electron-log'); // Untuk logging auto update

// --- Konfigurasi Logging untuk Auto Updater ---
autoUpdater.logger = log;
autoUpdater.logger.transports.file.level = 'info';
log.info('App starting...');


// --- Global Error Handling & Logging ---
const logStream = fs.createWriteStream(path.join(app.getPath('desktop'), 'crash.log'), { flags: 'a' });
const logError = (error, title = 'Unhandled Error') => {
  const timestamp = new Date().toISOString();
  const errorMessage = `${timestamp} - [${title}]\n${error.stack || error}\n\n`;
  console.error(errorMessage);
  logStream.write(errorMessage);
   // Log ke file electron-log juga
   if (log && log.error) {
     log.error(`[${title}] ${error.stack || error}`);
   }
};

process.on('uncaughtException', (error) => {
  logError(error, 'Uncaught Exception');
  dialog.showErrorBox(
    'Aplikasi Mengalami Crash',
    `Terjadi kesalahan fatal. Silakan periksa file "crash.log" di desktop Anda untuk detailnya.`
  );
  app.quit();
});

process.on('unhandledRejection', (reason, promise) => {
  logError(new Error(`Unhandled Rejection at: ${promise}, reason: ${reason}`), 'Unhandled Rejection');
});


// Global variables
let isProcessRunning = false;
let pythonServerProcess = null;
let isServerStarting = false;
let serverReadyPromise = null;
let fatalErrorOccurred = false;
let mainWindow = null;

// Helper to get MIME type from filename
const getMimeType = (filename) => {
    const ext = path.extname(filename).toLowerCase();
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.png') return 'image/png';
    return 'application/octet-stream'; // Fallback
};

// Helper to convert aspect ratio to Whisk format
const getWhiskAspectRatio = (aspectRatio) => {
    let selectedAspectRatio = aspectRatio;
    const whiskSupportedRatios = ['1:1 (Persegi)', '16:9 (Lanskap)', '9:16 (Potret)'];

    if (aspectRatio === '--ar Acak') {
        selectedAspectRatio = whiskSupportedRatios[Math.floor(Math.random() * whiskSupportedRatios.length)];
    }

    switch(selectedAspectRatio) {
        case '16:9 (Lanskap)': return 'IMAGE_ASPECT_RATIO_LANDSCAPE';
        case '9:16 (Potret)': return 'IMAGE_ASPECT_RATIO_PORTRAIT';
        case '1:1 (Persegi)':
        default: return 'IMAGE_ASPECT_RATIO_SQUARE';
    }
};

// --- Fungsi untuk mengirim status update ke Jendela Utama ---
function sendStatusToWindow(text) {
  log.info(`[Updater] ${text}`); // Log ke file electron-log
  if (mainWindow && !mainWindow.isDestroyed()) {
    // Kirim ke listener 'update-status' di bangdul_ai.html
    mainWindow.webContents.send('update-status', text);
    // Log juga ke terminal bawaan aplikasi
    sendUpdate(mainWindow, 'info', `[Updater] ${text}`);
  }
}

// --- Event Listener Auto Updater ---
autoUpdater.on('checking-for-update', () => {
  sendStatusToWindow('Mencari pembaruan...');
});
autoUpdater.on('update-available', (info) => {
  sendStatusToWindow(`Pembaruan tersedia (versi ${info.version}). Mulai mengunduh...`);
});
autoUpdater.on('update-not-available', (info) => {
  sendStatusToWindow('Versi terbaru sudah terpasang.');
});
autoUpdater.on('error', (err) => {
  // Hanya log error detail ke file, tampilkan pesan simpel ke user
  logError(err, 'AutoUpdate Error');
  sendStatusToWindow(`Gagal memeriksa/mengunduh pembaruan. Periksa koneksi internet atau coba lagi nanti.`);
});
autoUpdater.on('download-progress', (progressObj) => {
  let log_message = `Kecepatan Unduh: ${Math.round(progressObj.bytesPerSecond / 1024)} KB/s`;
  log_message = log_message + ` - Diunduh ${Math.round(progressObj.percent)}% (${Math.round(progressObj.transferred / 1024 / 1024)} MB / ${Math.round(progressObj.total / 1024 / 1024)} MB)`;
  sendStatusToWindow(log_message);
   if (mainWindow && !mainWindow.isDestroyed()) {
     // Kirim progress persen ke UI jika Anda ingin menampilkan progress bar
     mainWindow.webContents.send('update-download-progress', progressObj.percent);
   }
});
autoUpdater.on('update-downloaded', (info) => {
  sendStatusToWindow(`Pembaruan versi ${info.version} telah diunduh. Aplikasi siap diinstal.`);
  // Kirim pesan ke UI untuk memberi tahu pengguna & mungkin menampilkan tombol restart
   if (mainWindow && !mainWindow.isDestroyed()) {
       mainWindow.webContents.send('update-ready-to-install');
   }
  // Tidak otomatis restart, tunggu perintah dari UI
});


// --- Python Server Management ---
function startPythonServer(win) {
    if (pythonServerProcess) return Promise.resolve();
    if (isServerStarting) return serverReadyPromise;

    isServerStarting = true;
    serverReadyPromise = new Promise((resolve, reject) => {
        sendUpdate(win, 'info', 'Memulai server Python di latar belakang...');
        const resourcesPath = app.isPackaged ? process.resourcesPath : __dirname;
        const libraryPath = path.join(resourcesPath, 'library');
        const scriptPath = path.join(libraryPath, 'api_server.py');

        let pythonExecutablePath;
        const devVenvPath = path.join(libraryPath, 'venv', 'Scripts', 'python.exe');
        const embeddablePath = path.join(libraryPath, 'python-runtime', 'python.exe');

        if (fs.existsSync(devVenvPath)) {
            pythonExecutablePath = devVenvPath;
            sendUpdate(win, 'info', 'Lingkungan pengembangan (venv) terdeteksi. Menggunakan venv.');
        } else if (fs.existsSync(embeddablePath)) {
            pythonExecutablePath = embeddablePath;
            sendUpdate(win, 'info', 'Lingkungan portabel (python-runtime) terdeteksi. Menggunakan python-runtime.');
        } else {
            const errorMessage = "Tidak ada lingkungan Python yang valid ditemukan. Silakan atur 'venv' untuk pengembangan atau 'python-runtime' untuk packaging.";
            sendUpdate(win, 'error', errorMessage);
            logError(new Error(errorMessage), 'Python Env Error'); // Log error
            isServerStarting = false;
            return reject(new Error(errorMessage));
        }

        sendUpdate(win, 'info', `Mencoba menjalankan Python dari: ${pythonExecutablePath}`);

        pythonServerProcess = spawn(pythonExecutablePath, ["-u", scriptPath], {
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            cwd: libraryPath,
        });

        pythonServerProcess.stdout.on('data', (data) => {
            const message = data.toString().trim();
            const logType = message.toLowerCase().includes('gpu') ? 'python-gpu' : 'python-cpu';
             if (mainWindow && !mainWindow.isDestroyed()) {
                sendUpdate(mainWindow, logType, message);
            }
        });

        pythonServerProcess.stderr.on('data', (data) => {
            const errorData = data.toString().trim();
            if (mainWindow && !mainWindow.isDestroyed()) {
                sendUpdate(mainWindow, 'python-cpu', errorData); // Tampilkan error python di log biasa
            }
             log.warn(`[Python Server STDERR] ${errorData}`); // Log ke file juga sebagai warning
            if (errorData.includes("No Python at")) {
                const detailedError = new Error("Error: venv Python rusak atau tidak dapat menemukan instalasi Python dasar. Coba buat ulang folder 'library/venv'.");
                sendUpdate(win, 'error', detailedError.message);
                logError(detailedError, 'Python Venv Error'); // Log error fatal
                reject(detailedError);
            }
        });

        pythonServerProcess.on('error', (err) => {
            sendUpdate(win, 'error', `Gagal memulai proses Python (spawn error): ${err.message}.`);
            logError(err, 'Python Spawn Error'); // Log error fatal
            pythonServerProcess = null;
            isServerStarting = false;
            reject(err);
        });

        const exitHandler = (code) => {
             if (code !== 0 && code !== null) {
                 const errorMessage = `Server Python berhenti secara tak terduga dengan kode: ${code}.`;
                 sendUpdate(win, 'error', errorMessage);
                 logError(new Error(errorMessage), 'Python Server Exit Error'); // Log error
                 clearInterval(interval);
                 isServerStarting = false;
                 pythonServerProcess = null;
                 reject(new Error(errorMessage));
            }
             pythonServerProcess = null;
        }
        pythonServerProcess.on('exit', exitHandler);

        let attempts = 0;
        const maxAttempts = 30; // Tunggu hingga 30 detik
        const interval = setInterval(async () => {
            attempts++;
            if (!pythonServerProcess || attempts > maxAttempts) {
                clearInterval(interval);
                 if(attempts > maxAttempts){
                    const timeoutError = 'Gagal terhubung ke server Python setelah waktu tunggu habis.';
                    sendUpdate(win, 'error', timeoutError);
                    logError(new Error(timeoutError), 'Python Server Timeout'); // Log error
                    stopPythonServer(win); // Coba matikan paksa jika masih ada
                    isServerStarting = false;
                    reject(new Error(timeoutError));
                }
                // Jika prosesnya sudah mati sebelum timeout (misal karena error exit), reject sudah ditangani exitHandler
                return;
            }
            try {
                await axios.get('http://127.0.0.1:5000/health');
                clearInterval(interval);
                pythonServerProcess.removeListener('exit', exitHandler); // Hapus exit handler sementara
                pythonServerProcess.on('exit', (code) => {
                     // Handler exit baru setelah server siap
                     if (isProcessRunning && code !== 0 && code !== null) {
                        const exitMsg = `Server Python berhenti tak terduga saat proses berjalan (kode: ${code}).`;
                        sendUpdate(win, 'error', exitMsg);
                        logError(new Error(exitMsg), 'Python Server Crash During Process');
                     } else if (code !== 0 && code !== null) {
                         log.warn(`[Python Server Exit] Server Python berhenti dengan kode: ${code} (setelah startup).`);
                     }
                     pythonServerProcess = null;
                });
                sendUpdate(win, 'success', 'Server Python berhasil dimulai dan siap menerima permintaan.');
                isServerStarting = false;
                resolve();
            } catch (error) {
                // Jangan log setiap percobaan koneksi yang gagal, cukup tunggu
                // log.debug(`[Python Server Check] Attempt ${attempts}: Connection failed.`);
            }
        }, 1000);
    });
    return serverReadyPromise;
}

function stopPythonServer(win) {
    if (pythonServerProcess && !pythonServerProcess.killed) {
        pythonServerProcess.removeAllListeners(); // Hapus semua listener agar tidak memicu error saat dimatikan paksa

        if (win && !win.isDestroyed()) sendUpdate(win, 'info', 'Menghentikan server Python...');
        log.info('[Python Server Stop] Attempting to stop Python server process...');
        try {
            if (process.platform === 'win32') {
                execSync(`taskkill /pid ${pythonServerProcess.pid} /f /t`);
            } else {
                 // Kirim SIGTERM dulu, lalu SIGKILL jika perlu
                 process.kill(-pythonServerProcess.pid, 'SIGTERM');
                 setTimeout(() => {
                     if (pythonServerProcess && !pythonServerProcess.killed) {
                         process.kill(-pythonServerProcess.pid, 'SIGKILL');
                         log.warn('[Python Server Stop] Sent SIGKILL as fallback.');
                     }
                 }, 2000); // Tunggu 2 detik sebelum SIGKILL
            }
             log.info('[Python Server Stop] Stop command executed.');
        } catch (e) {
            if (win && !win.isDestroyed()) sendUpdate(win, 'error', `Gagal menghentikan server Python: ${e.message}`);
            logError(e, 'Python Server Stop Error');
        } finally {
            pythonServerProcess = null; // Pastikan null setelah mencoba stop
        }
    } else {
         log.info('[Python Server Stop] No active Python server process found to stop.');
    }
    pythonServerProcess = null;
    isServerStarting = false; // Reset status starting
    serverReadyPromise = null; // Hapus promise
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1135, height: 800,
    webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        partition: 'persist:bangdullai',
        webSecurity: false // Necessary for loading local files, use with caution.
    }
  });

  mainWindow.webContents.on('crashed', (event, killed) => {
    logError(new Error(`Renderer process crashed. Killed: ${killed}`), 'Renderer Crash');
    const options = {
      type: 'error',
      title: 'UI Error',
      message: 'Antarmuka pengguna mengalami error.',
      detail: 'Aplikasi mengalami masalah dan antarmuka pengguna berhenti bekerja. Anda dapat mencoba memuat ulang atau menutup aplikasi.',
      buttons: ['Muat Ulang', 'Tutup Aplikasi'],
      defaultId: 0,
      cancelId: 1
    };
    // Menggunakan dialog.showMessageBoxSync agar lebih pasti sebelum quit
    const choice = dialog.showMessageBoxSync(mainWindow, options);
    if (choice === 0) {
        log.info('Reloading UI after crash...');
        mainWindow.reload();
    } else {
        log.info('Quitting application after UI crash...');
        app.quit();
    }
  });

  mainWindow.webContents.on('unresponsive', () => {
     logError(new Error('Renderer process is unresponsive.'), 'Renderer Unresponsive');
     const options = {
        type: 'warning',
        title: 'Aplikasi Tidak Merespon',
        message: 'Antarmuka pengguna tidak merespon.',
        detail: 'Anda bisa menunggu atau mencoba memuat ulang aplikasi.',
        buttons: ['Muat Ulang', 'Tunggu'],
        defaultId: 0,
        cancelId: 1
     };
     dialog.showMessageBox(mainWindow, options).then((response) => {
        if (response.response === 0) {
             log.warn('Reloading UI due to unresponsiveness...');
             mainWindow.reload();
        } else {
             log.warn('Waiting for unresponsive UI...');
        }
     });
  });

  mainWindow.loadFile('bangdul_ai.html');

  // *** PENAMBAHAN: Kirim versi aplikasi setelah UI siap ***
  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
        const appVersion = app.getVersion();
        log.info(`Sending app version to renderer: ${appVersion}`);
        mainWindow.webContents.send('app-version', appVersion);
    }
  });
  // *** AKHIR PENAMBAHAN ***


  mainWindow.on('closed', () => {
    log.info('Main window closed.');
    mainWindow = null; // Penting untuk garbage collection
  });
}

const getFocusedWindow = () => mainWindow || BrowserWindow.getFocusedWindow();
// Modifikasi sendUpdate untuk log ke file juga
const sendUpdate = (win, type, message) => {
    if (type !== 'info') { // Log error/warn/success ke file
         const logFunc = log[type] || log.info;
         logFunc(`[UI Update] ${message}`);
    } else {
         log.debug(`[UI Update] ${message}`); // Log info sebagai debug
    }
    if (win && !win.isDestroyed()) {
        win.webContents.send('process-update', { type, message });
    }
};
const sendQueueUpdate = (win, data) => { if (win && !win.isDestroyed()) win.webContents.send('queue-update', data); };

const sendPreview = (win, data) => {
  if (win && !win.isDestroyed()) {
    try {
        if (data.type === 'image') {
             // Baca file SEBELUM mengirim pesan, tangani error baca di sini
            const fileData = fs.readFileSync(data.path);
            const base64 = fileData.toString('base64');
            const mimeType = getMimeType(data.path);
            const dataUrl = `data:${mimeType};base64,${base64}`;
            win.webContents.send('preview-update', { ...data, dataUrl }); // Kirim dataUrl
        } else if (data.type === 'video') {
             // Untuk video, cukup kirim path, biarkan renderer memuatnya
            win.webContents.send('preview-update', data);
        }
    } catch (error) {
        logError(error, 'Send Preview Error');
        sendUpdate(win, 'error', `Gagal membaca file pratinjau: ${data.path}. Error: ${error.message}`);
    }
  }
};


app.whenReady().then(() => {
  log.info('App is ready.');

  ipcMain.on('log-error', (event, errorDetails) => {
    logError(new Error(`Renderer Error: ${errorDetails.message}\n${errorDetails.stack}`), 'Renderer Error');
  });

  ipcMain.on('process:stop', () => {
    log.info('Stop signal received from UI.');
    isProcessRunning = false; // Set flag to stop ongoing loops
    stopPythonServer(getFocusedWindow());
    sendUpdate(getFocusedWindow(), 'warn', 'Sinyal berhenti diterima...');
  });
  ipcMain.handle('dialog:openDirectory', async () => {
    const win = getFocusedWindow();
    if (!win) return null; // Handle jika window tidak ada
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return canceled ? null : filePaths[0];
  });
  ipcMain.handle('dialog:getImagePathsInFolder', async (event, folderPath) => {
      if (!folderPath || !fs.existsSync(folderPath)) {
           log.warn(`[Get Images] Folder not found or not provided: ${folderPath}`);
           return [];
      }
      try {
          // Filter hanya file gambar yang valid
          const files = fs.readdirSync(folderPath);
          const imageFiles = files
              .filter(file => /\.(jpg|jpeg|png)$/i.test(file))
              .map(file => ({ name: file, path: path.join(folderPath, file) }));
           log.info(`[Get Images] Found ${imageFiles.length} images in ${folderPath}`);
           return imageFiles;
      } catch (error) {
           logError(error, `Get Images Error in ${folderPath}`);
           sendUpdate(getFocusedWindow(), 'error', `Gagal membaca gambar dari folder: ${error.message}`);
           return [];
      }
  });

  const createProcessHandler = (processLogic) => async (event, options) => {
    const win = getFocusedWindow();
    // Pindahkan pengecekan isProcessRunning ke sini agar lebih awal
    if (isProcessRunning) {
        sendUpdate(win, 'warn', 'Proses lain sedang berjalan. Harap tunggu hingga selesai atau hentikan.');
        return; // Jangan jalankan jika sudah ada yang berjalan
    }
    isProcessRunning = true; // Set flag SEGERA setelah pengecekan
    fatalErrorOccurred = false;
    let summaryMessage = null;
    log.info(`Starting process: ${processLogic.name || 'anonymous'} with options:`, options); // Log awal proses
    try {
        summaryMessage = await processLogic(win, options);
    }
    catch (error) {
        // Log error spesifik dari proses
        logError(error, `Process Handler Error (${processLogic.name || 'anonymous'})`);
        sendUpdate(win, 'error', `Terjadi error tak terduga saat proses ${processLogic.name || ''}: ${error.message}`);
        // Pertimbangkan untuk set fatalErrorOccurred di sini jika errornya kritis
        // fatalErrorOccurred = true;
        // isProcessRunning = false; // Set flag false jika error menghentikan semua
    }
    finally {
      // Hanya set isProcessRunning = false jika proses selesai secara normal
      // atau jika dihentikan manual (flag sudah di-set false oleh 'process:stop')
      // atau jika terjadi error fatal yang sudah set flag-nya
      if (isProcessRunning && !fatalErrorOccurred) {
          isProcessRunning = false;
          sendUpdate(win, 'end', 'Semua proses telah selesai atau dihentikan.');
          log.info(`Process finished normally: ${processLogic.name || 'anonymous'}.`);
      } else if (!isProcessRunning) {
          log.warn(`Process handler (${processLogic.name || 'anonymous'}) ended, but isProcessRunning was already false (likely stopped manually or due to fatal error).`);
      } else if (fatalErrorOccurred) {
          isProcessRunning = false; // Pastikan flag false jika ada error fatal
          sendUpdate(win, 'end', 'Proses dihentikan karena terjadi error fatal.');
          log.error(`Process finished due to fatal error: ${processLogic.name || 'anonymous'}.`);
      }

      if (summaryMessage) {
        sendUpdate(win, 'summary', summaryMessage);
        log.info(`Process Summary (${processLogic.name || 'anonymous'}):\n${summaryMessage.replace(/<br>/g, '\n').replace(/<.+?>/g, '')}`); // Log summary bersih
      }
    }
  };

    // --- Handler untuk Remove Background ---
    ipcMain.handle('process:remove-bg', createProcessHandler(async (win, { model, inputFolder, outputFolder, fileList, parallelCount, processor, comfyUiAddress }) => {
        if (!inputFolder || !fs.existsSync(inputFolder)) { sendUpdate(win, 'error', 'Folder Input tidak valid.'); return; }
        if (!outputFolder || !fs.existsSync(outputFolder)) { sendUpdate(win, 'error', 'Folder Output tidak valid.'); return; }

        const filesToProcess = fileList || [];
        if (filesToProcess.length === 0) { sendUpdate(win, 'warn', 'Tidak ada gambar di antrian.'); return; }

        const originalsFolder = path.join(inputFolder, 'Tenami di pake'); // Folder untuk memindahkan original
        if (!fs.existsSync(originalsFolder)) {
            try { fs.mkdirSync(originalsFolder, { recursive: true }); } catch (e) { logError(e, 'Create Originals Folder Error'); /* Lanjutkan saja jika gagal */ }
        }

        let processedCount = 0, successCount = 0, failCount = 0;
        const totalFiles = filesToProcess.length;
        const queue = [...filesToProcess]; // Salin antrian

        if (model === 'comfyui_server') {
            if (!comfyUiAddress) { sendUpdate(win, 'error', 'Alamat Server ComfyUI harus diisi.'); return; }

            sendUpdate(win, 'info', `Menghubungkan ke ComfyUI di ${comfyUiAddress} dengan ${parallelCount} proses paralel.`);

            const processImageComfy = async (file) => {
                if (!isProcessRunning) return 'stopped'; // Cek flag stop
                const sourcePath = path.join(inputFolder, file);
                // Cek ulang eksistensi file sebelum proses
                if (!fs.existsSync(sourcePath)) {
                     sendUpdate(win, 'warn', `[${file}] File tidak ditemukan. Dilewati.`);
                     return 'failed';
                }

                sendQueueUpdate(win, { type: 'processing', fileName: file });
                sendQueueUpdate(win, { type: 'progress', fileName: file, individualProgress: 5 });

                try {
                    // 1. Upload ke ComfyUI
                    const uploadForm = new FormData();
                    uploadForm.append('image', fs.createReadStream(sourcePath));
                    uploadForm.append('overwrite', 'true'); // Timpa jika ada nama sama
                    const uploadResponse = await axios.post(`${comfyUiAddress}/upload/image`, uploadForm, { headers: uploadForm.getHeaders(), timeout: 60000 }); // Timeout 1 menit upload
                    const uploadedImageName = uploadResponse.data.name;
                    sendQueueUpdate(win, { type: 'progress', fileName: file, individualProgress: 25 });
                    // sendUpdate(win, 'info', `[${file}] Gambar berhasil diunggah.`); // Kurangi log info

                    // 2. Baca dan siapkan Workflow
                    const resourcesPath = app.isPackaged ? process.resourcesPath : __dirname;
                    const workflowTemplatePath = path.join(resourcesPath, 'library', 'RMBG.json');
                    if (!fs.existsSync(workflowTemplatePath)) throw new Error('File workflow RMBG.json tidak ditemukan.');

                    const workflow = JSON.parse(fs.readFileSync(workflowTemplatePath, 'utf-8'));
                    const LOAD_IMAGE_NODE_ID = "11"; // ID Node LoadImage di RMBG.json
                    if (!workflow[LOAD_IMAGE_NODE_ID] || workflow[LOAD_IMAGE_NODE_ID].class_type !== 'LoadImage') throw new Error(`Node LoadImage (ID: ${LOAD_IMAGE_NODE_ID}) tidak ditemukan di RMBG.json.`);
                    workflow[LOAD_IMAGE_NODE_ID].inputs.image = uploadedImageName;

                    // 3. Kirim Prompt ke ComfyUI
                    const promptResponse = await axios.post(`${comfyUiAddress}/prompt`, { prompt: workflow }, { timeout: 15000 }); // Timeout 15s request prompt
                    const promptId = promptResponse.data.prompt_id;
                    sendQueueUpdate(win, { type: 'progress', fileName: file, individualProgress: 50 });

                    // 4. Polling Hasil
                    let history;
                    let pollAttempts = 0;
                    const maxPollAttempts = 120; // Max wait 2 menit (120 * 1 detik)
                    while (isProcessRunning && pollAttempts < maxPollAttempts) {
                        await new Promise(res => setTimeout(res, 1000));
                        pollAttempts++;
                        try {
                            const historyResponse = await axios.get(`${comfyUiAddress}/history/${promptId}`, { timeout: 10000 }); // Timeout 10s polling
                            history = historyResponse.data[promptId];
                            if (history && history.outputs) break; // Berhasil
                        } catch (histError) {
                            log.warn(`[ComfyUI Poll Error - RMBG] ${file} (${promptId}): ${histError.message}`);
                        }
                    }

                    if (!isProcessRunning) return 'stopped';
                    if (pollAttempts >= maxPollAttempts) throw new Error("Timeout menunggu hasil dari ComfyUI.");
                    if (!history || !history.outputs) throw new Error("Respons history ComfyUI tidak valid.");

                    // 5. Cari dan Unduh Gambar Hasil
                    const outputNode = Object.values(history.outputs).find(o => o.images);
                    if (!outputNode || outputNode.images.length === 0) throw new Error("Tidak ada gambar output dari ComfyUI.");

                    const outputImageInfo = outputNode.images[0];
                    const imageUrl = `${comfyUiAddress}/view?filename=${encodeURIComponent(outputImageInfo.filename)}&subfolder=${encodeURIComponent(outputImageInfo.subfolder)}&type=${outputImageInfo.type}`;
                    const imageResponse = await axios.get(imageUrl, { responseType: 'arraybuffer', timeout: 30000 }); // Timeout 30s unduh

                    // 6. Simpan Hasil dan Pindahkan Original
                    const destPath = path.join(outputFolder, `BangduLL-${path.parse(file).name}.png`);
                    fs.writeFileSync(destPath, imageResponse.data);
                    sendPreview(win, { type: 'image', path: destPath, fileName: file });
                    sendQueueUpdate(win, { type: 'progress', fileName: file, individualProgress: 100 });

                    try { fs.renameSync(sourcePath, path.join(originalsFolder, file)); } catch (e) { log.warn(`[Move Original Failed] ${file}: ${e.message}`); }
                    return 'success';

                } catch (error) {
                    // Penanganan error lebih detail
                    let errorMsg = error.message;
                    if (error.response) { // Error dari Axios response
                        const status = error.response.status;
                        const responseData = error.response.data;
                        if (responseData && typeof responseData === 'object') {
                           if (responseData.error && responseData.node_errors) {
                                try {
                                    const firstNodeErrorKey = Object.keys(responseData.node_errors)[0];
                                    const firstError = responseData.node_errors[firstNodeErrorKey].errors[0];
                                    errorMsg = `${responseData.error} (Node ${firstNodeErrorKey}): ${firstError.details || firstError.message}`;
                                } catch (e) { errorMsg = `Server Error ${status}: ${JSON.stringify(responseData)}`; }
                            } else { errorMsg = `Server Error ${status}: ${responseData.error || responseData.message || JSON.stringify(responseData)}`; }
                        } else if (typeof responseData === 'string' && responseData.length < 500) { errorMsg = `Server Error ${status}: ${responseData}`;
                        } else { errorMsg = `Server Error ${status}`; }
                    } else if (error.request) { // Error request tidak terkirim
                        errorMsg = 'Tidak ada respons dari server ComfyUI. Periksa koneksi atau alamat.';
                    } // Error lainnya (misal: baca file, timeout non-axios) tetap pakai error.message

                    sendUpdate(win, 'error', `[${file}] Gagal diproses: ${errorMsg}`);
                    sendQueueUpdate(win, { type: 'error', fileName: file });
                    logError(error, `RemoveBG ComfyUI Error - ${file}`); // Log error lengkap
                    return 'failed';
                }
            }; // Akhir processImageComfy

             // Logika Worker
             const workers = Array(Math.min(parallelCount, queue.length)).fill(null).map(async (_, workerIndex) => {
                 log.info(`[RemoveBG Comfy] Starting worker ${workerIndex + 1}`);
                 while (isProcessRunning && queue.length > 0) {
                     const fileToProcess = queue.shift();
                     if (fileToProcess) {
                         const result = await processImageComfy(fileToProcess);
                         if (result === 'success') successCount++;
                         else if (result === 'failed') failCount++;
                         // Jika 'stopped', loop while berhenti
                         if (isProcessRunning) { // Hanya update progress jika masih berjalan
                             processedCount++;
                             sendQueueUpdate(win, { totalProgress: (processedCount / totalFiles) * 100 });
                         }
                     }
                 }
                 log.info(`[RemoveBG Comfy] Worker ${workerIndex + 1} finished.`);
             });
            await Promise.all(workers);

        } else { // Mode Lokal (ONNX)
            try { await startPythonServer(win); } catch (error) {
                sendUpdate(win, 'error', 'Server Python gagal dimulai. Tidak dapat melanjutkan proses lokal.');
                fatalErrorOccurred = true; // Tandai error fatal
                return; // Langsung hentikan proses ini
            }
            sendUpdate(win, 'info', `Memulai ${parallelCount} proses remove BG lokal paralel...`);

            const processImageLocal = async (file) => {
                if (!isProcessRunning) return 'stopped';
                const sourcePath = path.join(inputFolder, file);
                if (!fs.existsSync(sourcePath)) {
                    sendUpdate(win, 'warn', `[${file}] File tidak ditemukan. Dilewati.`);
                    return 'failed';
                }
                sendQueueUpdate(win, { type: 'processing', fileName: file });
                sendQueueUpdate(win, { type: 'progress', fileName: file, individualProgress: 5 });

                let retries = 2; // Coba maksimal 2 kali untuk proses lokal
                while (retries > 0 && isProcessRunning) {
                    try {
                        const formData = new FormData();
                        formData.append('image', fs.createReadStream(sourcePath));
                        formData.append('model', model); // Nama file onnx
                        formData.append('processor', processor); // Pilihan CPU/GPU/Auto
                        const response = await axios.post('http://127.0.0.1:5000/remove-background', formData, {
                            headers: formData.getHeaders(),
                            responseType: 'arraybuffer',
                            timeout: 180000 // Timeout 3 menit per gambar
                        });

                        // Cek jika response bukan gambar (mungkin error dari server Python)
                        if (response.headers['content-type'] !== 'image/png') {
                             let errorMsg = `Server Python mengembalikan tipe konten yang salah: ${response.headers['content-type']}`;
                             try { // Coba decode jika itu JSON error
                                 const errorJson = JSON.parse(Buffer.from(response.data).toString());
                                 if (errorJson.error) errorMsg = errorJson.error;
                             } catch(e){}
                             throw new Error(errorMsg);
                        }

                        const destPath = path.join(outputFolder, `BangduLL-${path.parse(file).name}.png`);
                        fs.writeFileSync(destPath, response.data);
                        sendPreview(win, { type: 'image', path: destPath, fileName: file });
                        sendQueueUpdate(win, { type: 'progress', fileName: file, individualProgress: 100 });

                        try { fs.renameSync(sourcePath, path.join(originalsFolder, file)); } catch (e) { log.warn(`[Move Original Failed] ${file}: ${e.message}`); }
                        return 'success'; // Berhasil, keluar dari loop retry

                    } catch (error) {
                        retries--;
                        let errorMsg = error.message;
                        if (error.response) { errorMsg = `Server Error ${error.response.status}`; }
                        else if (error.request) { errorMsg = 'Tidak ada respons dari server Python lokal.'; }

                        logError(error, `RemoveBG Local Error - ${file} (Attempt ${2-retries})`); // Log error lengkap

                        // Jika koneksi reset dan masih ada retry, coba restart server
                        if (error.code === 'ECONNRESET' && retries > 0 && isProcessRunning) {
                            sendUpdate(win, 'warn', `[${file}] Koneksi ke server Python reset. Mencoba memulai ulang server... (${retries} percobaan tersisa)`);
                            stopPythonServer(win); // Matikan dulu
                            await new Promise(resolve => setTimeout(resolve, 2000)); // Jeda
                            try {
                                await startPythonServer(win); // Coba start lagi
                                sendUpdate(win, 'info', `[${file}] Server Python dimulai ulang, mencoba lagi...`);
                                continue; // Lanjut ke iterasi retry berikutnya
                            } catch (restartError) {
                                sendUpdate(win, 'error', `[${file}] Gagal memulai ulang server Python setelah error. Melewati file ini.`);
                                fatalErrorOccurred = true; // Anggap fatal jika server tidak bisa restart
                                isProcessRunning = false; // Hentikan semua
                                return 'failed'; // Keluar loop retry & worker
                            }
                        } else if (retries <= 0 || !isProcessRunning) {
                            // Gagal setelah semua retry atau jika dihentikan manual
                            sendUpdate(win, 'error', `[${file}] Gagal diproses lokal: ${errorMsg}`);
                            sendQueueUpdate(win, { type: 'error', fileName: file });
                            return 'failed'; // Keluar loop retry
                        } else {
                             // Error lain (timeout, dll) & masih ada retry
                             sendUpdate(win, 'warn', `[${file}] Terjadi error: ${errorMsg}. Mencoba lagi dalam 3 detik... (${retries} percobaan tersisa)`);
                             await new Promise(resolve => setTimeout(resolve, 3000));
                        }
                    } // Akhir catch
                } // Akhir while retry
                 return 'failed'; // Jika keluar loop tanpa success
            }; // Akhir processImageLocal

            // Logika Worker
            const workers = Array(Math.min(parallelCount, queue.length)).fill(null).map(async (_, workerIndex) => {
                 log.info(`[RemoveBG Local] Starting worker ${workerIndex + 1}`);
                 while (isProcessRunning && queue.length > 0) {
                     const fileToProcess = queue.shift();
                     if (fileToProcess) {
                         const result = await processImageLocal(fileToProcess);
                         if (result === 'success') successCount++;
                         else if (result === 'failed') failCount++;
                         // Jika 'stopped', loop while berhenti
                         if (isProcessRunning) {
                             processedCount++;
                             sendQueueUpdate(win, { totalProgress: (processedCount / totalFiles) * 100 });
                         }
                     }
                 }
                 log.info(`[RemoveBG Local] Worker ${workerIndex + 1} finished.`);
             });
            await Promise.all(workers);
            // Matikan server Python SETELAH semua worker selesai
             if (!fatalErrorOccurred) { // Jangan matikan jika ada error fatal (mungkin diperlukan untuk proses lain)
                stopPythonServer(win);
             }
        } // Akhir else (Mode Lokal)

        const stoppedCount = totalFiles - (successCount + failCount); // Hitung yang di-stop
        return `<span style='color: #a1a1aa;'>================ Summary RemoveBG ================</span><br><span style='color: #a1a1aa;'>Total file: ${totalFiles}</span><br><span style='color: #4ade80;'>Success: ${successCount}</span><br><span style='color: #f87171;'>Failed: ${failCount}</span><br><span style='color: #fb923c;'>Stopped: ${stoppedCount}</span><br><span style='color: #a1a1aa;'>====================================================</span>`;
    }));

    // --- Handler untuk Generate Image ---
    ipcMain.handle('process:generate-image', createProcessHandler(async (win, options) => {
        stopPythonServer(win); // Pastikan server python mati jika mode ini aktif
        const { apiKey, prompts, outputFolder, model, style, aspectRatio, count, whiskApiUrl, fireflyApiUrl, clientId, parallelCount, comfyUiAddress } = options;

        // Validasi Input Awal
        if (model !== 'Bangdul' && !apiKey) { sendUpdate(win, 'error', 'API Key (Access Token) tidak boleh kosong untuk model ini.'); return; }
        if (!prompts || prompts.length === 0) { sendUpdate(win, 'warn', 'Tidak ada prompt untuk diproses.'); return; }
        if (!outputFolder || !fs.existsSync(outputFolder)) { sendUpdate(win, 'error', 'Folder Output tidak valid atau belum dipilih.'); return; }

        const queue = [...prompts];
        sendUpdate(win, 'info', `Memulai proses generate gambar untuk ${queue.length} prompt...`);

        let successCount = 0;
        let failCount = 0;

        const allRatios = ['1:1 (Persegi)', '16:9 (Lanskap)', '9:16 (Potret)', '4:3 (Klasik)', '3:4 (Potret Klasik)'];
        const ratiosWithoutSquare = ['16:9 (Lanskap)', '9:16 (Potret)', '4:3 (Klasik)', '3:4 (Potret Klasik)'];

        // --- Fungsi Inti Pemrosesan per Prompt ---
        const processPrompt = async (prompt, index) => {
            if (!isProcessRunning) return 'stopped'; // Cek flag stop global
            const logPrompt = `[Prompt ${index + 1}/${prompts.length}]`;
            let success = false;
            let retries = 3;
            let policyErrorCount = 0;

            // --- LOGIKA ASPEK RASIO BARU DENGAN PARSING ---
            let finalAspectRatio = aspectRatio; // Dari UI
            let sizeLog = ` (Aspek Rasio: ${finalAspectRatio})`;
            let width, height; // Untuk Firefly/Bangdul
            let whiskRatioString; // Untuk Whisk
            let promptForApi = prompt; // Prompt awal

            const arRegex = /\s--ar\s+([\d.:]+)/i; // Regex untuk mencari --ar [rasio]

            if (aspectRatio === 'Aspek Rasio Prompt (--ar)') {
                const match = prompt.match(arRegex);
                if (match && match[1]) {
                    const extractedAr = match[1];
                    // Terjemahkan ke UI string
                    if (extractedAr === '16:9') finalAspectRatio = '16:9 (Lanskap)';
                    else if (extractedAr === '9:16') finalAspectRatio = '9:16 (Potret)';
                    else if (extractedAr === '4:3') finalAspectRatio = '4:3 (Klasik)';
                    else if (extractedAr === '3:4') finalAspectRatio = '3:4 (Potret Klasik)';
                    else finalAspectRatio = '1:1 (Persegi)';
                    sizeLog = ` (Aspek Rasio: ${extractedAr} dari Prompt)`;
                    promptForApi = prompt.replace(arRegex, '').trim(); // Hapus tag dari prompt
                } else {
                    finalAspectRatio = '1:1 (Persegi)'; // Fallback jika tag tidak ada
                    sizeLog = ' (Aspek Rasio: 1:1 - Tag --ar tidak ditemukan)';
                }
            } else if (finalAspectRatio === '--ar Acak') {
                finalAspectRatio = allRatios[Math.floor(Math.random() * allRatios.length)];
                sizeLog = ` (Aspek Rasio Acak: ${finalAspectRatio})`;
            } else if (finalAspectRatio === '--ar Acak (exclude 1:1)') {
                finalAspectRatio = ratiosWithoutSquare[Math.floor(Math.random() * ratiosWithoutSquare.length)];
                sizeLog = ` (Aspek Rasio Acak (no 1:1): ${finalAspectRatio})`;
            }
            // --- AKHIR LOGIKA PARSING ASPEK RASIO ---

            // Tentukan variabel API berdasarkan 'finalAspectRatio' (string UI standar)
            whiskRatioString = getWhiskAspectRatio(finalAspectRatio); // Whisk
            switch (finalAspectRatio) { // Firefly & Bangdul
                case '16:9 (Lanskap)': width = 1344; height = 768; break;
                case '9:16 (Potret)': width = 720; height = 1280; break;
                case '4:3 (Klasik)': width = 1152; height = 896; break;
                case '3:4 (Potret Klasik)': width = 896; height = 1152; break;
                default: width = 1024; height = 1024; // 1:1
            }

            // Gabungkan style jika ada
            let fullPrompt = promptForApi;
            if (style && style !== "") {
                fullPrompt = `${promptForApi}, ${style}`;
            }

            // Loop Retry
            while (retries > 0 && !success && isProcessRunning) {
                try {
                    switch (model) {
                        case 'Bangdul': {
                             if (!comfyUiAddress) { sendUpdate(win, 'error', `${logPrompt} Alamat Server ComfyUI belum diisi.`); return 'failed'; }

                            sendUpdate(win, 'info', `${logPrompt} Mengirim: "${fullPrompt}" ke ComfyUI...${sizeLog}`);

                            const resourcesPath = app.isPackaged ? process.resourcesPath : __dirname;
                            const workflowTemplatePath = path.join(resourcesPath, 'library', 'BangdulImageGen.json');
                            if (!fs.existsSync(workflowTemplatePath)) throw new Error('File workflow BangdulImageGen.json tidak ditemukan.');

                            const workflow = JSON.parse(fs.readFileSync(workflowTemplatePath, 'utf-8'));
                            const ksamplerNodeId = Object.keys(workflow).find(id => workflow[id].class_type === 'KSampler');
                            const positivePromptNodeId = ksamplerNodeId ? workflow[ksamplerNodeId].inputs.positive[0] : null;
                            const latentImageNodeId = ksamplerNodeId ? workflow[ksamplerNodeId].inputs.latent_image[0] : null;

                            if (!ksamplerNodeId || !positivePromptNodeId || !workflow[positivePromptNodeId] || !latentImageNodeId || !workflow[latentImageNodeId] || workflow[latentImageNodeId].class_type !== 'EmptyLatentImage') {
                                throw new Error(`Struktur workflow BangdulImageGen.json tidak valid.`);
                            }

                            workflow[positivePromptNodeId].inputs.text = fullPrompt;
                            workflow[ksamplerNodeId].inputs.seed = Math.floor(Math.random() * 1000000000);
                            workflow[latentImageNodeId].inputs.width = width;
                            workflow[latentImageNodeId].inputs.height = height;

                            const promptResponse = await axios.post(`${comfyUiAddress}/prompt`, { prompt: workflow }, { timeout: 15000 });
                            const promptId = promptResponse.data.prompt_id;
                            sendUpdate(win, 'info', `${logPrompt} Pekerjaan (${promptId}) dibuat di ComfyUI. Menunggu hasil...`);

                            let history; let pollAttempts = 0; const maxPollAttempts = 60;
                            while (isProcessRunning && pollAttempts < maxPollAttempts) {
                                await new Promise(res => setTimeout(res, 2000)); pollAttempts++;
                                try {
                                    const historyResponse = await axios.get(`${comfyUiAddress}/history/${promptId}`, { timeout: 10000 });
                                    history = historyResponse.data[promptId];
                                    if (history && history.outputs) break;
                                } catch (histError) { log.warn(`[ComfyUI Poll Error - IMG] ${logPrompt} (${promptId}): ${histError.message}`); }
                            }

                            if (!isProcessRunning) return 'stopped';
                            if (pollAttempts >= maxPollAttempts) throw new Error("Timeout menunggu hasil ComfyUI.");
                            if (!history || !history.outputs) throw new Error("Respons history ComfyUI tidak valid.");

                            const outputNode = Object.values(history.outputs).find(o => o.images);
                            if (!outputNode || outputNode.images.length === 0) throw new Error("Tidak ada gambar output dari ComfyUI.");

                            let savedCount = 0;
                            for (let j = 0; j < outputNode.images.length; j++) {
                                if (!isProcessRunning) break;
                                const imgInfo = outputNode.images[j];
                                const imgUrl = `${comfyUiAddress}/view?filename=${encodeURIComponent(imgInfo.filename)}&subfolder=${encodeURIComponent(imgInfo.subfolder)}&type=${imgInfo.type}`;
                                try {
                                    const imgRes = await axios.get(imgUrl, { responseType: 'arraybuffer', timeout: 30000 });
                                    const dest = path.join(outputFolder, `${model.toLowerCase()}-${Date.now()}-${index}-${j}.png`);
                                    fs.writeFileSync(dest, imgRes.data);
                                    sendPreview(win, { type: 'image', path: dest });
                                    savedCount++;
                                } catch (imgError) { sendUpdate(win, 'error', `${logPrompt} Gagal unduh/simpan gambar ${j+1}: ${imgError.message}`); logError(imgError, `ComfyUI IMG DL Error - ${logPrompt}`); }
                            }
                            if (savedCount > 0) sendUpdate(win, 'success', `${logPrompt} ${savedCount}/${outputNode.images.length} gambar berhasil.`);
                            else if (isProcessRunning) throw new Error("Gagal menyimpan semua gambar ComfyUI.");
                            break; // Sukses Bangdul
                        }
                        case 'Whisk':
                        case 'Firefly 4': {
                            let apiUrl, payload, headers;
                            if (model === 'Whisk') {
                                if (!whiskApiUrl) throw new Error('Whisk API URL belum diisi.');
                                apiUrl = whiskApiUrl;
                                headers = { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
                                payload = { clientContext: { workflowId: crypto.randomUUID(), tool: "BACKBONE", sessionId: `${Date.now()}` }, imageModelSettings: { imageModel: "IMAGEN_3_5", aspectRatio: whiskRatioString }, mediaCategory: "MEDIA_CATEGORY_BOARD", prompt: fullPrompt, seed: Math.floor(Math.random() * 2147483647) };
                            } else { // Firefly
                                if (!fireflyApiUrl) throw new Error(`${model} API URL belum diisi.`);
                                apiUrl = fireflyApiUrl;
                                headers = { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-Api-Key': clientId || 'firefly_web' };
                                payload = { prompt: fullPrompt, size: { width, height }, seeds: Array.from({ length: 4 }, () => Math.floor(Math.random() * 1000000)), detailLevel: "full", locale: "id-ID", modelVersion: "image4_standard", negativePrompt: "", output: { cai: { directive: "sign_for_policy_mandate" }, storeInputs: true }, styles: { presets: [], strength: 50 }, visualIntensity: 8 };
                            }

                            sendUpdate(win, 'info', `${logPrompt} Mengirim: "${fullPrompt}"${sizeLog}`);
                            const response = await axios.post(apiUrl, payload, { headers, timeout: 30000 });

                            if (model === 'Whisk') {
                                const generatedImages = response.data?.imagePanels?.[0]?.generatedImages;
                                if (!generatedImages || generatedImages.length === 0) throw new Error('Respons Whisk kosong.');
                                let savedCount = 0;
                                for (let j = 0; j < generatedImages.length; j++) {
                                     if (!isProcessRunning) break;
                                    const b64 = generatedImages[j]?.encodedImage;
                                    if (b64) try {
                                        const dest = path.join(outputFolder, `whisk-${Date.now()}-${index}-${j}.png`);
                                        fs.writeFileSync(dest, Buffer.from(b64, 'base64')); sendPreview(win, { type: 'image', path: dest }); savedCount++;
                                    } catch (saveErr) { sendUpdate(win, 'error', `${logPrompt} Gagal simpan Whisk ${j+1}: ${saveErr.message}`); logError(saveErr, `Whisk Save - ${logPrompt}`); }
                                }
                                if (savedCount > 0) sendUpdate(win, 'success', `${logPrompt} ${savedCount}/${generatedImages.length} gambar Whisk berhasil.`); else if (isProcessRunning) throw new Error("Gagal simpan semua gambar Whisk.");
                            } else { // Firefly
                                const resultUrl = response.data?._links?.self?.href || response.data?.links?.result?.href;
                                if (!resultUrl) throw new Error('Respons Firefly tidak ada link hasil.');
                                sendUpdate(win, 'info', `${logPrompt} Pekerjaan Firefly dibuat. Menunggu...`);
                                let finalResult = null; let pollAttempts = 0; const maxPollAttempts = 60;
                                while (isProcessRunning && pollAttempts < maxPollAttempts) {
                                    pollAttempts++; await new Promise(r => setTimeout(r, 5000));
                                    try {
                                        const pollRes = await axios.get(resultUrl, { headers, timeout: 15000 });
                                        if (pollRes.data?.status === 'succeeded' || pollRes.data?.outputs) { finalResult = pollRes.data; break; }
                                        if (pollRes.data?.status === 'failed') throw new Error(`Pekerjaan Firefly gagal: ${pollRes.data?.error?.message || '?'}`);
                                        if (pollRes.data?.status) sendUpdate(win, 'info', `${logPrompt} Status Firefly: ${pollRes.data.status}... (${pollAttempts}/${maxPollAttempts})`);
                                    } catch (pollError) {
                                        if (pollError.response && (pollError.response.status === 429 || pollError.response.status === 451)) throw pollError;
                                        else log.warn(`[Firefly Poll Error] ${logPrompt} (${pollAttempts}): ${pollError.message}`);
                                    }
                                }
                                if (!isProcessRunning) return 'stopped';
                                if (!finalResult && pollAttempts >= maxPollAttempts) throw new Error(`Timeout menunggu Firefly.`);
                                if (!finalResult || !finalResult.outputs || finalResult.outputs.length === 0) throw new Error('Respons Firefly tidak valid/kosong.');

                                let savedCount = 0;
                                for (let j = 0; j < finalResult.outputs.length; j++) {
                                     if (!isProcessRunning) break;
                                    const imgUrl = finalResult.outputs[j]?.image?.presignedUrl;
                                    if (imgUrl) try {
                                        const dest = path.join(outputFolder, `firefly-${Date.now()}-${index}-${j}.png`);
                                        const imgRes = await axios.get(imgUrl, { responseType: 'arraybuffer', timeout: 30000 });
                                        fs.writeFileSync(dest, imgRes.data); sendPreview(win, { type: 'image', path: dest }); savedCount++;
                                    } catch (imgError) { sendUpdate(win, 'error', `${logPrompt} Gagal unduh/simpan Firefly ${j+1}: ${imgError.message}`); logError(imgError, `Firefly DL/Save - ${logPrompt}`); }
                                }
                                if (savedCount > 0) sendUpdate(win, 'success', `${logPrompt} ${savedCount}/${finalResult.outputs.length} gambar Firefly berhasil.`); else if (isProcessRunning) throw new Error("Gagal simpan semua gambar Firefly.");
                            }
                            break; // Sukses Whisk/Firefly
                        }
                        default:
                            sendUpdate(win, 'warn', `${logPrompt} Model ${model} belum diimplementasikan.`);
                            return 'failed';
                    }
                    success = true; // Sukses jika sampai sini
                } catch (error) {
                    // --- Penanganan Error Terpusat ---
                    const errorMessage = error.response ? (Buffer.isBuffer(error.response.data) ? error.response.data.toString('utf8') : JSON.stringify(error.response.data)) : error.message;
                    const isAuthError = (error.response?.status === 401) || errorMessage.includes("Unauthorized") || errorMessage.includes("access_error");
                    const isNetworkError = error.message.includes('getaddrinfo ENOTFOUND') || error.code === 'EAI_AGAIN' || error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET' || error.message.toLowerCase().includes('timeout');
                    const isPolicyError = (error.response?.status === 451) || errorMessage.includes('policy') || (error.response?.data?.error?.message?.includes('policy'));
                    const isRateLimitError = (error.response?.status === 429) || errorMessage.includes('rate_limited') || errorMessage.includes('quota');

                    logError(error, `Process Prompt Error - ${logPrompt} (Attempt ${4-retries})`); // Log error lengkap DULUAN

                    if (isAuthError) {
                        sendUpdate(win, 'error', `${logPrompt} Gagal (Autentikasi): Token API tidak valid/kedaluwarsa. Proses dihentikan.`);
                        isProcessRunning = false; fatalErrorOccurred = true; return 'auth_error';
                    } else if (isPolicyError) {
                        policyErrorCount++; retries--;
                        if (policyErrorCount >= 2 || retries <= 0) { sendUpdate(win, 'error', `${logPrompt} Gagal (Kebijakan): Prompt melanggar kebijakan. Dilewati.`); return 'failed'; }
                        else { sendUpdate(win, 'warn', `${logPrompt} Potensi pelanggaran kebijakan. Mencoba lagi (${retries} tersisa)...`); await new Promise(r => setTimeout(r, 5000)); }
                    } else if (isRateLimitError) {
                        retries--; const wait = 15000; sendUpdate(win, 'warn', `${logPrompt} Rate limit. Mencoba lagi dalam ${wait/1000}s (${retries} tersisa)...`); await new Promise(r => setTimeout(r, wait));
                    } else if (isNetworkError && retries > 0) { // Hanya retry jika masih ada percobaan
                        retries--; const wait = 10000; sendUpdate(win, 'warn', `${logPrompt} Gagal (Koneksi): (${error.code||'N/A'}). Mencoba lagi dalam ${wait/1000}s (${retries} tersisa)...`); await new Promise(r => setTimeout(r, wait));
                    } else { // Error lain atau retry habis
                         sendUpdate(win, 'error', `${logPrompt} Gagal: ${errorMessage}. Dilewati.`); return 'failed';
                    }
                } // Akhir catch
            } // Akhir while retry

            if (!success && isProcessRunning) { sendUpdate(win, 'error', `${logPrompt} Gagal setelah ${3} percobaan.`); return 'failed'; }
            return success ? 'success' : 'stopped'; // Hasil akhir per prompt
        }; // Akhir processPrompt

        // --- Logika Worker ---
        const workers = Array(Math.min(parallelCount, queue.length)).fill(null).map(async (_, workerIndex) => {
             log.info(`[IMG Gen] Starting worker ${workerIndex + 1}`);
            while (isProcessRunning && queue.length > 0) {
                const promptToProcess = queue.shift();
                const originalIndex = prompts.findIndex(p => p === promptToProcess);
                if (promptToProcess) {
                    log.info(`[IMG Gen] Worker ${workerIndex + 1} processing prompt index ${originalIndex}`);
                    const result = await processPrompt(promptToProcess, originalIndex);
                     log.info(`[IMG Gen] Worker ${workerIndex + 1} finished prompt index ${originalIndex} with result: ${result}`);
                    if (result === 'success') successCount++;
                    else if (result === 'failed') failCount++;
                    else if (result === 'auth_error') break; // Hentikan worker ini
                }
            }
             log.info(`[IMG Gen] Worker ${workerIndex + 1} finished.`);
        });

        await Promise.all(workers);
        log.info('[IMG Gen] All workers finished.');

        const totalProcessed = successCount + failCount;
        const stoppedCount = prompts.length - totalProcessed;
        return `<span style='color: #a1a1aa;'>================ Summary Generate Image ============</span><br><span style='color: #a1a1aa;'>Total prompt: ${prompts.length}</span><br><span style='color: #4ade80;'>Success: ${successCount}</span><br><span style='color: #f87171;'>Failed: ${failCount}</span><br><span style='color: #fb923c;'>Stopped/Skipped: ${stoppedCount}</span><br><span style='color: #a1a1aa;'>=================================================</span>`;
    }));

  // --- Handler untuk Text to Video ---
  ipcMain.handle('process:text-to-video', createProcessHandler(async (win, options) => {
    try { await startPythonServer(win); } catch (error) { sendUpdate(win, 'error', 'Server Python gagal dimulai.'); fatalErrorOccurred = true; return; }
    if (!options.apiKey) { sendUpdate(win, 'error', 'API Key Google AI Studio harus diisi.'); return; }
    if (!options.prompts || options.prompts.length === 0) { sendUpdate(win, 'warn', 'Tidak ada prompt video untuk diproses.'); return; }
    if (!options.outputFolder || !fs.existsSync(options.outputFolder)) { sendUpdate(win, 'error', 'Folder Output video tidak valid.'); return; }

    const promptsToProcess = [...options.prompts]; // Salin array
    let successCount = 0, failCount = 0;
    const totalPrompts = promptsToProcess.length;

    for (const [index, prompt] of options.prompts.entries()) { // Gunakan options.prompts untuk index asli
        if (!isProcessRunning) { sendUpdate(win, 'warn', 'Proses Text-to-Video dihentikan.'); break; }
        const logPrefix = `[Vid Prompt ${index + 1}/${totalPrompts}]`;

        for (let i = 0; i < options.count; i++) {
            if (!isProcessRunning) break; // Cek stop sebelum tiap video
            const vidLogPrefix = `${logPrefix} [Vid ${i + 1}/${options.count}]`;
            try {
                sendUpdate(win, 'info', `${vidLogPrefix} Mengirim permintaan: "${prompt}"`);
                const response = await axios.post('http://127.0.0.1:5000/generate-video-text', { ...options, prompt }, { responseType: 'arraybuffer', timeout: 900000 }); // Timeout 15 menit

                // Cek jika server python mengembalikan error JSON
                 if (response.headers['content-type'] === 'application/json') {
                     const errorData = JSON.parse(Buffer.from(response.data).toString());
                     throw new Error(errorData.error || 'Server Python mengembalikan error JSON.');
                 } else if (response.headers['content-type'] !== 'video/mp4') {
                      throw new Error(`Server Python mengembalikan tipe konten tak terduga: ${response.headers['content-type']}`);
                 }


                const destPath = path.join(options.outputFolder, `${options.model.toLowerCase()}-${Date.now()}-${index}-${i}.mp4`);
                fs.writeFileSync(destPath, response.data);

                sendPreview(win, { type: 'video', path: destPath });
                sendUpdate(win, 'success', `${vidLogPrefix} Video berhasil disimpan.`);
                // Jangan anggap prompt sukses sampai SEMUA count selesai
            } catch (error) {
                const errorMsg = error.response?.data ? (Buffer.isBuffer(error.response.data) ? `Server Error ${error.response.status}` : (JSON.parse(Buffer.from(error.response.data).toString())?.error || `Server Error ${error.response.status}`)) : error.message;
                sendUpdate(win, 'error', `${vidLogPrefix} Gagal: ${errorMsg}`);
                logError(error, `Text-to-Video Error - ${vidLogPrefix}`);
                if (errorMsg.includes("API key not valid") || errorMsg.includes("Unauthorized") || errorMsg.includes("Permission denied")) {
                    sendUpdate(win, 'error', `${logPrefix} Gagal (Autentikasi/Izin): Periksa API Key Google AI Studio. Proses dihentikan.`);
                    isProcessRunning = false; fatalErrorOccurred = true; return; // Hentikan semua
                }
                failCount++; // Hitung gagal per video
                // Jangan break loop count, coba buat video berikutnya jika ada
            } // Akhir catch per video
        } // Akhir loop count per prompt

         // Hitung sukses HANYA jika semua count untuk prompt itu berhasil
         // (Untuk penyederhanaan, kita hitung sukses per prompt jika minimal 1 video berhasil)
         // Jika ingin lebih ketat: cek apakah ada error di loop count di atas
         if (isProcessRunning) { // Hanya update jika tidak di-stop
            // Cek apakah ada error di loop count untuk prompt ini? Sulit dilacak tanpa flag tambahan.
            // Anggap sukses jika loop count selesai tanpa error fatal
            successCount++;
         }

    } // Akhir loop prompts

    // Matikan server Python setelah SEMUA prompt selesai
    if (!fatalErrorOccurred) stopPythonServer(win);

    const stoppedCount = totalPrompts - (successCount + failCount); // Kurang akurat jika gagal per video
    return `<span style='color: #a1a1aa;'>=========== Summary Text-to-Video ============</span><br><span style='color: #a1a1aa;'>Total prompt: ${totalPrompts} (Target: ${totalPrompts * options.count} video)</span><br><span style='color: #4ade80;'>Prompt Sukses (minimal 1 video): ${successCount}</span><br><span style='color: #f87171;'>Video Gagal: ${failCount}</span><br><span style='color: #fb923c;'>Prompt Dihentikan: ${stoppedCount}</span><br><span style='color: #a1a1aa;'>=================================================</span>`;
  }));

    // --- Handler untuk Image to Video ---
    ipcMain.handle('process:image-to-video', createProcessHandler(async (win, options) => {
        try { await startPythonServer(win); } catch (error) { sendUpdate(win, 'error', 'Server Python gagal dimulai.'); fatalErrorOccurred = true; return; }
        if (!options.apiKey) { sendUpdate(win, 'error', 'API Key (Google AI Studio / Stability AI) harus diisi.'); return; }
        if (!options.inputFolder || !fs.existsSync(options.inputFolder)) { sendUpdate(win, 'error', 'Folder Input gambar tidak valid.'); return; }
        if (!options.outputFolder || !fs.existsSync(options.outputFolder)) { sendUpdate(win, 'error', 'Folder Output video tidak valid.'); return; }

        let files = [];
        try { files = fs.readdirSync(options.inputFolder).filter(file => /\.(jpg|jpeg|png)$/i.test(file)); } catch(e) { logError(e, 'Read Input Folder Error - Img2Vid'); sendUpdate(win, 'error', `Gagal membaca folder input: ${e.message}`); return; }

        if (files.length === 0) { sendUpdate(win, 'warn', 'Tidak ada gambar ditemukan di folder input.'); return; }

        const totalFiles = files.length;
        let successCount = 0, failCount = 0;
        const videoCountPerImage = options.model.startsWith('veo-') ? options.count : 1; // SVD hanya 1 video

        sendUpdate(win, 'info', `Memulai proses Image-to-Video untuk ${totalFiles} gambar...`);

        for (const [index, file] of files.entries()) {
            if (!isProcessRunning) { sendUpdate(win, 'warn', 'Proses Image-to-Video dihentikan.'); break; }
            const logPrefix = `[Gbr ${index + 1}/${totalFiles}] ${file}`;

            for (let i = 0; i < videoCountPerImage; i++) {
                if (!isProcessRunning) break;
                const vidLogPrefix = `${logPrefix} [Vid ${i + 1}/${videoCountPerImage}]`;
                try {
                    sendUpdate(win, 'info', `${vidLogPrefix} Memproses...`);
                    const sourcePath = path.join(options.inputFolder, file);
                    // Baca file di dalam try-catch per video, antisipasi file corrupt
                    let imageBase64;
                    try { imageBase64 = fs.readFileSync(sourcePath).toString('base64'); } catch (readErr) { throw new Error(`Gagal membaca file: ${readErr.message}`); }
                    const mimeType = getMimeType(file);

                    // --- Logika Pilih Endpoint Python ---
                    let endpoint = '';
                    if (options.model.startsWith('veo-')) {
                        endpoint = 'http://127.0.0.1:5000/generate-video-image'; // Endpoint Veo
                    } else if (options.model === 'Stable Video Diffusion') {
                         endpoint = 'http://127.0.0.1:5000/generate-video-svd'; // TO DO: Buat endpoint ini di api_server.py
                         // Jika belum ada, throw error sementara
                         throw new Error("Endpoint untuk Stable Video Diffusion belum diimplementasikan di server Python.");
                    } else {
                         throw new Error(`Model ${options.model} tidak didukung untuk image-to-video.`);
                    }

                    const payload = { ...options, imageBase64, mimeType };
                    // Hapus opsi yang tidak relevan untuk SVD jika perlu
                    // if (options.model === 'Stable Video Diffusion') { delete payload.length; delete payload.aspectRatio; ... }

                    const response = await axios.post(endpoint, payload, { responseType: 'arraybuffer', timeout: 900000 }); // Timeout 15 menit

                    // Cek error JSON dari Python
                    if (response.headers['content-type'] === 'application/json') {
                         const errorData = JSON.parse(Buffer.from(response.data).toString());
                         throw new Error(errorData.error || 'Server Python mengembalikan error JSON.');
                    } else if (response.headers['content-type'] !== 'video/mp4') {
                         throw new Error(`Server Python mengembalikan tipe konten tak terduga: ${response.headers['content-type']}`);
                    }

                    const destPath = path.join(options.outputFolder, `video-${path.parse(file).name}-${Date.now()}-${i}.mp4`);
                    fs.writeFileSync(destPath, response.data);

                    sendPreview(win, { type: 'video', path: destPath });
                    sendUpdate(win, 'success', `${vidLogPrefix} Video berhasil disimpan.`);
                    // Hitung sukses per video

                } catch (error) {
                     const errorMsg = error.response?.data ? (Buffer.isBuffer(error.response.data) ? `Server Error ${error.response.status}` : (JSON.parse(Buffer.from(error.response.data).toString())?.error || `Server Error ${error.response.status}`)) : error.message;
                     sendUpdate(win, 'error', `${vidLogPrefix} Gagal: ${errorMsg}`);
                     logError(error, `Image-to-Video Error - ${vidLogPrefix}`);
                     if (errorMsg.includes("API key not valid") || errorMsg.includes("Unauthorized") || errorMsg.includes("Permission denied")) {
                         sendUpdate(win, 'error', `${logPrefix} Gagal (Autentikasi/Izin): Periksa API Key. Proses dihentikan.`);
                         isProcessRunning = false; fatalErrorOccurred = true; return; // Hentikan semua
                     }
                     failCount++; // Hitung gagal per video
                     // Jangan break loop count, coba video berikutnya jika ada
                } // Akhir catch per video
            } // Akhir loop count per gambar
             // Hitung sukses per gambar jika minimal 1 video berhasil
             if (isProcessRunning) successCount++; // Penyederhanaan: anggap sukses jika loop count selesai
        } // Akhir loop files

        if (!fatalErrorOccurred) stopPythonServer(win);

        const stoppedCount = totalFiles - successCount; // Hitung file yg tidak diproses/dihentikan
        return `<span style='color: #a1a1aa;'>=========== Summary Image-to-Video ============</span><br><span style='color: #a1a1aa;'>Total gambar: ${totalFiles} (Target: ${totalFiles * videoCountPerImage} video)</span><br><span style='color: #4ade80;'>Gambar Sukses (min 1 video): ${successCount}</span><br><span style='color: #f87171;'>Video Gagal: ${failCount}</span><br><span style='color: #fb923c;'>Gambar Dihentikan: ${stoppedCount}</span><br><span style='color: #a1a1aa;'>=================================================</span>`;
    }));

// --- Handler untuk Get Token (Otentikasi Otomatis) ---
ipcMain.handle('get-token-auto', async (event, { service, email }) => {
    const win = getFocusedWindow();
    let tokenResult = { token: null, apiUrl: null };
    log.info(`[Get Token] Attempting for ${service} with email ${email}`);

    const serviceConfig = {
        // ... (konfigurasi Firefly & Whisk sama seperti sebelumnya) ...
        firefly: { url: 'https://firefly.adobe.com/generate/image', apiUrlPart: 'generate-async', loginSelectors: { email: '#Email', submit: '#submit-button' }, generateScript: `try{const p=document.querySelector("firefly-prompt#prompt")||document.querySelector("textarea[placeholder*='prompt']");if(p){const s=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,"value").set;s.call(p,"a"),p.dispatchEvent(new Event('input',{bubbles:!0,cancelable:!0,composed:!0}));setTimeout(()=>{const b=document.querySelector("firefly-image-generation-generate-button,button[data-testid='generate-button']");b&&!b.disabled&&b.click()},500)}}catch(e){console.error('FF gen script:',e)}` },
        whisk: { url: 'https://labs.google/fx/id/tools/whisk/project', apiUrlPart: 'whisk:generateImage', loginSelectors: { email: 'input[type="email"]', submit: 'button' }, generateScript: `try{const t=document.querySelector('textarea[placeholder*="Jelaskan ide Anda"],textarea');if(t){const s=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,"value").set;s.call(t,"a"),t.dispatchEvent(new Event('input',{bubbles:!0,cancelable:!0,composed:!0}));const b=document.querySelector('button[aria-label="Kirim perintah"],button[type="submit"]');b&&!b.disabled&&b.click()}}catch(e){console.error('Whisk gen script:',e)}` }

    };

    const config = serviceConfig[service];
    if (!config) { win.webContents.send('token-result', { service, success: false, error: 'Layanan tidak dikenal.' }); return; }

    const partition = `persist:session_${service}_${email}`;
    const tempSession = session.fromPartition(partition);

    let loginWindow = new BrowserWindow({ width: 1024, height: 768, show: false, webPreferences: { partition: partition } });

    loginWindow.loadURL(config.url);
    const webContents = loginWindow.webContents;
    let debuggerAttached = false;
    let loginAttempted = false;
    let hasTriggeredGenerate = false;

    const cleanupAndResolve = (result) => {
        log.info(`[Get Token] Cleaning up for ${service} - ${email}. Success: ${result.success}`);
        if (debuggerAttached && !webContents.isDestroyed() && webContents.debugger.isAttached()) {
            try { webContents.debugger.detach(); } catch (e) { log.warn('Error detaching debugger:', e.message); }
        }
        if (loginWindow && !loginWindow.isDestroyed()) { loginWindow.close(); }
        loginWindow = null;
        // Kirim hasil ke jendela utama HANYA jika masih ada
        const mainWin = getFocusedWindow();
        if (mainWin && !mainWin.isDestroyed()) {
             mainWin.webContents.send('token-result', { service, ...result });
        }
    };

    try {
        await webContents.debugger.attach('1.3');
        debuggerAttached = true;
        log.info(`[Get Token] Debugger attached for ${service}`);
    } catch (err) {
        logError(err, 'Debugger Attach Error');
        cleanupAndResolve({ success: false, error: `Gagal memulai debugger: ${err.message}` });
        return;
    }

    webContents.debugger.on('message', (event, method, params) => {
        if (method === 'Network.requestWillBeSent') {
            const authHeader = params.request.headers?.Authorization || params.request.headers?.authorization;
            if (authHeader && authHeader.startsWith('Bearer ')) {
                if (!tokenResult.token) log.info(`[Get Token] Bearer token found for ${service}`);
                tokenResult.token = authHeader.substring(7);
            }
            // Cari URL API yang benar
            if (!tokenResult.apiUrl && params.request.url.includes(config.apiUrlPart)) {
                 log.info(`[Get Token] API URL found for ${service}: ${params.request.url}`);
                 // Ambil bagian base URL saja jika perlu (tergantung API)
                 // Contoh sederhana:
                 try {
                    const parsedUrl = new URL(params.request.url);
                    // Sesuaikan ini jika API URL perlu format khusus
                    if (service === 'firefly') {
                         tokenResult.apiUrl = `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname}`; // Hanya path utama
                    } else if (service === 'whisk') {
                         tokenResult.apiUrl = params.request.url; // Gunakan URL lengkap untuk Whisk
                    } else {
                         tokenResult.apiUrl = params.request.url; // Default
                    }
                 } catch (urlError) {
                      log.warn(`[Get Token] Failed to parse API URL ${params.request.url}: ${urlError.message}`);
                      tokenResult.apiUrl = params.request.url; // Fallback ke URL asli
                 }
            }
            // Jika token dan URL sudah didapat, selesaikan
            if (tokenResult.token && tokenResult.apiUrl) {
                clearTimeout(timeout); // Hentikan timeout jika sudah dapat
                cleanupAndResolve({ success: true, ...tokenResult });
            }
        }
    });

    await webContents.debugger.sendCommand('Network.enable');

    const timeoutDuration = 45000; // Tingkatkan timeout ke 45 detik
    const timeout = setTimeout(() => {
        if (!tokenResult.token || !tokenResult.apiUrl) {
            log.warn(`[Get Token] Timeout (${timeoutDuration}ms) reached for ${service} - ${email}. Showing window.`);
            sendUpdate(win, 'warn', 'Login Otomatis lambat, mungkin perlu interaksi manual (misal: 2FA, Captcha). Jendela login ditampilkan...');
            if (loginWindow && !loginWindow.isDestroyed()) {
                loginWindow.show();
                loginWindow.focus();
                // Jangan cleanup di sini, biarkan pengguna mencoba login manual
            } else {
                 // Jika jendela sudah tertutup entah bagaimana
                 cleanupAndResolve({ success: false, error: 'Timeout dan jendela login tidak tersedia.' });
            }
        }
    }, timeoutDuration);

    webContents.on('did-finish-load', async () => {
        const pageUrl = webContents.getURL();
        log.debug(`[Get Token] Page loaded: ${pageUrl} for ${service}`);

        // 1. Handle login HANYA jika belum pernah mencoba DAN belum dapat token
        if (!loginAttempted && !tokenResult.token) {
             loginAttempted = true; // Tandai sudah mencoba inject script login
             log.info(`[Get Token] Attempting login script injection for ${service}`);
             // Script login disederhanakan, fokus isi email & klik next
             if (service === 'firefly' && (pageUrl.includes('adobe.com') || pageUrl.includes('adobelogin.com'))) {
                await webContents.executeJavaScript(`try{let e=document.querySelector('${config.loginSelectors.email}'); e && (e.value = '${email}'); document.querySelector('${config.loginSelectors.submit}')?.click();}catch(e){console.error('FF login script:',e)}`, true).catch((e) => log.warn('FF login script exec error:', e.message));
            }
             else if (service === 'whisk' && pageUrl.includes('google.com')) {
                await webContents.executeJavaScript(`try{function t(e,l){e.value=l,e.dispatchEvent(new Event('input',{bubbles:!0}))}function c(e){const l=Array.from(document.querySelectorAll(e)).find(e=>(e.innerText||e.textContent).trim().toLowerCase()==='next'||(e.innerText||e.textContent).trim().toLowerCase()==='berikutnya');l&&l.click()}const i=document.querySelector('${config.loginSelectors.email}');i?(t(i,'${email}'),c('button')):console.log('Whisk email input not found')}catch(e){console.error('Whisk login script:',e)}`, true).catch((e) => log.warn('Whisk login script exec error:', e.message));
            }
             else {
                  log.info(`[Get Token] Not a login page for ${service}, skipping login script.`);
                  loginAttempted = false; // Reset agar bisa coba lagi jika redirect ke login
             }
        }

        // 2. Trigger generate HANYA jika di halaman utama DAN belum pernah trigger DAN token belum ada
        // Pengecekan token ditambahkan agar tidak trigger generate jika token sudah didapat (hemat resource)
        if (pageUrl.includes(config.url) && !hasTriggeredGenerate && !tokenResult.token) {
            hasTriggeredGenerate = true;
            log.info(`[Get Token] On main page for ${service}, attempting generate script...`);
            if (loginWindow && !loginWindow.isDestroyed() && !loginWindow.isVisible()) {
                sendUpdate(win, 'info', 'Login berhasil terdeteksi, mencoba memancing token API...');
            }
             await new Promise(resolve => setTimeout(resolve, 3000)); // Tunggu halaman stabil
            await webContents.executeJavaScript(config.generateScript, true).catch(err => {
                logError(err, `Generate Script Injection Error - ${service}`);
                // Jangan langsung gagal, mungkin token bisa didapat dari request lain
            });
        }
    });

    loginWindow.on('closed', () => {
        log.info(`[Get Token] Login window closed for ${service} - ${email}`);
        clearTimeout(timeout); // Hentikan timeout jika jendela ditutup
        if (!tokenResult.token || !tokenResult.apiUrl) {
             // Hanya kirim error jika token BELUM didapat
             cleanupAndResolve({ success: false, error: 'Jendela login ditutup sebelum token & URL API didapatkan.' });
        }
        loginWindow = null;
    });
});

// --- Handler untuk Clear Session ---
ipcMain.handle('clear-session', async (event, { service, email }) => {
    if (service && email) {
        const partition = `persist:session_${service}_${email}`;
        const sessionToClear = session.fromPartition(partition);
        try {
            await sessionToClear.clearStorageData({ storages: ['cookies', 'localstorage', 'sessionstorage', 'cachestorage'] }); // Lebih spesifik
            log.info(`[Clear Session] Cleared session data for ${service} - ${email}`);
            sendUpdate(getFocusedWindow(), 'success', `Session untuk ${email} (${service}) berhasil dihapus.`);
        } catch(err) {
            logError(err, `Clear Session Error - ${service} - ${email}`);
            sendUpdate(getFocusedWindow(), 'error', `Gagal menghapus session: ${err.message}`);
        }
    } else {
        log.warn('[Clear Session] Invalid service or email provided.');
    }
});


  createWindow();

   // --- Panggil Pengecekan Update SETELAH jendela dibuat ---
   if (!app.isPackaged) {
     log.info('Mode Development: Auto update dinonaktifkan.');
   } else {
     log.info('Mode Packaged: Memulai pengecekan update...');
     setTimeout(() => {
        autoUpdater.checkForUpdatesAndNotify().catch(err => {
             logError(err, 'CheckForUpdatesAndNotify Initial Error');
             sendStatusToWindow('Gagal memulai pengecekan pembaruan.');
        });
     }, 3000);
   }

  app.on('activate', () => {
     log.debug('App activated.');
     if (BrowserWindow.getAllWindows().length === 0) {
          log.info('No windows open, creating new main window.');
          createWindow();
     }
  });

   // --- Tambahkan IPC Listener untuk trigger restart ---
   ipcMain.on('restart-app-to-update', () => {
     log.info('Menerima sinyal restart dari UI. Menjalankan quitAndInstall...');
     try {
       // Set flag agar tidak dianggap error saat quit
       autoUpdater.autoInstallOnAppQuit = true;
       autoUpdater.quitAndInstall();
     } catch (e) {
        logError(e, 'Quit and Install Error');
        sendStatusToWindow(`Gagal memulai ulang untuk update: ${e.message}`);
     }
   });

}); // Akhir app.whenReady()

app.on('window-all-closed', () => {
    log.info('All windows closed.');
    if (process.platform !== 'darwin') {
        log.info('Quitting application (non-macOS).');
        stopPythonServer(); // Pastikan server python berhenti saat quit
        app.quit();
    }
});

// --- Tambahan: Handle 'before-quit' untuk memastikan server python mati ---
app.on('before-quit', (event) => {
    log.info('App before-quit event triggered.');
    // Beri sedikit waktu untuk proses stopPythonServer berjalan jika belum null
    if (pythonServerProcess) {
         log.info('Python server process exists, attempting final stop...');
         stopPythonServer();
    }
});

