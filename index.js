const { app, BrowserWindow, ipcMain, dialog, protocol } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { exec, spawn } = require('child_process');
const { Buffer } = require('buffer');
const PDFDocument = require('pdfkit');
const sharp = require('sharp');

// --- BARU: Import electron-log dan electron-updater ---
const log = require('electron-log');
const { autoUpdater } = require('electron-updater');
// --- AKHIR BARU ---

// --- BARU: Konfigurasi electron-log (Sintaks v5 yang Benar) ---
// Menimpa fungsi console (log, warn, error) agar otomatis masuk ke file log
try {
    Object.assign(console, log.functions);
    log.transports.file.fileName = 'app.log'; // Menentukan nama file log
    log.info('Aplikasi dimulai...');
} catch (e) {
    console.error("Gagal menginisialisasi electron-log:", e);
}
// --- AKHIR BARU ---

// --- PERBAIKAN app.asar untuk ffmpeg ---
const originalFfmpegPath = require('ffmpeg-static');
const ffmpegPath = app.isPackaged
    ? originalFfmpegPath.replace('app.asar', 'app.asar.unpacked')
    : originalFfmpegPath;

// --- PERBAIKAN app.asar untuk exiftool ---
const { exiftool } = require('exiftool-vendored');
if (app.isPackaged) {
    // Path default-nya akan mengarah ke DALAM asar, kita harus arahkan ke LUAR
    // Kita asumsikan lokasinya relatif terhadap 'index.js' di direktori 'app.asar.unpacked'
    const unpackedPath = path.join(__dirname, '..', 'app.asar.unpacked', 'node_modules', 'exiftool-vendored', 'dist');
    if (fs.existsSync(unpackedPath)) {
        exiftool.binary = path.join(unpackedPath, process.platform === 'win32' ? 'exiftool.exe' : 'exiftool');
        log.info('Mengatur path binary exiftool ke:', exiftool.binary);
    } else {
        log.error('Folder app.asar.unpacked/exiftool tidak ditemukan!', unpackedPath);
    }
}
// --- AKHIR PERBAIKAN app.asar ---


// Impor embedder lainnya
const { embedMetadata: embedJpegMetadata } = require('./jpeg-embedder.js');
const { embedMetadata: embedPngMetadata } = require('./png-embedder.js');
const { embedMetadata: embedVideoMetadata } = require('./video-embedder.js');
const { embedMetadata: embedVectorMetadata } = require('./Vector-embedder.js');

let mainWindow;
let isProcessingCancelled = false;
let isInkscapeAvailable = false;
let isGhostscriptAvailable = false;
let canAccessTempDir = false;

// Path folder input yang dipilih, untuk digunakan oleh custom protocol
let selectedInputPath = null;

const userDataPath = app.getPath('userData');
const apiKeysPath = path.join(userDataPath, 'apiKeys.json');
const settingsPath = path.join(userDataPath, 'settings.json');

const SUPPORTED_EXTENSIONS = ['.jpeg', '.jpg', '.png', '.mp4', '.svg', '.ai', '.eps'];

const gsExecutable = process.platform === 'win32' ? 'gswin64c' : 'gs';

// --- Daftar Model Gratis (Percobaan Terakhir) ---
// Kita kembali ke model v1beta yang sebelumnya mengembalikan 429 (Rate Limit)
// Ini adalah satu-satunya model yang terbukti "ada"
const FREE_MODELS_TO_TEST = [
    'gemini-2.0-flash-lite',
    'gemini-2.0-flash-001',
    'gemini-2.5-flash',
    'gemini-2.5-flash-preview-09-2025',
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash-lite-preview-09-2025',
];

// --- Fungsi Helper untuk Menjalankan Perintah Eksternal ---
function runExternalCommand(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const spawnOptions = { ...options, stdio: ['ignore', 'pipe', 'pipe'] };
        const process = spawn(command, args, spawnOptions);
        const chunks = [];
        let stderrOutput = '';

        if (spawnOptions.stdio[1] === 'pipe') {
            process.stdout.on('data', (chunk) => chunks.push(chunk));
        }
        process.stderr.on('data', (data) => {
            const stderrString = data.toString();
            stderrOutput += stderrString;
            log.error(`[${command} STDERR]: ${stderrString.trim()}`);
        });

        process.on('close', (code) => {
            if (stderrOutput.trim()) {
                sendLog(`Output ${command} stderr: ${stderrOutput.trim()}`, 'info-blue');
            }
            if (code !== 0) {
                log.error(`External command "${command}" Stderr (on close): ${stderrOutput}`);
                return reject(new Error(`Perintah "${command}" gagal: ${stderrOutput.trim() || `exit code ${code}`}`));
            }
             resolve(spawnOptions.stdio[1] === 'pipe' ? Buffer.concat(chunks) : Buffer.alloc(0));
        });

        process.on('error', (err) => {
            const notFoundError = (process.platform === 'win32' && err.code === 'ENOENT') || err.message.includes('ENOENT');
            if (notFoundError) {
                 reject(new Error(`Perintah "${command}" tidak ditemukan. Pastikan sudah terinstal dan ada di PATH.`));
            } else {
                reject(new Error(`Gagal memulai "${command}": ${err.message}`));
            }
        });
    });
}

// --- Fungsi Pengecekan (Inkscape, Ghostscript, TempDir) ---
async function checkInkscape() {
    try {
        await runExternalCommand('inkscape', ['--version'], { stdio: 'ignore' });
        isInkscapeAvailable = true;
        sendLog('Inkscape ditemukan. Analisis file SVG diaktifkan.', 'success');
    } catch (error) {
        isInkscapeAvailable = false;
        sendLog('Inkscape tidak ditemukan di PATH sistem.', 'warning');
        sendLog('Analisis AI untuk file SVG tidak akan berfungsi.', 'warning');
        log.warn("Inkscape check failed:", error.message);
    }
}

async function checkGhostscript() {
    try {
        await runExternalCommand(gsExecutable, ['--version'], { stdio: 'ignore' });
        isGhostscriptAvailable = true;
        sendLog('Ghostscript ditemukan. Analisis file AI dan EPS diaktifkan.', 'success');
    } catch (error) {
        isGhostscriptAvailable = false;
        sendLog('Ghostscript tidak ditemukan di PATH sistem.', 'warning');
        sendLog('Untuk menganalisis file AI dan EPS, silakan instal Ghostscript dan tambahkan ke environment variable PATH Anda.', 'warning');
        sendLog('Metadata default (nama file) akan digunakan untuk AI/EPS.', 'warning');
        log.warn("Ghostscript check failed:", error.message);
    }
}

async function checkTempDirPermissions() {
    const testFileName = `temp_permission_test_${crypto.randomBytes(4).toString('hex')}.txt`;
    const testFilePath = path.join(os.tmpdir(), testFileName);
    try {
        await fs.promises.writeFile(testFilePath, 'test');
        await fs.promises.readFile(testFilePath);
        await fs.promises.unlink(testFilePath);
        canAccessTempDir = true;
        sendLog(`Akses tulis/baca ke direktori temporary (${os.tmpdir()}) berhasil.`, 'success');
    } catch (error) {
        canAccessTempDir = false;
        sendLog(`Gagal mengakses direktori temporary (${os.tmpdir()}): ${error.message}`, 'error');
        sendLog('Rasterisasi vektor mungkin gagal karena masalah perizinan.', 'error');
        log.error("Temp directory access failed:", error);
    }
}


function createWindow() {
    mainWindow = new BrowserWindow({
        width: 800, // Perlebar window untuk 3 kolom
        height: 970,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
        resizable: false,
        maximizable: true,
    });
    mainWindow.setMenu(null); // sembunyikan panel
    mainWindow.loadFile('index.html');
    // mainWindow.webContents.openDevTools();
}


