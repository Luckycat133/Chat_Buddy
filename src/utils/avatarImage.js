/** One local raster pipeline for the quick selector and advanced crop. File
 * bytes remain in this dialog; no upload, provider request or persisted
 * temporary URL. Respect the existing quick/advanced encoded size budgets. */
export const QUICK_AVATAR_LIMIT = 2 * 1024 * 1024;
export const CROP_AVATAR_LIMIT = 5 * 1024 * 1024;
export const AVATAR_ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,image/avif';
const imageTypes = new Set(AVATAR_ACCEPT.split(',').concat('image/jpg'));
const MAX_DECODED_PIXELS = 32 * 1024 * 1024;
const abortError = () => new DOMException('Avatar selection cancelled', 'AbortError');

function readFile(file, signal) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        let done = false;
        const finish = (fn, value) => {
            if (done) return;
            done = true;
            reader.onload = reader.onerror = reader.onabort = null;
            signal?.removeEventListener('abort', cancel);
            fn(value);
        };
        const cancel = () => {
            finish(reject, abortError());
            if (reader.readyState === 1) try { reader.abort(); } catch { /* already ended */ }
        };
        if (signal?.aborted) { cancel(); return; }
        signal?.addEventListener('abort', cancel, { once: true });
        reader.onerror = () => finish(reject, new Error('avatar_read_failed'));
        reader.onabort = () => finish(reject, abortError());
        reader.onload = event => {
            const source = reader.result ?? event?.target?.result;
            if (typeof source !== 'string' || !source.startsWith('data:image/')) {
                finish(reject, new Error('avatar_read_failed'));
            } else finish(resolve, source);
        };
        try { reader.readAsDataURL(file); } catch { finish(reject, new Error('avatar_read_failed')); }
    });
}

function decode(source, signal) {
    return new Promise((resolve, reject) => {
        const image = new Image();
        let done = false;
        const finish = (fn, value) => {
            if (done) return;
            done = true;
            image.onload = image.onerror = null;
            signal?.removeEventListener('abort', cancel);
            fn(value);
        };
        const cancel = () => { finish(reject, abortError()); try { image.src = ''; } catch { /* detached */ } };
        if (signal?.aborted) { cancel(); return; }
        signal?.addEventListener('abort', cancel, { once: true });
        image.onerror = () => finish(reject, new Error('avatar_decode_failed'));
        image.onload = () => {
            const width = image.naturalWidth, height = image.naturalHeight;
            if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
                finish(reject, new Error('avatar_decode_failed')); return;
            }
            if (width * height > MAX_DECODED_PIXELS) { finish(reject, new Error('avatar_dimensions_too_large')); return; }
            finish(resolve, { image, source, width, height });
        };
        try { image.src = source; } catch { finish(reject, new Error('avatar_decode_failed')); }
    });
}

export async function decodeAvatarFile(file, limit, signal) {
    if (!file || !imageTypes.has(file.type)) throw new Error('avatar_unsupported_type');
    if (!file.size || file.size > limit) throw new Error('avatar_file_size');
    const source = await readFile(file, signal);
    return decode(source, signal);
}

function canvasResult(width, height, quality, draw) {
    try {
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('missing canvas');
        // JPEG doesn't retain alpha; use an explicit neutral background.
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, width, height);
        draw(context);
        const result = canvas.toDataURL('image/jpeg', quality);
        if (typeof result !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(result)) throw new Error('invalid canvas result');
        return result;
    } catch { throw new Error('avatar_render_failed'); }
}

export function resizeAvatar(decoded) {
    const scale = Math.min(1, 200 / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    return canvasResult(width, height, 0.85, ctx => ctx.drawImage(decoded.image, 0, 0, width, height));
}

export function centeredAvatarCrop(decoded, zoom = 1) {
    const scale = Math.max(1, Math.min(2, Number(zoom) || 1));
    const size = Math.min(decoded.width, decoded.height) / scale;
    return { x: (decoded.width - size) / 2, y: (decoded.height - size) / 2, size };
}

export function renderAvatarCrop(decoded, zoom) {
    const { x, y, size } = centeredAvatarCrop(decoded, zoom);
    return canvasResult(256, 256, 0.9, ctx =>
        ctx.drawImage(decoded.image, x, y, size, size, 0, 0, 256, 256));
}
