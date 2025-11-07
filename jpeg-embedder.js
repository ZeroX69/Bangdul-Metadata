const fs = require('fs').promises;
const path = require('path');
const exiftool = require('exiftool-vendored').exiftool;

/**
 * Menyematkan metadata ke dalam file JPEG menggunakan Exiftool (XMP).
 *
 * @param {string} inputPath - Path ke file JPEG asli.
 * @param {string} outputPath - Path untuk menyimpan file JPEG baru.
 * @param {string} title - Judul yang akan disematkan.
 * @param {string} keywords - Kata kunci yang dipisahkan titik koma.
 * @param {string | null} description - (BARU) Deskripsi opsional.
 * @returns {Promise<void>} Promise yang selesai ketika proses selesai.
 */
async function embedMetadata(inputPath, outputPath, title, keywords, description) {
    const keywordsArray = keywords.split(';').map(k => k.trim()).filter(k => k);
    
    // Pastikan direktori output ada
    await fs.mkdir(path.dirname(outputPath), { recursive: true });

    // 1. Salin file ke output DAHULU
    try {
        await fs.copyFile(inputPath, outputPath);
    } catch (copyError) {
        console.error(`Gagal menyalin file ${path.basename(inputPath)} ke output:`, copyError);
        throw new Error(`Gagal menyalin file ke output: ${copyError.message}`);
    }

    // --- PERBAIKAN: Jeda acak (jitter) untuk konkurensi ---
    // (Jeda acak singkat untuk mencegah semua worker menghantam exiftool pada milidetik yang sama)
    // const randomDelay = Math.floor(Math.random() * 500) + 50; // 50-550 ms
    // await new Promise(resolve => setTimeout(resolve, randomDelay));
    // --- DIHAPUS: Ini bukan masalah konkurensi, ini masalah konflik perintah.

    // 2. Modifikasi file yang ada di output
    return embedExiftoolMetadata(outputPath, title, keywordsArray, description);
}

/**
 * Fungsi internal untuk menyematkan metadata menggunakan Exiftool.
 * Menulis tag XMP-dc (Dublin Core) dan IPTC yang paling kompatibel.
 *
 * @param {string} outputPath - Path ke file yang AKAN DIMODIFIKASI.
 * @param {string} title - Judul.
 * @param {string[]} keywordsArray - Array kata kunci.
 * @param {string | null} description - Deskripsi.
 */
async function embedExiftoolMetadata(outputPath, title, keywordsArray, description) {
    try {
        // --- PERBAIKAN: Perintah Ringkas ---
        // Kita hanya akan menulis tag yang paling penting untuk kompatibilitas
        // dan menghindari perintah yang terlalu panjang.
        const tagsToWrite = {
            'XMP-dc:Title': title,
            ...(keywordsArray && keywordsArray.length > 0 && { 'XMP-dc:Subject': keywordsArray }),

            // --- PERBAIKAN: Hanya gunakan DUA tag deskripsi ---
            ...(description && { 'IPTC:Caption-Abstract': description }), // Tag utama untuk Windows/Adobe
            ...(description && { 'XMP-dc:Description': description }), // Tag XMP standar
            // --- AKHIR PERBAIKAN ---

            // --- PERBAIKAN: HAPUS PERINTAH YANG BERKONFLIK ---
            // 'overwrite_original_in_place': 1 // <-- DIHAPUS: Ini berkonflik dengan exiftoolArgs
        };
        
        // Gunakan HANYA argumen baris perintah untuk menimpa, BUKAN tag pseudo.
        // Ini adalah cara yang benar dan tidak akan crash.
        const exiftoolArgs = ['-overwrite_original'];

        // Tulis metadata ke file yang SUDAH DISALIN di outputPath
        await exiftool.write(outputPath, tagsToWrite, exiftoolArgs);

        // console.log(`Exiftool successfully wrote metadata to ${path.basename(outputPath)}`);

    } catch (error) {
        console.error(`Exiftool failed for ${path.basename(outputPath)}:`, error);
        throw new Error(`Exiftool failed to embed JPEG metadata: ${error.message}`);
    }
}

module.exports = { embedMetadata };