app.whenReady().then(async () => {
    
    // --- BARU: Buat folder cache thumbnail ---
    const cacheDir = path.join(os.tmpdir(), 'bangdull-metadata-cache');
    if (!fs.existsSync(cacheDir)) {
        fs.mkdirSync(cacheDir, { recursive: true });
    }
    // --- AKHIR BARU ---

    // --- PENAMBAHAN: Daftarkan custom protocol ---
    protocol.registerFileProtocol('safe-file', (request, callback) => {
        // Ambil path file dari URL (setelah 'safe-file://')
        // Ganti %20 dengan spasi, dll. dan hapus query string jika ada
        const urlPath = decodeURI(request.url.split('?')[0].substr('safe-file://'.length));
        // Gunakan path.win32.normalize untuk memastikan logika Windows (backslash)
        const filePath = path.win32.normalize(urlPath); 

        // --- PENTING: Validasi Keamanan ---
        // --- PERBAIKAN: Gunakan path.relative untuk perbandingan yang lebih kuat ---
        
        if (selectedInputPath) {
            // Normalisasikan selectedInputPath juga, untuk berjaga-jaga
            const normalizedSelectedPath = path.win32.normalize(selectedInputPath);
            
            // Dapatkan path relatif
            const relativePath = path.relative(normalizedSelectedPath, filePath);

            // Jika path relatif *tidak* dimulai dengan '..' (artinya tidak keluar folder)
            // dan *bukan* path absolut (untuk keamanan tambahan), maka izinkan.
            if (!relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
                
                const fileExt = path.extname(filePath).toLowerCase();

                // --- LOGIKA BARU UNTUK VIDEO ---
                if (fileExt === '.mp4') {
                    // Buat nama file cache yang unik berdasarkan hash dari path
                    const hash = crypto.createHash('md5').update(filePath).digest('hex');
                    const thumbFilename = `${path.basename(filePath, '.mp4')}-${hash}.jpg`;
                    const thumbPath = path.join(cacheDir, thumbFilename);

                    // 1. Cek apakah thumbnail sudah ada di cache
                    if (fs.existsSync(thumbPath)) {
                        // log.info(`[Cache HIT]: Menggunakan ${thumbFilename}`);
                        return callback({ path: thumbPath });
                    }

                    // 2. Jika tidak ada, buat thumbnail
                    // log.info(`[Cache MISS]: Membuat thumbnail untuk ${path.basename(filePath)}...`);
                    const ffmpegArgs = [
                        '-i', filePath,      // Input video
                        '-ss', '00:00:01.000', // Ambil frame di 1 detik
                        '-vframes', '1',     // Hanya 1 frame
                        '-vf', 'scale=256:-1', // Skala kecil (256px) untuk pratinjau
                        '-q:v', '3',         // Kualitas JPG (1-5, 3=baik)
                        '-f', 'image2',      // Format output image2
                        thumbPath            // Path output
                    ];

                    spawn(ffmpegPath, ffmpegArgs) // Gunakan path ffmpeg yang sudah di-unpacked
                        .on('close', (code) => {
                            if (code !== 0) {
                                log.error(`FFMPEG gagal membuat thumbnail (kode ${code}) untuk ${path.basename(filePath)}`);
                                callback({ error: -2 }); // -2 = FAILED
                            } else {
                                // Sukses membuat thumbnail
                                // log.info(`[Cache CREATED]: ${thumbFilename}`);
                                callback({ path: thumbPath });
                            }
                        })
                        .on('error', (err) => {
                            log.error(`FFMPEG gagal memulai untuk thumbnail: ${err.message}`);
                            callback({ error: -2 });
                        });
                    
                } else {
                    // --- LOGIKA LAMA (untuk .jpg, .png, dll) ---
                    // Jika bukan .mp4, langsung kembalikan path aslinya
                    callback({ path: filePath });
                }
                // --- AKHIR LOGIKA VIDEO ---

            } else {
                // Gagal validasi relative path
                log.error(`Akses DITOLAK (Relative Path): ${filePath}. Tidak berada di dalam ${normalizedSelectedPath}`);
                callback({ error: -3 }); // -3 = ABORTED
            }
        } else {
            // Gagal karena selectedInputPath masih null
            log.error(`Akses DITOLAK (Path Belum Siap): ${filePath}. selectedInputPath masih null.`);
            callback({ error: -3 }); // -3 = ABORTED
        }
    });
    
    createWindow();
    await checkTempDirPermissions();
    await checkInkscape();
    await checkGhostscript();

    // --- BARU: Logika Auto-Update ---
    if (app.isPackaged) {
        log.info('Aplikasi dalam mode packaged, mengecek update...');
        // Cek update saat start, dan beri tahu pengguna jika ada versi baru.
        autoUpdater.checkForUpdatesAndNotify();

        // (Opsional) Kirim log updater ke renderer
        autoUpdater.on('update-available', () => {
            sendLog('Update tersedia. Mengunduh...', 'highlight');
        });
        autoUpdater.on('update-downloaded', () => {
            sendLog('Update berhasil diunduh. Aplikasi akan di-restart untuk update.', 'success');
        });
        autoUpdater.on('error', (err) => {
            sendLog(`Error auto-updater: ${err.message}`, 'error');
        });
    } else {
        log.info('Aplikasi dalam mode development, auto-update dilewati.');
    }
    // --- AKHIR BARU ---
    
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// --- BARU: Hapus cache thumbnail saat aplikasi ditutup ---
app.on('will-quit', () => {
    const cacheDir = path.join(os.tmpdir(), 'bangdull-metadata-cache');
    try {
        if (fs.existsSync(cacheDir)) {
            log.info(`Membersihkan cache thumbnail di: ${cacheDir}`);
            // Gunakan 'rmSync' untuk menghapus folder dan isinya secara sinkron
            // 'recursive: true' menghapus semua isi di dalamnya
            // 'force: true' menghindari error jika folder tidak ada
            fs.rmSync(cacheDir, { recursive: true, force: true });
            log.info('Cache thumbnail berhasil dihapus.');
        }
    } catch (error) {
        log.error(`Gagal menghapus cache thumbnail: ${error.message}`);
    }
});
// --- AKHIR BARU ---

function sendLog(message, type = 'info') {
    // 1. Kirim ke Renderer (UI)
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('log-message', { message, type });
    }
     
    // 2. Kirim ke File Log (electron-log)
    // (Pesan juga akan muncul di console karena kita mengganti Object.assign)
     switch (type) {
         case 'error':
             log.error(message);
             break;
         case 'warning':
             log.warn(message);
             break;
         case 'success':
             log.info(`[SUCCESS] ${message}`); // Beri prefix agar jelas di file log
             break;
         case 'highlight':
             log.info(`[HIGHLIGHT] ${message}`);
             break;
         case 'info-blue':
             log.info(`[INFO-BLUE] ${message}`);
             break;
         default:
             log.info(message);
     }
}

async function fetchWithTimeoutAndRetry(url, options, timeout = 20000, retries = 3) {
    for (let i = 0; i < retries; i++) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeout);

        try {
            const response = await fetch(url, {
                ...options,
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            return response;
        } catch (error) {
            clearTimeout(timeoutId);
            const isLastAttempt = i === retries - 1;
            if (error.name === 'AbortError') {
                const msg = `Request timed out after ${timeout / 1000}s.`;
                sendLog(`${msg} ${!isLastAttempt ? 'Retrying...' : ''}`, 'warning');
            } else {
                 const msg = `Fetch attempt ${i + 1} failed: ${error.message}.`;
                 sendLog(`${msg} ${!isLastAttempt ? 'Retrying...' : ''}`, 'warning');
            }

            if (!isLastAttempt) {
                const delay = Math.pow(2, i) * 1000;
                await new Promise(resolve => setTimeout(resolve, delay));
            } else {
                throw new Error(`Failed after ${retries} attempts. Last error: ${error.message}`);
            }
        }
    }
}

// --- IPC HANDLERS ---
ipcMain.handle('select-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    // --- PERUBAHAN: Simpan path yang dipilih untuk protocol ---
    if (result.filePaths && result.filePaths.length > 0) {
        selectedInputPath = result.filePaths[0];
        // Kirim path ke renderer agar bisa membuat URL thumbnail
        mainWindow.webContents.send('input-folder-selected', selectedInputPath);
        return selectedInputPath;
    }
    return null;
});

// --- BARU: Tambahkan handler untuk mengambil versi aplikasi ---
ipcMain.handle('get-app-version', () => {
    return app.getVersion();
});
// --- AKHIR BARU ---

ipcMain.handle('get-media-previews', async (event, folderPath) => {
    sendLog(`Scanning folder for media: ${folderPath}`, 'highlight');
    try {
        const allFiles = fs.readdirSync(folderPath);
        sendLog(`DEBUG: Found ${allFiles.length} items raw: [${allFiles.slice(0, 10).join(', ')}${allFiles.length > 10 ? '...' : ''}]`, 'info-blue');

        const filteredFiles = allFiles.filter(file => {
            const ext = path.extname(file).toLowerCase();
            const isSupported = SUPPORTED_EXTENSIONS.includes(ext);
            return isSupported;
        });
        
        sendLog(`Found ${filteredFiles.length} potential media files after filtering.`, 'success');
        
        // --- PERUBAHAN: Kirim path ke renderer (jika belum) ---
        // (Ini terjadi jika path dimuat dari settings, bukan dipilih)
        if (folderPath && folderPath !== selectedInputPath) {
             selectedInputPath = folderPath;
             mainWindow.webContents.send('input-folder-selected', selectedInputPath);
        }

        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('update-total-count', filteredFiles.length);
        }

        // --- PERUBAHAN: Kirim objek dengan filename dan index ---
        const filesWithIndex = filteredFiles.map((file, index) => ({
            filename: file,
            globalIndex: index
        }));

        return { success: true, filenames: filesWithIndex }; // Kirim objek baru
    } catch (error) {
        sendLog(`CRITICAL ERROR scanning folder: ${error.message}`, 'error');
        log.error("Stack trace for scanning error:", error);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('update-total-count', 0);
        }
        return { success: false, message: error.message };
    }
});


