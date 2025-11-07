const fs = require('fs').promises; // Gunakan fs.promises
const path = require('path');
const { XMLParser, XMLBuilder, XMLValidator } = require('fast-xml-parser');
const { spawn } = require('child_process');
const exiftool = require('exiftool-vendored').exiftool; // Gunakan exiftool yang dibundel

// Opsi XML tetap sama
const xmlOptions = {
    ignoreAttributes: false,
    format: true,
    suppressEmptyNode: true,
    processEntities: false,
    htmlEntities: false
};

/**
 * Menyematkan metadata ke dalam file vektor (SVG, AI, EPS).
 * SVG dimodifikasi langsung. AI dan EPS menggunakan Exiftool.
 * Format lain akan melempar error.
 *
 * @param {string} inputPath - Path ke file vektor asli.
 * @param {string} outputPath - Path untuk menyimpan file vektor baru.
 * @param {string} title - Judul yang akan disematkan.
 * @param {string} keywords - Kata kunci yang dipisahkan titik koma.
 * @param {string} [description] - (BARU) Deskripsi opsional.
 * @returns {Promise<void>} Promise yang selesai ketika proses selesai.
 * @throws {Error} Jika terjadi error atau format tidak didukung.
 */
async function embedMetadata(inputPath, outputPath, title, keywords, description) {
    const fileExt = path.extname(inputPath).toLowerCase();
    const keywordsArray = keywords.split(';').map(k => k.trim()).filter(k => k);

    // Pastikan direktori output ada
    await fs.mkdir(path.dirname(outputPath), { recursive: true });

    if (fileExt === '.svg') {
        // SVG ditangani secara berbeda (modifikasi XML), jadi tidak perlu salin dulu
        return embedSvgMetadata(inputPath, outputPath, title, keywordsArray, description);
    } else if (fileExt === '.ai' || fileExt === '.eps') {
        // --- PERBAIKAN: Salin file ke output DAHULU ---
        try {
            await fs.copyFile(inputPath, outputPath);
        } catch (copyError) {
            console.error(`Gagal menyalin file ${path.basename(inputPath)} ke output:`, copyError);
            throw new Error(`Gagal menyalin file ke output: ${copyError.message}`);
        }
        // --- Akhir Perbaikan ---
        return embedExiftoolMetadata(outputPath, title, keywordsArray, description); // Modifikasi file di outputPath
    } else {
        // Jika format tidak didukung sama sekali untuk embedding, lempar error
        // Penyalinan file jika gagal akan ditangani oleh index.js
        console.warn(`Format ${fileExt} not supported for metadata embedding.`);
        throw new Error(`Metadata embedding not supported for ${fileExt} format.`);
    }
}

/**
 * Fungsi internal untuk menyematkan metadata ke SVG.
 */
