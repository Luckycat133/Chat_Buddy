export const MAX_BACKGROUND_FILE_BYTES = 10 * 1024 * 1024;
/** Existing image size and JPEG quality; every async failure settles. */
export async function compressBackgroundImage(file) {
    if (!file || !Number.isSafeInteger(file.size) || file.size < 1 || file.type && !file.type.startsWith('image/')) throw new Error('background_upload_error');
    if (file.size > MAX_BACKGROUND_FILE_BYTES) throw new Error('background_upload_too_large');
    const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = event => resolve(event.target.result);
        reader.onerror = () => reject(new Error('background_upload_error'));
        reader.onabort = reader.onerror;
        try { reader.readAsDataURL(file); } catch (error) { reject(error); }
    });
    return new Promise((resolve, reject) => {
        const img = new window.Image();
        img.onload = () => {
            try {
                const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
                if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error('background_upload_error');
                const ratio = Math.min(1, 1920 / w, 1080 / h);
                const width = Math.max(1, Math.round(w * ratio)), height = Math.max(1, Math.round(h * ratio));
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                if (!ctx) throw new Error('background_upload_error');
                ctx.drawImage(img, 0, 0, width, height);
                const output = canvas.toDataURL('image/jpeg', 0.85);
                if (typeof output !== 'string' || !output.startsWith('data:image/jpeg;base64,') || output.length <= 23) throw new Error('background_upload_error');
                resolve(output);
            } catch (error) { reject(error); }
        };
        img.onerror = () => reject(new Error('background_upload_error'));
        try { img.src = data; } catch (error) { reject(error); }
    });
}