ipcMain.handle('check-api', async (event, apiKeys, model) => {
    isProcessingCancelled = false;
    if (!apiKeys || apiKeys.length === 0) {
        sendLog('No API keys provided to check.', 'warning');
        return;
    }
    
    // Tentukan model dan VERSI API mana yang akan dicek
    // --- PERBAIKAN LOGIKA ---
    // Pengecekan gratis HANYA jika sinyal 'CHECK_FREE_MODELS' dikirim.
    const isFreeCheck = (model === 'CHECK_FREE_MODELS');
    const modelsToCheck = isFreeCheck ? FREE_MODELS_TO_TEST : [model];
    // --- PERUBAHAN: Mode gratis HARUS menggunakan v1beta ---
    const apiVersion = 'v1beta'; // (Baik 'Paid' maupun 'Free' sekarang menggunakan v1beta)

    sendLog(`Checking ${apiKeys.length} API key(s) against ${modelsToCheck.length} model(s) using API '${apiVersion}'...`, 'highlight');

    for (let i = 0; i < apiKeys.length; i++) {
        if (isProcessingCancelled) break;
        const apiKey = apiKeys[i];
        const keyIdentifier = `API Key #${i + 1}`;

        for (const modelToCheck of modelsToCheck) {
            if (isProcessingCancelled) break;
            
            try {
                // --- PERBAIKAN: Gunakan endpoint 'countTokens' untuk cek API ---
                // Ini lebih ringan dan tidak memproses gambar, menghindari error "Unable to process input image".
                const url = `https://generativelanguage.googleapis.com/${apiVersion}/models/${modelToCheck}:countTokens?key=${apiKey}`;
                
                // Payload untuk countTokens hanya perlu teks.
                const payload = {
                    contents: [{ parts: [{ text: "test" }] }]
                };

                const response = await fetchWithTimeoutAndRetry(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                }, 15000, 2);

                if (response.ok) {
                    sendLog(`${keyIdentifier} (Model: ${modelToCheck}): VALID.`, 'success');
                } else {
                    const errorData = await response.json().catch(() => ({}));
                    const errorMessage = errorData?.error?.message || `Status: ${response.status}`;
                    if (response.status === 429) {
                         sendLog(`${keyIdentifier} (Model: ${modelToCheck}): QUOTA EXCEEDED.`, 'warning');
                    } else {
                         // Error 'Unable to process...' tidak akan terjadi di sini,
                         // tapi error "Not Found" atau "Permission Denied" akan tetap tertangkap.
                         sendLog(`${keyIdentifier} (Model: ${modelToCheck}): INVALID/ERROR: ${errorMessage}`, 'error');
                    }
                }
            } catch (error) {
                sendLog(`Network error checking ${keyIdentifier} (Model: ${modelToCheck}): ${error.message}`, 'error');
            }
        }
    }
    sendLog(`API key check complete.`, 'highlight');
});

ipcMain.handle('save-keys', (event, keys) => {
    try {
        fs.writeFileSync(apiKeysPath, JSON.stringify({ keys }));
        return { success: true };
    } catch (error) {
        return { success: false, message: `Failed to save keys: ${error.message}` };
    }
});

ipcMain.handle('load-keys', () => {
    try {
        if (fs.existsSync(apiKeysPath)) {
            const data = fs.readFileSync(apiKeysPath, 'utf8');
            return { success: true, keys: JSON.parse(data).keys };
        }
        return { success: false, message: 'No saved API keys found.' };
    } catch (error) {
        return { success: false, message: `Failed to load keys: ${error.message}` };
    }
});

ipcMain.handle('delete-keys', () => {
    try {
        if (fs.existsSync(apiKeysPath)) {
            fs.unlinkSync(apiKeysPath);
        }
        return { success: true, message: 'API Keys file deleted.' };
    } catch (error) {
        return { success: false, message: `Failed to delete keys file: ${error.message}` };
    }
});

ipcMain.handle('save-settings', (event, settings) => {
    try {
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
        return { success: true };
    } catch (error) {
        return { success: false, message: `Failed to save settings: ${error.message}` };
    }
});

ipcMain.handle('load-settings', () => {
    try {
        if (fs.existsSync(settingsPath)) {
            const data = fs.readFileSync(settingsPath, 'utf8');
            return { success: true, settings: JSON.parse(data) };
        }
        return { success: false, message: 'No settings file found.' };
    } catch (error) {
        return { success: false, message: `Failed to load settings: ${error.message}` };
    }
});

ipcMain.handle('import-keys-from-txt', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        filters: [{ name: 'Text Files', extensions: ['txt'] }]
    });
    if (!result.canceled && result.filePaths.length > 0) {
        try {
            const keys = fs.readFileSync(result.filePaths[0], 'utf8');
            return { success: true, keys };
        } catch (error) {
            return { success: false, message: `Error reading file: ${error.message}` };
        }
    }
    return { success: false };
});

ipcMain.handle('export-keys-to-txt', async (event, keys) => {
    const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Save API Keys',
        defaultPath: 'api-keys.txt',
        filters: [{ name: 'Text Files', extensions: ['txt'] }]
    });
    if (!result.canceled && result.filePath) {
        try {
            fs.writeFileSync(result.filePath, keys, 'utf8');
            return { success: true, filePath: result.filePath };
        } catch (error) {
            return { success: false, message: `Error saving file: ${error.message}` };
        }
    }
    return { success: false };
});


ipcMain.handle('show-cancel-confirmation', async () => {
    const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['No', 'Yes'],
        defaultId: 0,
        title: 'Confirm Cancellation',
        message: 'Are you sure you want to stop the process?'
    });
    if (response === 1) {
        isProcessingCancelled = true;
        
        // --- PERBAIKAN: JANGAN bunuh paksa exiftool ---
        // Membunuh exiftool.end(true) akan mematikan BatchCluster,
        // mengharuskan restart aplikasi untuk menjalankan proses lagi.
        // Cukup set flag; loop yang sedang berjalan akan berhenti.
        try {
            sendLog('CANCELLED: Stop processing after this batch...', 'warning');
            // await exiftool.end(true); // <-- DIHAPUS: Ini adalah penyebab masalah "gagal terus"
        } catch (killError) {
            // (Kosong)
            sendLog(`Error during exiftool force-kill (this is usually safe to ignore): ${killError.message}`, 'warning');
        }
        // --- AKHIR PERBAIKAN ---

        return true;
    }
    return false;
});


