const axios = require('axios');

/**
 * Melakukan polling pada operasi video yang sedang berjalan sampai selesai atau timeout.
 * @param {string} apiKey - Kunci API Google AI Studio.
 * @param {object} operation - Objek operasi yang didapat dari permintaan awal.
 * @param {function} sendUpdate - Fungsi untuk mengirim log update ke UI.
 * @returns {Promise<object>} Objek hasil operasi yang telah selesai.
 */
const pollOperation = async (apiKey, operation, sendUpdate) => {
    let currentOperation = operation;
    const maxAttempts = 90; // Poll selama 15 menit (90 * 10 detik)
    const headers = { 'x-goog-api-key': apiKey }; // Header untuk autentikasi

    for (let i = 0; i < maxAttempts; i++) {
        if (currentOperation.done) {
            sendUpdate('info', 'Operasi pembuatan video selesai.');
            return currentOperation;
        }
        sendUpdate('info', `Pekerjaan sedang berjalan. Memeriksa status dalam 10 detik... (${i + 1}/${maxAttempts})`);
        await new Promise(resolve => setTimeout(resolve, 10000)); // Jeda 10 detik
        try {
            // FIX: Hapus API key dari URL dan gunakan header untuk polling
            const pollUrl = `https://generativelanguage.googleapis.com/v1/${currentOperation.name}`;
            const response = await axios.get(pollUrl, { headers });
            currentOperation = response.data;
        } catch (error) {
            const errorMessage = error.response?.data?.error?.message || error.message;
            console.error("Error saat polling status operasi:", errorMessage);
            throw new Error(`Gagal memeriksa status pembuatan video: ${errorMessage}`);
        }
    }
    throw new Error("Timeout: Pembuatan video memakan waktu terlalu lama.");
};

/**
 * Membuat video dari prompt teks menggunakan Google AI Studio.
 * @returns {Promise<Buffer>} Buffer data video yang telah selesai.
 */
async function generateVideoFromText({ apiKey, model, prompt, length, aspectRatio, mute }, sendUpdate) {
    if (!apiKey) throw new Error("API Key Google AI Studio harus diisi.");
    sendUpdate('info', "Mempersiapkan permintaan Text-to-Video ke Google AI...");
    
    // FIX: Gunakan header untuk autentikasi, sesuai praktik terbaik
    const headers = {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
    };

    const config = {
        aspect_ratio: aspectRatio.includes('16:9') ? "16:9" : "9:16", // Disesuaikan untuk mendukung potret
        number_of_videos: 1,
        duration_seconds: length,
        mute: mute
    };

    const requestPayload = {
        model: `models/${model}`,
        prompt: prompt,
        config: config,
    };
    
    // FIX: Hapus API key dari URL
    const apiUrl = `https://generativelanguage.googleapis.com/v1/models/${model}:generateVideos`;

    sendUpdate('info', `Mengirim permintaan ke Google AI Studio untuk model: ${model}...`);
    
    let initialOperation;
    try {
        // FIX: Tambahkan headers ke permintaan POST
        const response = await axios.post(apiUrl, requestPayload, { headers });
        initialOperation = response.data;
    } catch (error) {
        const errorMessage = error.response?.data?.error?.message || error.message;
        throw new Error(`Gagal memulai pembuatan video: ${errorMessage}`);
    }

    const completedOperation = await pollOperation(apiKey, initialOperation, sendUpdate);

    if (completedOperation.error) {
        throw new Error(`Pembuatan video gagal: ${completedOperation.error.message}`);
    }

    const videoUri = completedOperation.response?.generatedVideos?.[0]?.video?.uri;
    if (!videoUri) {
        throw new Error("Pembuatan video selesai tetapi tidak ada URI video yang ditemukan.");
    }

    sendUpdate('info', `Video berhasil dibuat. Mengunduh dari URI...`);
    // FIX: Hapus API key dari URL dan gunakan header untuk mengunduh
    const downloadUrl = `https://generativelanguage.googleapis.com/v1/${videoUri}?alt=media`;
    const videoResponse = await axios.get(downloadUrl, { 
        headers: { 'x-goog-api-key': apiKey },
        responseType: 'arraybuffer' 
    });
    
    return Buffer.from(videoResponse.data);
}

/**
 * Membuat video dari gambar menggunakan Google AI Studio.
 * @returns {Promise<Buffer>} Buffer data video yang telah selesai.
 */
async function generateVideoFromImage({ apiKey, model, prompt, imageBuffer, mimeType, length, aspectRatio }, sendUpdate) {
    if (!apiKey) throw new Error("API Key Google AI Studio harus diisi.");
    sendUpdate('info', "Mempersiapkan permintaan Image-to-Video ke Google AI...");
    
    // FIX: Gunakan header untuk autentikasi
    const headers = {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
    };

    const config = {
        aspect_ratio: aspectRatio.includes('16:9') ? "16:9" : "9:16",
        number_of_videos: 1,
        duration_seconds: length,
    };

    const imagePart = {
        inlineData: {
            data: imageBuffer.toString("base64"),
            mimeType: mimeType,
        },
    };

    const requestPayload = {
        model: `models/${model}`,
        image: imagePart,
        config: config
    };

    if (prompt) {
        requestPayload.prompt = prompt;
    }

    // FIX: Hapus API key dari URL
    const apiUrl = `https://generativelanguage.googleapis.com/v1/models/${model}:generateVideos`;
    
    sendUpdate('info', `Mengirim permintaan ke AI Studio (Gambar ke Video)...`);
    let initialOperation;
    try {
        // FIX: Tambahkan headers ke permintaan POST
        const response = await axios.post(apiUrl, requestPayload, { headers });
        initialOperation = response.data;
    } catch (error) {
        const errorMessage = error.response?.data?.error?.message || error.message;
        throw new Error(`Gagal memulai pembuatan video dari gambar: ${errorMessage}`);
    }

    const completedOperation = await pollOperation(apiKey, initialOperation, sendUpdate);

    if (completedOperation.error) {
        throw new Error(`Pembuatan video gagal: ${completedOperation.error.message}`);
    }

    const videoUri = completedOperation.response?.generatedVideos?.[0]?.video?.uri;
    if (!videoUri) {
        throw new Error("Pembuatan video selesai tetapi tidak ada URI video yang ditemukan.");
    }

    sendUpdate('info', `Video berhasil dibuat. Mengunduh dari URI...`);
    // FIX: Hapus API key dari URL dan gunakan header untuk mengunduh
    const downloadUrl = `https://generativelanguage.googleapis.com/v1/${videoUri}?alt=media`;
    const videoResponse = await axios.get(downloadUrl, { 
        headers: { 'x-goog-api-key': apiKey },
        responseType: 'arraybuffer' 
    });

    return Buffer.from(videoResponse.data);
}

module.exports = { generateVideoFromText, generateVideoFromImage };
