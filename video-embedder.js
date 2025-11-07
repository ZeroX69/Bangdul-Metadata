const { spawn } = require('child_process');
const fs = require('fs'); // <-- PERBAIKAN: Impor 'fs' utama
const path = require('path');
const { app } = require('electron');
const { exiftool } = require('exiftool-vendored');

// --- PERBAIKAN app.asar untuk ffmpeg ---
const originalFfmpegPath = require('ffmpeg-static');
let ffmpegPath = app.isPackaged
    ? originalFfmpegPath.replace('app.asar', 'app.asar.unpacked')
    : originalFfmpegPath;

// Cek alternatif path jika 'replace' gagal (untuk keamanan)
if (app.isPackaged && !fs.existsSync(ffmpegPath)) { // <-- SEKARANG BERFUNGSI
    const altPath = path.join(__dirname, '..', 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    if (fs.existsSync(altPath)) {
        ffmpegPath = altPath;
    } else {
         console.error('ffmpeg.exe tidak ditemukan di path utama atau alternatif unpacked path!');
    }
}

// --- PERBAIKAN app.asar untuk exiftool (sudah ada di index.js, tapi bagus untuk ada di sini juga) ---
if (app.isPackaged) {
    const unpackedPath = path.join(__dirname, '..', 'app.asar.unpacked', 'node_modules', 'exiftool-vendored', 'dist');
    if (fs.existsSync(unpackedPath)) { // <-- SEKARANG BERFUNGSI
        exiftool.binary = path.join(unpackedPath, process.platform === 'win32' ? 'exiftool.exe' : 'exiftool');
    } else {
        console.error('Folder app.asar.unpacked/exiftool tidak ditemukan!', unpackedPath);
    }
}

/**
 * Menyematkan metadata ke dalam file video (MP4) menggunakan pendekatan hybrid:
 * TAHAP 1: FFMPEG menyalin file dan menulis metadata NATIVE.
 * TAHAP 2: EXIFTOOL menulis metadata XMP/IPTC.
 *
 * @param {string} inputPath - Path ke file video asli.
 * @param {string} outputPath - Path untuk menyimpan file video baru.
 * @param {string} title - Judul yang akan disematkan.
 * @param {string} keywords - Kata kunci yang dipisahkan titik koma (misal: "a;b;c").
 * @param {string} [description] - (BARU) Deskripsi opsional.
 * @returns {Promise<void>}
 */
async function embedMetadata(inputPath, outputPath, title, keywords, description) {
    // Pastikan direktori output ada
    await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });

    // Konversi keywords ke format yang dibutuhkan
    const keywordsString = keywords.replace(/;/g, ',');
    const keywordsArray = keywords.split(';').map(k => k.trim()).filter(k => k);

    // --- TAHAP 1: Gunakan FFMPEG untuk menyalin file & menulis metadata NATIVE ---
    const ffmpegArgs = [
        '-i', inputPath,
        '-c', 'copy', // Salin stream (cepat)
        '-map_metadata', '0', // Salin metadata asli (jika ada)
        
        // Tulis tag native standar
        '-metadata', `title=${title}`, 
        '-metadata', `comment=${keywordsString}`, // Keywords di kolom 'Comments' (sesuai screenshot)
        '-metadata', `description=${description || ''}`, // Deskripsi di kolom 'Description'
        
        // Tag keywords tambahan untuk jaring pengaman
        '-metadata', `keywords=${keywordsString}`, 
        '-metadata', `Grouping=${keywordsString}`, 
        '-metadata', `Subject=${keywordsString}`,  
        '-metadata', `Tags=${keywordsString}`,    
        
        '-y',
        outputPath // FFMPEG akan membuat file baru di sini
    ];

    try {
        await new Promise((resolve, reject) => {
            const ffmpegProcess = spawn(ffmpegPath, ffmpegArgs);
            let stderrOutput = '';
            ffmpegProcess.stderr.on('data', (data) => stderrOutput += data.toString());
            ffmpegProcess.on('close', (code) => {
                if (code !== 0) {
                    console.error(`FFMPEG Stderr (Tahap 1): ${stderrOutput}`);
                    return reject(new Error(`FFmpeg gagal (Tahap 1): ${stderrOutput.trim() || `kode ${code}`}`));
                }
                resolve();
            });
            ffmpegProcess.on('error', (err) => reject(new Error(`Gagal memulai FFmpeg (Tahap 1): ${err.message}`)));
        });
    } catch (ffmpegError) {
        console.error(`Gagal pada Tahap 1 (FFMPEG) untuk ${path.basename(inputPath)}:`, ffmpegError);
        throw ffmpegError; // Hentikan jika FFMPEG (penyalinan file) gagal
    }

    // --- PERBAIKAN: Jeda untuk File Lock (Race Condition) ---
    // Beri Windows 200ms untuk melepaskan kunci file setelah FFMPEG selesai.
    await new Promise(resolve => setTimeout(resolve, 200));
    // --- AKHIR PERBAIKAN ---


    // --- TAHAP 2: Gunakan EXIFTOOL untuk menambahkan metadata XMP ke file yang SAMA ---
    const tagsToWrite = {
        'XMP-dc:Title': title, 
        'XMP-dc:Subject': keywordsArray,
        'IPTC:Caption-Abstract': description, // Tag deskripsi standar
    };

    // Hapus tag deskripsi jika null/undefined (agar tidak menulis tag kosong)
    if (!description) {
        delete tagsToWrite['IPTC:Caption-Abstract'];
    }

    try {
        // Kita modifikasi file di outputPath yang baru saja dibuat FFMPEG
        // Hanya gunakan argumen '-overwrite_original', BUKAN tag pseudo
        await exiftool.write(outputPath, tagsToWrite, ['-overwrite_original']);
    } catch (exifError) {
        // --- PERBAIKAN: JANGAN LEMPAR ERROR KECUALI BatchCluster MATI ---
        // Jika Tahap 1 (FFMPEG) berhasil, kita anggap file SUKSES dibuat.
        // Cukup catat peringatan bahwa metadata XMP gagal ditulis.
        console.warn(`Peringatan: Exiftool (Tahap 2) gagal. Metadata XMP mungkin tidak tertulis di ${path.basename(outputPath)}. Error: ${exifError.message}`);

        // --- PENTING: Penanganan "Gagal Terus" ---
        // Jika error-nya adalah "BatchCluster has ended", KITA HARUS GAGAL.
        // Jika tidak, file akan ditandai SUKSES padahal exiftool sudah mati.
        if (exifError.message.includes('BatchCluster has ended')) {
             throw exifError;
        }
        // Untuk error exiftool minor lainnya, kita abaikan dan anggap sukses.
    }
}

module.exports = { embedMetadata };