ipcMain.on('start-processing', async (event, settings) => {
    isProcessingCancelled = false;
    mainWindow.webContents.send('processing-start');

    const totalWorkers = settings.workers; 
    sendLog(`Starting processing with up to ${totalWorkers} parallel tasks.`, 'highlight');
    
    const summary = { total: 0, success: 0, failed: 0, stopped: 0, processed: 0 };
    const allMetadata = [];

    const RateLimiter = {
        timestamps: [],
        limit: settings['rate-limit'] || 60,
        
        async wait(numRequests = 1) {
             while (true) {
                const now = Date.now();
                this.timestamps = this.timestamps.filter(ts => now - ts < 60000);
    
                if (this.timestamps.length + numRequests <= this.limit) {
                    break;
                }
    
                const oldestTimestamp = this.timestamps[0];
                const timeToWait = Math.max(100, (60000 - (now - oldestTimestamp)) + 100); 
    
                sendLog(`Rate limit approaching. Pausing for ${(timeToWait / 1000).toFixed(1)}s...`, 'info-blue');
                await new Promise(resolve => setTimeout(resolve, timeToWait));
            }
        },
    
        add(numRequests = 1) {
            const now = Date.now();
            for (let i = 0; i < numRequests; i++) {
                this.timestamps.push(now);
            }
        }
    };

    class RateLimitError extends Error {
        constructor(message) {
            super(message);
            this.name = "RateLimitError";
        }
    }
    
    class OverloadedError extends Error {
        constructor(message) {
            super(message);
            this.name = "OverloadedError";
        }
    }

    try {
        // --- PERUBAHAN: filesToProcess sekarang adalah array objek ---
        const initialFiles = fs.readdirSync(settings.inputFolder)
            .filter(file => SUPPORTED_EXTENSIONS.includes(path.extname(file).toLowerCase()));
        
        let filesToProcess = initialFiles.map((file, index) => ({
            filename: file,
            globalIndex: index
        }));
        // --- AKHIR PERUBAHAN ---
        
        summary.total = filesToProcess.length;

        if (filesToProcess.length === 0) {
            sendLog('No media files found matching supported extensions.', 'warning');
            mainWindow.webContents.send('processing-finished');
            return;
        }

        let currentApiKeyIndex = 0;
        let freeKeyUsageCount = 0; 

        while (filesToProcess.length > 0 && !isProcessingCancelled) {
             const batch = filesToProcess.splice(0, totalWorkers);
            
            // --- Jeda 5 Detik (Mode Gratis, Permintaan ke-2) ---
            const isPaidMode = settings['api-key-paid'];
            if (!isPaidMode && freeKeyUsageCount === 1) {
                sendLog(`(FREE) Jeda 5 detik setelah permintaan pertama...`, 'info-blue');
                await new Promise(resolve => setTimeout(resolve, 5000));
            }
            
            // (RateLimiter.wait() hanya untuk mode PAID)
            if (isPaidMode) {
                await RateLimiter.wait(batch.length);
            }
            
            sendLog(`Processing a batch of ${batch.length} files...`, 'info-blue');
            
            const promises = batch.map(fileObject => { // 'file' sekarang adalah 'fileObject'
                if (isPaidMode) {
                    RateLimiter.add(1);
                }
                return (async () => {
                    try {
                        // --- PERUBAHAN: Kirim status 'processing' ---
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('update-image-status', { 
                                index: fileObject.globalIndex, 
                                status: 'processing' 
                            });
                        }
                        // --- AKHIR PERUBAHAN ---

                        const keyInfo = { key: settings.apiKeys[currentApiKeyIndex], index: currentApiKeyIndex + 1 };
                        // Kirim filename ke processMediaFile
                        const result = await processMediaFile(fileObject.filename, settings, keyInfo, RateLimitError, OverloadedError); // Kirim OverloadedError
                        // Kembalikan seluruh objek (termasuk index)
                        return { file: fileObject, success: true, metadata: result.metadata };
                    } catch (error) {
                        return { file: fileObject, success: false, error }; 
                    }
                })();
            });

            const results = await Promise.all(promises);

            const failedDueToRateLimit = [];
            const failedDueToOverload = []; // --- BARU: Tangkap file yang overload

            for (const result of results) {
                // --- PERBAIKAN: HAPUS PENGECEKAN 'isProcessingCancelled' DI SINI ---
                // Kita HARUS memproses hasil batch yang sudah berjalan untuk cleanup.
                // if (isProcessingCancelled) break; // <--- BARIS INI DIHAPUS

                summary.processed++;
                if (result.success) {
                    summary.success++;
                    allMetadata.push(result.metadata);
                    // --- PERUBAHAN: Kirim status 'success' menggunakan event baru ---
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('update-image-status', { 
                            success: true, // (pertahankan untuk kompatibilitas jika diperlukan)
                            index: result.file.globalIndex,
                            status: 'success'
                        });
                    }

                    // --- FITUR BARU: Pindahkan file yang SUKSES ke folder DONE ---
                    // DIKEMBALIKAN KE VERSI SINKRON (SYNC) SESUAI PERMINTAAN
                    try {
                        const doneFolderPath = path.join(settings.inputFolder, 'DONE');
                        const oldFilePath = path.join(settings.inputFolder, result.file.filename); // Gunakan .filename
                        const newFilePath = path.join(doneFolderPath, result.file.filename); // Gunakan .filename

                        // 1. Buat folder 'DONE' jika belum ada (sinkron)
                        if (!fs.existsSync(doneFolderPath)) {
                            fs.mkdirSync(doneFolderPath, { recursive: true });
                        }

                        // 2. Pindahkan file (sinkron)
                        fs.renameSync(oldFilePath, newFilePath);
                        sendLog(`- MOVED: ${result.file.filename} -> DONE/`, 'info-blue');

                    } catch (moveError) {
                        sendLog(`- WARNING: Gagal memindahkan ${result.file.filename} ke folder DONE: ${moveError.message}`, 'warning');
                    }
                    // --- AKHIR FITUR BARU ---

                } else {
                    if (result.error instanceof RateLimitError) {
                        failedDueToRateLimit.push(result.file); // result.file adalah objek {filename, index}
                        if (isPaidMode) {
                            RateLimiter.timestamps.pop(); // Hanya hapus jika mode Paid
                        }
                    } else if (result.error instanceof OverloadedError) { // --- BARU ---
                        // Tangkap error "Overloaded" (Mode Paid)
                        failedDueToOverload.push(result.file);
                        if (isPaidMode) {
                            RateLimiter.timestamps.pop();
                        }
                    } else {
                        summary.failed++;
                        sendLog(`- FAILED for ${result.file.filename}: ${result.error.message}`, 'error'); 
                        // --- PERUBAHAN: Kirim status 'failed' menggunakan event baru ---
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('update-image-status', { 
                                success: false, // (pertahankan untuk kompatibilitas)
                                index: result.file.globalIndex,
                                status: 'failed'
                            });
                        }
                        
                        // --- PENAMBAHAN: Logika Cleanup yang Benar ---
                        try {
                            // Dapatkan path output
                            const outputFilePath = path.join(settings.outputFolder, result.file.filename);
                            
                            // Cek apakah file setengah jadi ada di folder output
                            if (fs.existsSync(outputFilePath)) {
                                // Hapus dengan retry
                                await deleteFileWithRetry(outputFilePath);
                            }
                        } catch (cleanupError) {
                            sendLog(`- WARNING: Gagal menghapus file setengah jadi (${result.file.filename}): ${cleanupError.message}`, 'warning');
                        }
                        // --- AKHIR PENAMBAHAN ---
                    }
                }
            }

            if (isProcessingCancelled) break;

            // --- Logika Pergantian Kunci API (Paid vs Free) ---

            if (isPaidMode) {
                // --- Pergantian Kunci Mode PAID (Berdasarkan RateLimitError) ---
                if (failedDueToRateLimit.length > 0) {
                    sendLog(`- (PAID) RATE LIMIT HIT with Key #${currentApiKeyIndex + 1}. Adding ${failedDueToRateLimit.length} file(s) back to queue.`, 'warning');
                    filesToProcess.unshift(...failedDueToRateLimit); 
                    summary.processed -= failedDueToRateLimit.length; 
    
                    if (settings.apiKeys.length > 1) {
                        currentApiKeyIndex = (currentApiKeyIndex + 1) % settings.apiKeys.length;
                        sendLog(`Switching to API Key #${currentApiKeyIndex + 1}.`, 'info-blue');
                        if (currentApiKeyIndex === 0) {
                             sendLog('All API keys have been tried. Pausing for 1 minute before retrying.', 'highlight');
                             await new Promise(resolve => setTimeout(resolve, 60000));
                        } else {
                             await new Promise(resolve => setTimeout(resolve, 2000));
                        }
                    } else {
                        sendLog('Single API key hit rate limit. Pausing for 1 minute.', 'highlight');
                        await new Promise(resolve => setTimeout(resolve, 60000));
                    }
                }
                
                // --- BARU: Logika "Overloaded" (Mode Paid) ---
                if (failedDueToOverload.length > 0) {
                     sendLog(`- (PAID) MODEL OVERLOADED. Adding ${failedDueToOverload.length} file(s) back to queue.`, 'warning');
                     filesToProcess.unshift(...failedDueToOverload);
                     summary.processed -= failedDueToOverload.length;
                     // Jeda 10 detik sebelum mencoba lagi batch yang sama
                     sendLog('Model is overloaded. Pausing for 10 seconds before retrying batch.', 'highlight');
                     await new Promise(resolve => setTimeout(resolve, 10000));
                }
                
            } else {
                // --- Pergantian Kunci Mode FREE (Berdasarkan 2 Penggunaan atau RateLimitError) ---
                const freeKeyRequestLimit = 2; // Batas penggunaan 2 permintaan per kunci
    
                if (failedDueToRateLimit.length > 0) {
                    // Kunci gratis GAGAL TOTAL (sudah mencoba semua model dan error 429)
                    sendLog(`- (FREE) KEY EXHAUSTED (429) for Key #${currentApiKeyIndex + 1}. Adding file back to queue.`, 'warning');
                    filesToProcess.unshift(...failedDueToRateLimit); 
                    summary.processed -= failedDueToRateLimit.length;
                    
                    // Langsung ganti kunci & reset hitungan
                    currentApiKeyIndex = (currentApiKeyIndex + 1) % settings.apiKeys.length;
                    freeKeyUsageCount = 0; // Reset hitungan untuk kunci baru
                    sendLog(`Switching to API Key #${currentApiKeyIndex + 1}.`, 'info-blue');
    
                    if (currentApiKeyIndex === 0) {
                         sendLog('All API keys have hit rate limit. Pausing for 1 minute before retrying.', 'highlight');
                         await new Promise(resolve => setTimeout(resolve, 60000));
                    }
                } else if (results.length > 0) { 
                    // Permintaan selesai (sukses atau gagal non-429). Hitung sebagai "penggunaan".
                    freeKeyUsageCount++;
                    sendLog(`Key #${currentApiKeyIndex + 1} usage: ${freeKeyUsageCount}/${freeKeyRequestLimit}`, 'info-blue');
    
                    if (freeKeyUsageCount >= freeKeyRequestLimit && settings.apiKeys.length > 1) {
                        // Saatnya ganti kunci
                        sendLog(`- Free key limit (${freeKeyRequestLimit}) reached for Key #${currentApiKeyIndex + 1}.`, 'info-blue');
                        currentApiKeyIndex = (currentApiKeyIndex + 1) % settings.apiKeys.length;
                        freeKeyUsageCount = 0; // Reset hitungan untuk kunci baru
                        sendLog(`Switching to API Key #${currentApiKeyIndex + 1}.`, 'info-blue');
                    }
                }
            }
            
            // --- MODIFIKASI: Logika Jeda (Delay) ---
            if (filesToProcess.length > 0 && !isProcessingCancelled) {
                const userDelayMs = settings.delay * 1000;
                
                // Jeda (mis. 5 detik) hanya berlaku jika:
                // 1. Mode 'Paid'
                // 2. Mode 'Free' DAN kita baru saja merotasi kunci (freeKeyUsageCount === 0)
                if (userDelayMs > 0 && (isPaidMode || freeKeyUsageCount === 0)) {
                    sendLog(`Waiting for ${settings.delay}s before next batch...`, 'info');
                    await new Promise(resolve => setTimeout(resolve, userDelayMs));
                }
            }
        }

        if (isProcessingCancelled) {
             summary.stopped = summary.total - summary.processed; 
             sendLog('Processing was cancelled by the user.', 'warning');
        }

        if (allMetadata.length > 0) {
            await generateReports(allMetadata, settings.outputFolder);
        }
        sendLog('All files have been processed.', 'highlight');

    } catch (error) {
        sendLog(`A critical error occurred: ${error.message}`, 'error');
         log.error("Stack trace for critical processing error:", error); 
    } finally {
        logSummary(summary);
        isProcessingCancelled = false;
        mainWindow.webContents.send('processing-finished');
    }
});