async function embedSvgMetadata(inputPath, outputPath, title, keywordsArray, description) {
     try {
        const svgContent = await fs.readFile(inputPath, 'utf-8');
        const validationResult = XMLValidator.validate(svgContent);
        if (validationResult !== true) {
            console.error("Invalid SVG XML:", validationResult.err);
            throw new Error(`Invalid SVG XML structure: ${validationResult.err.msg}`);
        }

        const parser = new XMLParser(xmlOptions);
        let svgObj = parser.parse(svgContent);

        if (!svgObj.svg) {
            throw new Error('Invalid SVG file: missing <svg> root element.');
        }

        const metadataNS = {
            "xmlns:rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
            "xmlns:dc": "http://purl.org/dc/elements/1.1/",
            "xmlns:cc": "http://creativecommons.org/ns#"
        };

        let metadataElement = svgObj.svg.metadata;
        if (!metadataElement) {
             metadataElement = {
                "rdf:RDF": {
                    "cc:Work": {
                        "@_rdf:about": "",
                        "dc:title": title,
                        "dc:description": description || "", // --- BARU ---
                        "dc:subject": {
                            "rdf:Bag": { "rdf:li": keywordsArray }
                        }
                    }
                }
            };
            svgObj.svg['@_xmlns:rdf'] = metadataNS['xmlns:rdf'];
            svgObj.svg['@_xmlns:dc'] = metadataNS['xmlns:dc'];
            svgObj.svg['@_xmlns:cc'] = metadataNS['xmlns:cc'];
        } else {
             if (!metadataElement['rdf:RDF']) metadataElement['rdf:RDF'] = {};
             if (!metadataElement['rdf:RDF']['cc:Work']) metadataElement['rdf:RDF']['cc:Work'] = {};
             const workElement = metadataElement['rdf:RDF']['cc:Work'];
             workElement['dc:title'] = title;
             workElement['dc:description'] = description || ""; // --- BARU ---
             if (!workElement['dc:subject']) workElement['dc:subject'] = {};
             if (!workElement['dc:subject']['rdf:Bag']) workElement['dc:subject']['rdf:Bag'] = {};
             if (keywordsArray && keywordsArray.length > 0) {
                 workElement['dc:subject']['rdf:Bag']['rdf:li'] = keywordsArray;
             } else {
                 delete workElement['dc:subject'];
             }

             if (!svgObj.svg['@_xmlns:rdf']) svgObj.svg['@_xmlns:rdf'] = metadataNS['xmlns:rdf'];
             if (!svgObj.svg['@_xmlns:dc']) svgObj.svg['@_xmlns:dc'] = metadataNS['xmlns:dc'];
             if (!svgObj.svg['@_xmlns:cc']) svgObj.svg['@_xmlns:cc'] = metadataNS['xmlns:cc'];
        }

        svgObj.svg.metadata = metadataElement;
        const builder = new XMLBuilder(xmlOptions);
        const updatedSvgContent = builder.build(svgObj);
        // Tulis file SVG yang sudah dimodifikasi ke outputPath
        await fs.writeFile(outputPath, updatedSvgContent, 'utf-8');
    } catch (error) {
        console.error(`Error processing SVG file ${path.basename(inputPath)}:`, error);
        throw new Error(`Failed to embed metadata in SVG: ${error.message}`);
    }
}

/**
 * Fungsi internal untuk menyematkan metadata menggunakan Exiftool.
 * Penting: Exiftool akan memodifikasi file di outputPath.
 */
async function embedExiftoolMetadata(outputPath, title, keywordsArray, description) { // Sekarang menerima outputPath
    try {
        const tagsToWrite = {
            'XMP-dc:Title': title,
            ...(keywordsArray && keywordsArray.length > 0 && { 'XMP-dc:Subject': keywordsArray }),
            ...(description && { 'XMP-dc:Description': description }), // --- BARU ---
            // Tambahkan flag ini agar Exiftool memodifikasi file target jika sudah ada
            'overwrite_original_in_place': 1
        };

        // --- PERBAIKAN: Tambahkan argumen '-overwrite_original' ---
        // Ini memberitahu exiftool untuk tidak membuat file cadangan ._original
        const exiftoolArgs = ['-overwrite_original'];

        // Jalankan write pada file yang SUDAH DISALIN di outputPath
        await exiftool.write(outputPath, tagsToWrite, exiftoolArgs); // Modifikasi file yang sudah disalin

        console.log(`Exiftool successfully wrote metadata to ${path.basename(outputPath)}`);

    } catch (error) {
        console.error(`Exiftool failed for ${path.basename(outputPath)}:`, error);
        throw new Error(`Exiftool failed to embed metadata: ${error.message}`);
    } finally {
        // Pertimbangkan memanggil exiftool.end() di index.js setelah semua batch selesai
    }
}

// Tutup proses Exiftool saat aplikasi Electron ditutup (opsional tapi baik)
// Anda bisa memanggil ini dari index.js saat event 'will-quit'
// async function cleanupExiftool() {
//     await exiftool.end();
// }

module.exports = { embedMetadata /*, cleanupExiftool */ };