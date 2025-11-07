const fs = require('fs').promises;
const path = require('path');
const exiftool = require('exiftool-vendored').exiftool;

/**
 * Menyematkan metadata ke dalam file PNG menggunakan Exiftool (XMP).
 * Ini adalah metode yang andal yang dapat dibaca oleh Windows Explorer/macOS Finder.
 *
 * @param {string} inputPath - Path ke file PNG asli.
 * @param {string} outputPath - Path untuk menyimpan file PNG baru.
 * @param {string} title - Judul yang akan disematkan.
 * @param {string} keywords - Kata kunci yang dipisahkan titik koma.
 * @param {string} [description] - (BARU) Deskripsi opsional.
 * @returns {Promise<void>} Promise yang selesai ketika proses selesai.
 */
async function embedMetadata(inputPath, outputPath, title, keywords, description) {
    const keywordsArray = keywords.split(';').map(k => k.trim()).filter(k => k);
    
    // Pastikan direktori output ada
    await fs.mkdir(path.dirname(outputPath), { recursive: true });

    // --- PERBAIKKAN: Salin file ke output DAHULU ---
    try {
        await fs.copyFile(inputPath, outputPath);
    } catch (copyError) {
        console.error(`Gagal menyalin file ${path.basename(inputPath)} ke output:`, copyError);
        throw new Error(`Gagal menyalin file ke output: ${copyError.message}`);
    }
    // --- Akhir Perbaikan ---

    return embedExiftoolMetadata(outputPath, title, keywordsArray, description); // Modifikasi file di outputPath
}

/**
 * Fungsi internal untuk menyematkan metadata menggunakan Exiftool.
 * Menulis tag XMP-dc (Dublin Core) yang paling kompatibel.
 */
async function embedExiftoolMetadata(outputPath, title, keywordsArray, description) { // Sekarang menerima outputPath
    try {
        const tagsToWrite = {
            'XMP-dc:Title': title, // Digunakan oleh banyak sistem
            'Title': title, // Tag IPTC (beberapa pembaca PNG mendukungnya)
            ...(keywordsArray && keywordsArray.length > 0 && { 'XMP-dc:Subject': keywordsArray }), // Tag XMP
            ...(keywordsArray && keywordsArray.length > 0 && { 'Keywords': keywordsArray }), // Tag IPTC
            ...(description && { 'XMP-dc:Description': description }), // --- BARU: Tambahkan Deskripsi XMP
            ...(description && { 'Description': description }), // --- BARU: Tambahkan Deskripsi IPTC
            'overwrite_original_in_place': 1
        };
        
        // --- PERBAIKAN: Tambahkan argumen '-overwrite_original' ---
        // Ini memberitahu exiftool untuk tidak membuat file cadangan ._original
        const exiftoolArgs = ['-overwrite_original'];
        
        // Tulis metadata ke file yang SUDAH DISALIN di outputPath
        await exiftool.write(outputPath, tagsToWrite, exiftoolArgs);

        console.log(`Exiftool successfully wrote metadata to ${path.basename(outputPath)}`);

    } catch (error) {
        console.error(`Exiftool failed for ${path.basename(outputPath)}:`, error);
        throw new Error(`Exiftool failed to embed PNG metadata: ${error.message}`);
    }
}

module.exports = { embedMetadata };