// Fungsi untuk mendapatkan buffer gambar yang akan dianalisis oleh AI
async function getAnalysisBuffer(filePath) {
    const fileType = path.extname(filePath).toLowerCase();

    if (['.jpeg', '.jpg', '.png'].includes(fileType)) {
        try {
            const fileBuffer = await fs.promises.readFile(filePath);
            return sharp(fileBuffer)
                .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 90 })
                .toBuffer();
        } catch (readError) {
            // --- PERUBAHAN: Gagal baca = GAGALKAN file ini ---
            throw new Error(`Error reading image file "${path.basename(filePath)}": ${readError.message}`);
        }
    }
    else if (fileType === '.mp4') {
        return new Promise((resolve, reject) => {
            const args = [ '-i', filePath, '-ss', '00:00:01.000', '-vframes', '1', '-f', 'image2pipe', '-vcodec', 'png', '-' ];
            const ffmpegProcess = spawn(ffmpegPath, args);
            const chunks = [];
            let stderrOutput = '';
            ffmpegProcess.stdout.on('data', (chunk) => chunks.push(chunk));
            ffmpegProcess.stderr.on('data', (data) => stderrOutput += data.toString());
            ffmpegProcess.on('close', async (code) => {
                if (code !== 0) {
                    log.error(`FFMPEG Stderr (frame extraction) for "${path.basename(filePath)}": ${stderrOutput}`);
                    // --- PERUBAHAN: Gagal ekstrak = GAGALKAN file ini ---
                    return reject(new Error(`FFmpeg gagal mengekstrak frame: ${stderrOutput.trim() || `kode ${code}`}`));
                }
                 try {
                    const pngBuffer = Buffer.concat(chunks);
                    const jpegBuffer = await sharp(pngBuffer)
                         .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
                         .jpeg({ quality: 90 })
                         .toBuffer();
                    resolve(jpegBuffer);
                 } catch (sharpError){
                      // --- PERUBAHAN: Gagal proses frame = GAGALKAN file ini ---
                      reject(new Error(`Sharp failed processing extracted frame: ${sharpError.message}`));
                 }
            });
            ffmpegProcess.on('error', (err) => reject(new Error(`Gagal memulai FFmpeg (frame extraction): ${err.message}`)));
        });
    }
    else if (fileType === '.svg') {
        if (!isInkscapeAvailable) {
            // --- PERUBAHAN: Gagal = GAGALKAN file ini ---
            throw new Error(`Inkscape is not available. Skipping analysis for ${path.basename(filePath)}.`);
        }
        if (!canAccessTempDir) {
            // --- PERUBAHAN: Gagal = GAGALKAN file ini ---
            throw new Error(`Cannot access temporary directory. Skipping analysis for ${path.basename(filePath)}.`);
        }
        sendLog(`Rasterizing SVG file for analysis: ${path.basename(filePath)}...`, 'info-blue');
        
        const tempFileName = `temp_${crypto.randomBytes(8).toString('hex')}.png`;
        const tempFilePath = path.join(os.tmpdir(), tempFileName);
        let pngBuffer = null;

        try {
            const args = [ '--export-type=png', `--export-filename=${tempFilePath}`, '--export-width=1024', '--export-height=1024', filePath ];
            await runExternalCommand('inkscape', args); 
            
            let attempts = 0;
            const maxAttempts = 7;
            const delayMs = 300;
            while (attempts < maxAttempts) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
                try {
                    pngBuffer = await fs.promises.readFile(tempFilePath); 
                    sendLog(`DEBUG: Temporary file ${tempFileName} read successfully (SVG) after ${attempts + 1} attempt(s).`, 'info-blue');
                    break; 
                } catch (readError) {
                    if (readError.code !== 'ENOENT') log.error(`Error reading temporary SVG file ${tempFileName} (attempt ${attempts + 1}):`, readError);
                    attempts++;
                    sendLog(`DEBUG: Temporary file ${tempFileName} (SVG) not ready/found (attempt ${attempts}/${maxAttempts}). Retrying...`, 'info-blue');
                    if (attempts >= maxAttempts) {
                        const finalErrorMsg = readError.code === 'ENOENT' ? `File sementara ${tempFileName} tidak dapat ditemukan/dibaca (SVG).` : `Error membaca file sementara ${tempFileName} (SVG): ${readError.message}`;
                        throw new Error(finalErrorMsg);
                    }
                }
            }
            if (!pngBuffer) throw new Error(`pngBuffer (SVG) kosong setelah loop.`);
            return sharp(pngBuffer).jpeg({ quality: 90 }).toBuffer();

        } catch (rasterizeError) {
            // --- PERUBAHAN: Gagal = GAGALKAN file ini ---
            throw new Error(`Gagal rasterisasi SVG menggunakan Inkscape: ${rasterizeError.message}`);
        } finally {
            try { 
                const exists = await fs.promises.access(tempFilePath, fs.constants.F_OK).then(() => true).catch(() => false);
                if (exists) await fs.promises.unlink(tempFilePath);
            } catch (cleanupError) {
                 sendLog(`Warning: Failed to delete temporary file ${tempFileName} (SVG): ${cleanupError.message}`, 'warning');
            }
        }
    }
     else if (['.ai', '.eps'].includes(fileType)) {
         if (!isGhostscriptAvailable) {
            // --- PERUBAHAN: Gagal = GAGALKAN file ini ---
             throw new Error(`Ghostscript is not available. Skipping analysis for ${path.basename(filePath)}.`);
         }
         if (!canAccessTempDir) {
            // --- PERUBAHAN: Gagal = GAGALKAN file ini ---
             throw new Error(`Cannot access temporary directory. Skipping analysis for ${path.basename(filePath)}.`);
         }
        sendLog(`Rasterizing AI/EPS file for analysis using Ghostscript: ${path.basename(filePath)}...`, 'info-blue');

        const tempFileName = `temp_${crypto.randomBytes(8).toString('hex')}.png`;
        const tempFilePath = path.join(os.tmpdir(), tempFileName);
        let pngBuffer = null;

        try {
            const args = [
                '-dSAFER', '-dBATCH', '-dNOPAUSE', '-sDEVICE=png16m', '-r150', `-sOutputFile=${tempFilePath}`, filePath
            ];
            await runExternalCommand(gsExecutable, args); 

            let attempts = 0;
            const maxAttempts = 7;
            const delayMs = 300;
            while (attempts < maxAttempts) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
                try {
                    pngBuffer = await fs.promises.readFile(tempFilePath);
                    sendLog(`DEBUG: Temporary file ${tempFileName} read successfully (AI/EPS) after ${attempts + 1} attempt(s).`, 'info-blue');
                    break;
                } catch (readError) {
                    if (readError.code !== 'ENOENT') log.error(`Error reading temporary AI/EPS file ${tempFileName} (attempt ${attempts + 1}):`, readError);
                    attempts++;
                    sendLog(`DEBUG: Temporary file ${tempFileName} (AI/EPS) not ready/found (attempt ${attempts}/${maxAttempts}). Retrying...`, 'info-blue');
                    if (attempts >= maxAttempts) {
                        const finalErrorMsg = readError.code === 'ENOENT' ? `File sementara ${tempFileName} tidak dapat ditemukan/dibaca (AI/EPS).` : `Error membaca file sementara ${tempFileName} (AI/EPS): ${readError.message}`;
                        throw new Error(finalErrorMsg);
                    }
                }
            }
             if (!pngBuffer) throw new Error(`pngBuffer (AI/EPS) kosong setelah loop.`);
             
            return sharp(pngBuffer)
                 .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
                 .jpeg({ quality: 90 }).toBuffer();

        } catch (rasterizeError) {
            // --- PERUBAHAN: Gagal = GAGALKAN file ini ---
            throw new Error(`Gagal rasterisasi ${fileType} menggunakan Ghostscript: ${rasterizeError.message}`);
        } finally {
            try { 
                const exists = await fs.promises.access(tempFilePath, fs.constants.F_OK).then(() => true).catch(() => false);
                if (exists) await fs.promises.unlink(tempFilePath);
            } catch (cleanupError) {
                 sendLog(`Warning: Failed to delete temporary file ${tempFileName} (AI/EPS): ${cleanupError.message}`, 'warning');
            }
        }
    }
    else {
        // --- PERUBAHAN: Gagal = GAGALKAN file ini ---
        throw new Error(`Unsupported file type for analysis: ${fileType}`);
    }
}


// Fungsi utama untuk memproses satu file media
async function processMediaFile(file, settings, keyInfo, RateLimitError, OverloadedError) { // Tambah OverloadedError
    const inputFilePath = path.join(settings.inputFolder, file);
    const outputFilePath = path.join(settings.outputFolder, file);
    const fileType = path.extname(file).toLowerCase();

    // --- PENAMBAHAN: Variabel deskripsi ---
    let titleStr, keywordsStr, descriptionStr = null;

    // --- Pemanggilan AI ---
    // --- PERBAIKAN: getAnalysisBuffer sekarang melempar error jika gagal ---
    // --- Tidak ada lagi 'analysisSkipped' atau 'default metadata' ---
    const analysisBuffer = await getAnalysisBuffer(inputFilePath);

    try {
        const isPaidMode = settings['api-key-paid'];
        
        const modelsToTry = isPaidMode
            ? [settings.models] // Mode 'Paid': Hanya gunakan model yang dipilih
            : FREE_MODELS_TO_TEST; // Mode 'Free': Gunakan daftar global
        
        // Tentukan versi API berdasarkan mode
        // --- PERUBAHAN: Mode gratis HARUS menggunakan v1beta ---
        const apiVersion = 'v1beta'; // (Baik 'Paid' maupun 'Free' sekarang menggunakan v1beta)
        
        let success = false;
        let lastError = null; // Simpan error non-429 terakhir
        let lastRateLimitError = null; // Simpan error 429 terakhir
        let lastOverloadedError = null; // --- BARU: Simpan error Overloaded
        let retryCount = 0; // --- BARU: Hitungan retry untuk Overloaded
        const maxRetries = 3;

        for (const model of modelsToTry) {
            if (success) break; // Berhasil di iterasi sebelumnya

            // --- BARU: Reset retry count untuk setiap model BARU
            retryCount = 0; 
            
            // --- BARU: Loop while untuk retry "Overloaded"
            while (retryCount < maxRetries) {
                if (success) break;

                try {
                    const base64Image = analysisBuffer.toString('base64');
                    const analysisMimeType = 'image/jpeg';
                    
                    // --- PERBAIKAN PROMPT AI ---
                    // Membangun prompt secara dinamis berdasarkan pengaturan
                    
                    // 1. Tentukan bagian JSON yang diminta
                    let jsonKeys = `
1. "title": A descriptive sentence of approximately ${settings.titleLimit} words.
2. "keywords": An array of strings.`;
                    
                    // 2. Tentukan batasan (constraint)
                    let constraints = `It is CRITICAL that the "keywords" array contains EXACTLY ${settings.keywords} keywords. The count must be precise.`;

                    // 3. (BARU) Tambahkan permintaan deskripsi jika dicentang
                    if (settings['generate-description']) {
                        jsonKeys += `
3. "description": A descriptive paragraph, maximum 200 characters.`; // Batasan 200 karakter
                        
                        constraints += ` The "description" MUST NOT exceed 200 characters.`;
                    }
                    
                    // 4. Gabungkan prompt
                    const promptText = `Analyze this image and generate metadata.
Your response MUST be ONLY a single, valid JSON object. Do not include any text before or after the JSON.
The JSON object must have these keys:
${jsonKeys}

Constraints:
${constraints}`;
                    // --- AKHIR PERBAIKKAN PROMPT ---
                    
                    // *** PERBAIKAN: Tentukan URL berdasarkan versi API ***
                    const url = `https://generativelanguage.googleapis.com/${apiVersion}/models/${model}:generateContent?key=${keyInfo.key}`;
                    
                    // Logika Payload yang Diperbaiki:
                    let finalParts;
                    // 'gemini-pro-vision' (atau model v1beta) bisa menangani gambar
                    // 'gemini-1.0-pro' (di v1) TIDAK bisa menangani gambar
                    if (model === 'gemini-1.0-pro') {
                         sendLog(`- (FREE) Skipping model ${model}: Not a vision model. Trying next model...`, 'info-blue');
                         lastError = new Error(`Model ${model} is not a vision model.`);
                         break; // Keluar dari loop 'while' (retry), lanjut ke model berikutnya
                    } else {
                        // Asumsikan model lain (pro-vision, 2.x, dll) bisa menangani gambar
                         finalParts = [ { text: promptText }, { inlineData: { mimeType: analysisMimeType, data: base64Image } } ];
                    }
                    
                    const payload = {
                        contents: [{ parts: finalParts }],
                        // 'responseMimeType' HANYA didukung di v1beta, JANGAN kirim ke v1
                        // ...tapi karena SEKARANG SEMUA v1beta, kita selalu kirim
                        generationConfig: { responseMimeType: "application/json" }
                    };

                    const logPrefix = isPaidMode ? '(PAID)' : '(FREE)';
                    sendLog(`- ${logPrefix} Attempting API call for ${file} with model: ${model} (API: ${apiVersion})`, 'info-blue');

                    const response = await fetchWithTimeoutAndRetry(url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload)
                    });

                    if (!response.ok) {
                        const errorData = await response.json().catch(() => ({}));
                        const details = errorData?.error?.message || `Status: ${response.status}`;
                        
                        if (response.status === 429) {
                            sendLog(`- API Error (Model: ${model}): RATE LIMIT (429). Trying next model...`, 'warning');
                            lastRateLimitError = new RateLimitError(`API Key #${keyInfo.index} hit rate limit (model: ${model}).`);
                            break; // Keluar dari loop 'while', lanjut ke model berikutnya
                        }
                        // --- BARU: Deteksi "Overloaded" ---
                        else if (isPaidMode && details.includes('overloaded')) {
                            sendLog(`- API Error (Model: ${model}): OVERLOADED. (Attempt ${retryCount + 1}/${maxRetries})`, 'warning');
                            lastOverloadedError = new OverloadedError(details);
                            retryCount++; // Tambah hitungan
                            if (retryCount < maxRetries) {
                                await new Promise(resolve => setTimeout(resolve, 3000)); // Jeda 3 detik
                                continue; // Lanjut ke iterasi 'while' berikutnya (coba lagi model yg sama)
                            } else {
                                // Gagal setelah max retries, keluar dari loop 'while'
                                sendLog(`- API Error (Model: ${model}): OVERLOADED. Max retries reached. Trying next model...`, 'warning');
                                break; 
                            }
                        }
                        else {
                            // Error lain (model tidak ditemukan, dll)
                            sendLog(`- API Error (Model: ${model}): ${details}. Trying next model...`, 'warning');
                            lastError = new Error(details); // Simpan error ini
                            break; // Keluar dari loop 'while', lanjut ke model berikutnya
                        }
                    }

                    const result = await response.json();
                    
                    // Logika parsing JSON: v1 dan v1beta memiliki struktur respons yang SAMA
                    const rawMetadataText = result.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (!rawMetadataText) {
                        sendLog(`- API Error (Model: ${model}): API returned invalid/empty response. Trying next model...`, 'warning');
                        lastError = new Error('API returned invalid/empty response structure.');
                        break; // Keluar dari loop 'while', lanjut ke model berikutnya
                    }
                    
                    let rawMetadata;
                    // Mode 'Paid' (v1beta) sudah dijamin JSON, tapi Mode 'Free' (v1) belum tentu
                    // Kita harus selalu parsing
                    try {
                        rawMetadata = JSON.parse(rawMetadataText);
                    } catch (e) {
                        // Jika v1 (Free) tidak mengirim JSON, kita coba ekstrak secara manual
                        // (Meskipun prompt kita sudah MINTA JSON)
                        sendLog(`- API Warning (Model: ${model}): Failed to parse strict JSON, trying to find JSON...`, 'info-blue');
                        const jsonMatch = rawMetadataText.match(/```json\s*([\s\S]+?)\s*```/);
                        if (jsonMatch && jsonMatch[1]) {
                            rawMetadata = JSON.parse(jsonMatch[1]);
                        } else {
                            // Jika tetap gagal, lempar error
                            throw new Error(`Failed to parse API response: ${rawMetadataText}`);
                        }
                    }

                    if (typeof rawMetadata !== 'object' || rawMetadata === null) {
                        sendLog(`- API Error (Model: ${model}): API JSON response is not a valid object. Trying next model...`, 'warning');
                        lastError = new Error(`API JSON response is not a valid object: ${JSON.stringify(rawMetadata)}`);
                        break; // Keluar dari loop 'while', lanjut ke model berikutnya
                    }
                    
                    const getCaseInsensitive = (obj, key) => {
                        const lowerKey = key.toLowerCase();
                        const realKey = Object.keys(obj).find(k => k.toLowerCase() === lowerKey);
                        return realKey ? obj[realKey] : undefined;
                    };

                    const titleVal = getCaseInsensitive(rawMetadata, 'title');
                    const keywordsVal = getCaseInsensitive(rawMetadata, 'keywords');
                    // (BARU) Ambil deskripsi (mungkin undefined jika tidak diminta)
                    const descriptionVal = getCaseInsensitive(rawMetadata, 'description');

                    if (!titleVal || !keywordsVal) {
                        sendLog(`- API Error (Model: ${model}): "title" or "keywords" missing in response. Trying next model...`, 'warning');
                        lastError = new Error(`"title" or "keywords" missing in API response. Keys: ${Object.keys(rawMetadata).join(', ')}`);
                        break; // Keluar dari loop 'while', lanjut ke model berikutnya
                    }
                    
                    // (BARU) Validasi deskripsi HANYA JIKA diminta
                    if (settings['generate-description'] && !descriptionVal) {
                        sendLog(`- API Error (Model: ${model}): "description" was requested but missing in response. Trying next model...`, 'warning');
                        lastError = new Error(`"description" was requested but missing in API response. Keys: ${Object.keys(rawMetadata).join(', ')}`);
                        break; // Keluar dari loop 'while', lanjut ke model berikutnya
                    }

                    // --- SUKSES! ---
                    
                    // --- PERBAIKAN: TERAPKAN BATASAN (LIMIT) ---
                    
                    // 1. Terapkan batasan (limit) pada Title
                    const titleWords = String(titleVal).split(/\s+/); // Pisahkan berdasarkan spasi
                    if (titleWords.length > settings.titleLimit) {
                        titleStr = titleWords.slice(0, settings.titleLimit).join(' ');
                        // Tambahkan elipsis jika terpotong
                        if (!titleStr.endsWith('.') && !titleStr.endsWith('...')) {
                            titleStr += '...';
                        }
                    } else {
                        titleStr = String(titleVal);
                    }

                    // 2. Terapkan batasan (limit) pada Keywords
                    let keywordsArray;
                    if (Array.isArray(keywordsVal)) {
                        keywordsArray = keywordsVal.filter(kw => typeof kw === 'string');
                    } else {
                        // --- PERBAIKAN: AI mungkin mengembalikan string, bukan array ---
                        // Coba pisahkan berdasarkan koma ATAU titik koma
                        // Ganti semua titik koma dengan koma, lalu pisahkan dengan koma.
                        const normalizedString = String(keywordsVal).replace(/;/g, ',');
                        keywordsArray = normalizedString.split(',').map(k => k.trim()).filter(k => k);
                    }
                    
                    // --- PERBAIKAN: Log yang lebih jelas ---
                    if (keywordsArray.length < settings.keywords) {
                        // AI mengembalikan LEBIH SEDIKIT
                        sendLog(`- API Info: AI returned ${keywordsArray.length} keywords (target was ${settings.keywords}).`, 'info-blue');
                    } else if (keywordsArray.length > settings.keywords) {
                        // AI mengembalikan LEBIH BANYAK, kita potong
                        sendLog(`- API Warning: AI returned ${keywordsArray.length} keywords. Truncating to ${settings.keywords}.`, 'warning');
                    }
                    // --- AKHIR PERBAIKAN LOG ---

                    // Potong array keywords sesuai batasan
                    const truncatedKeywordsArray = keywordsArray.slice(0, settings.keywords);
                    keywordsStr = truncatedKeywordsArray.join(';');

                    // (Log untuk debug jika jumlah tidak sesuai)
                    // (Logika lama dihapus dan diganti dengan yang di atas)
                    
                    // 3. (BARU) Ambil dan potong Deskripsi
                    if (settings['generate-description'] && descriptionVal) {
                        descriptionStr = String(descriptionVal);
                        
                        // --- PERBAIKAN LOGIKA 200 KARAKTER ---
                        if (descriptionStr.length > 200) {
                            // Potong ke 197 karakter, BUKAN 200, untuk memberi ruang bagi "..."
                            descriptionStr = descriptionStr.substring(0, 197).trim(); 
                            
                            // Tambahkan elipsis HANYA jika tidak diakhiri dengan tanda baca
                            const lastChar = descriptionStr.slice(-1);
                            if (lastChar !== '.' && lastChar !== '!' && lastChar !== '?' && lastChar !== ',') {
                                descriptionStr += '...';
                            }
                        }
                        // --- AKHIR PERBAIKAN ---
                        
                    } else {
                        descriptionStr = null; // Pastikan null jika tidak diminta
                    }
                    
                    // --- AKHIR PERBAIKAN BATASAN ---

                    success = true; // Set flag untuk keluar dari loop model
                    lastError = null; // Hapus error
                    lastRateLimitError = null; // Hapus error
                    lastOverloadedError = null; // Hapus error
                    break; // Keluar dari loop 'while' (dan juga 'for')

                } catch (loopError) {
                    // Menangkap error jaringan (timeout, dll)
                    if (loopError.name === 'AbortError') { // Perlakukan timeout seperti rate limit
                         lastRateLimitError = new RateLimitError(`Network timeout/abort (model: ${model}).`);
                    } else {
                        lastError = loopError; // Error jaringan umum
                    }
                    sendLog(`- Network Error (Model: ${model}): ${loopError.message}. Trying next model...`, 'warning');
                    break; // Keluar dari loop 'while', lanjut ke model berikutnya
                }
            } // --- akhir dari loop 'while (retryCount < maxRetries)' ---
        } // --- akhir dari loop 'for (const model of modelsToTry)' ---

        if (!success) {
            // Kita telah mencoba semua model dan semuanya gagal.
            // Prioritaskan RateLimitError.
            if (lastRateLimitError) {
                throw lastRateLimitError; // Ini akan ditangkap oleh 'start-processing' untuk rotasi KUNCI
            }
            // --- BARU: Prioritaskan OverloadedError ---
            if (lastOverloadedError) {
                throw lastOverloadedError; // Ini akan ditangkap oleh 'start-processing' untuk retry BATCH
            }
            throw lastError || new Error("All models failed for this file (no rate limit detected).");
        }

    } catch (apiError) {
         // Blok ini menangkap error dari loop di atas
         if (apiError instanceof RateLimitError) {
             throw apiError; // Lempar kembali agar 'start-processing' bisa rotasi kunci
         }
         if (apiError instanceof OverloadedError) {
             throw apiError; // Lempar kembali agar 'start-processing' bisa retry batch
         }
         
         // --- PERBAIKAN: SEMUA error lain GAGALKAN file ini ---
         // (Termasuk error dari getAnalysisBuffer)
         sendLog(`API call failed for ${file}: ${apiError.message}.`, 'error');
         throw apiError; // Lempar error agar ditangkap 'start-processing'
    }
    
    
    // --- Penyematan Metadata ---
    try {
        if (fileType === '.jpeg' || fileType === '.jpg') {
            // PERBAIKAN: Mengirim path, bukan buffer. Exiftool menangani penyalinan file.
            await embedJpegMetadata(inputFilePath, outputFilePath, titleStr, keywordsStr, descriptionStr);
        } else if (fileType === '.png') {
            // PERBAIKAN: Mengirim path, bukan buffer. Exiftool menangani penyalinan file.
            await embedPngMetadata(inputFilePath, outputFilePath, titleStr, keywordsStr, descriptionStr);
        } else if (fileType === '.mp4') {
            await embedVideoMetadata(inputFilePath, outputFilePath, titleStr, keywordsStr, descriptionStr);
        } else if (['.svg', '.ai', '.eps'].includes(fileType)) {
            await embedVectorMetadata(inputFilePath, outputFilePath, titleStr, keywordsStr, descriptionStr);
        } else {
             // Jika format tidak didukung embedding tapi lolos filter awal
             if (!fs.existsSync(outputFilePath)) await fs.promises.copyFile(inputFilePath, outputFilePath);
             throw new Error(`Unsupported file type for embedding: ${fileType}. File copied.`);
        }

        sendLog(`- SUCCESS for ${file}. METADATA EMBEDDED.`, 'success');
        return { 
            success: true, 
            metadata: { 
                filename: file, 
                title: titleStr, 
                keywords: keywordsStr.replace(/;/g, ', '),
                description: descriptionStr // (BARU) Tambahkan deskripsi ke laporan
            } 
        };

    } catch (embeddingError) {
         sendLog(`- Embedding FAILED for ${file}: ${embeddingError.message}`, 'error');
         throw embeddingError; // Lempar error agar dicatat sebagai failed di summary
    }
}


/**
 * --- FUNGSI HELPER BARU ---
 * Mencoba menghapus file dengan beberapa kali percobaan jika file terkunci.
 * @param {string} filePath Path ke file yang akan dihapus.
 * @param {number} maxRetries Jumlah maksimum percobaan.
 * @param {number} delayMs Jeda antar percobaan.
 */
async function deleteFileWithRetry(filePath, maxRetries = 5, delayMs = 500) {
    for (let i = 0; i < maxRetries; i++) {
        try {
            await fs.promises.unlink(filePath);
            sendLog(`- CLEANUP: Deleted partially created file: ${path.basename(filePath)}`, 'info-blue');
            return; // Sukses, keluar dari fungsi
        } catch (error) {
            // EBUSY: Resource busy or locked
            // EPERM: Operation not permitted (sering terjadi di Windows saat file lock)
            if (error.code === 'EBUSY' || error.code === 'EPERM') {
                if (i === maxRetries - 1) {
                    // Ini adalah percobaan terakhir, lempar error
                    throw new Error(`Failed to delete locked file after ${maxRetries} attempts: ${error.message}`);
                }
                sendLog(`- CLEANUP: File is locked (Attempt ${i + 1}/${maxRetries}). Retrying in ${delayMs}ms...`, 'info-blue');
                await new Promise(resolve => setTimeout(resolve, delayMs));
            } else {
                // Error lain (file not found, etc.), langsung lempar
                throw error;
            }
        }
    }
}


function logSummary(summary) {
    sendLog('============= Summary Process =============', 'info');
    sendLog(`Total file: ${summary.total}`, 'info');
    sendLog(`Successfully processed: ${summary.success}`, 'success');
    sendLog(`Failed: ${summary.failed}`, 'error');
    if (summary.stopped > 0) sendLog(`Stopped by user: ${summary.stopped}`, 'warning');
    sendLog('=========================================', 'info');
}

async function generateReports(metadata, outputFolder) {
    const reportFolder = path.join(outputFolder, 'csv'); 
    if (!fs.existsSync(reportFolder)) {
        fs.mkdirSync(reportFolder, { recursive: true });
    }

    const fileTypes = new Set(metadata.map(item => {
        const ext = path.extname(item.filename).toLowerCase();
        if (ext === '.jpg' || ext === '.jpeg') return 'JPEG';
        if (ext === '.png') return 'PNG';
        if (ext === '.mp4') return 'VIDEO';
        if (ext === '.svg') return 'SVG';
        if (ext === '.ai') return 'AI';
        if (ext === '.eps') return 'EPS';
        return 'OTHER';
    }));

    const fileTypePrefix = [...fileTypes].sort().join('-');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    
    const csvPath = path.join(reportFolder, `${fileTypePrefix}_report_${timestamp}.csv`);
    const pdfPath = path.join(reportFolder, `${fileTypePrefix}_report_${timestamp}.pdf`);

    // (BARU) Cek apakah ada deskripsi di metadata
    const hasDescription = metadata.some(item => item.description);

    try {
        // (BARU) Tambahkan header deskripsi jika ada
        let csvContent = `"Filename","Title","Keywords"${hasDescription ? ',"Description"' : ''}\n`;
        
        metadata.forEach(item => {
            const title = item.title ? item.title.replace(/"/g, '""') : ''; 
            const keywords = item.keywords ? item.keywords.replace(/"/g, '""') : ''; 
            csvContent += `"${item.filename}","${title}","${keywords}"`;
            
            // (BARU) Tambahkan data deskripsi jika ada
            if (hasDescription) {
                const description = item.description ? item.description.replace(/"/g, '""') : '';
                csvContent += `,"${description}"`;
            }
            csvContent += '\n';
        });
        fs.writeFileSync(csvPath, csvContent, 'utf8');
        sendLog(`- CSV report generated: ${path.basename(csvPath)}`, 'success');
    } catch (error) {
        sendLog(`- Failed to generate CSV report: ${error.message}`, 'error');
    }

    try {
        const doc = new PDFDocument({ margin: 30 }); // Margin lebih kecil
        const stream = fs.createWriteStream(pdfPath);
        doc.pipe(stream);
        doc.fontSize(16).text('Metadata Process Report', { align: 'center' });
        doc.fontSize(9).text(`(${fileTypePrefix}) - ${new Date().toLocaleString()}`, { align: 'center' });
        doc.moveDown(2);
        doc.fontSize(10).font('Helvetica-Bold');

        // (BARU) Atur lebar kolom berdasarkan ada/tidaknya deskripsi
        const colWidths = {
            filename: 120,
            title: 150,
            keywords: 150,
            description: 0 // Default 0
        };

        if (hasDescription) {
            colWidths.description = 150;
        } else {
            // Jika tidak ada deskripsi, bagi ruang ekstra ke kolom lain
            colWidths.filename += 50;
            colWidths.title += 50;
            colWidths.keywords += 50;
        }
        
        const startX = 30;
        let currentX = startX;

        doc.text('Filename', currentX, doc.y, { width: colWidths.filename, continued: true });
        currentX += colWidths.filename;
        doc.text('Title', currentX, doc.y, { width: colWidths.title, continued: true });
        currentX += colWidths.title;
        doc.text('Keywords', currentX, doc.y, { width: colWidths.keywords, continued: hasDescription });
        
        // (BARU) Tambahkan header deskripsi jika ada
        if (hasDescription) {
            currentX += colWidths.keywords;
            doc.text('Description', currentX, doc.y, { width: colWidths.description });
        }
        
        const tableTop = doc.y;
        doc.moveTo(startX, tableTop).lineTo(startX + colWidths.filename + colWidths.title + colWidths.keywords + colWidths.description, tableTop).stroke();
        doc.moveDown(0.5);
        
        doc.font('Helvetica').fontSize(8); // Font lebih kecil untuk data

        metadata.forEach(item => {
            const y = doc.y;
            const displayTitle = item.title || '(No Title)';
            const displayKeywords = item.keywords || '(No Keywords)';
            
            let currentX = startX;

            doc.text(item.filename, currentX, y, { width: colWidths.filename, ellipsis: true });
            currentX += colWidths.filename;
            doc.text(displayTitle, currentX, y, { width: colWidths.title, ellipsis: true });
            currentX += colWidths.title;
            doc.text(displayKeywords, currentX, y, { width: colWidths.keywords, ellipsis: true });
            
            // (BARU) Tambahkan data deskripsi jika ada
            if (hasDescription) {
                currentX += colWidths.keywords;
                const displayDescription = item.description || '(No Description)';
                doc.text(displayDescription, currentX, y, { width: colWidths.description, ellipsis: true });
            }

            // Tentukan tinggi baris (berdasarkan kolom tertinggi, tapi kita akan pakai 2 baris saja)
            doc.moveDown(1.5);
            
            // Cek jika halaman akan habis
            if (doc.y > 750) {
                doc.addPage();
                doc.y = 30; // Reset Y
            }
        });
        
        doc.end();
        await new Promise(resolve => stream.on('finish', resolve));
        sendLog(`- PDF report generated: ${path.basename(pdfPath)}`, 'success');
    } catch (error) {
        sendLog(`- Failed to generate PDF report: ${error.message}`, 'error');
    }
}