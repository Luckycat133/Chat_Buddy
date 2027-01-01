import { MAX_PORTABLE_BACKUP_BYTES, PortableAttachmentSchema } from '../../shared/contracts/portable-backup';

const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg'];

// Check the bounded encoded length and byte count without decoding or
// making a network request. The browser remains the actual image decoder.
function encodedByteLength(value, allowUnpadded = false) {
    if (typeof value !== 'string' || !value.length || value.length > MAX_PORTABLE_BACKUP_BYTES ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
    const remainder = value.length % 4;
    if (remainder === 1 || (remainder !== 0 && (padding || !allowUnpadded))) return null;
    return Math.floor(value.length / 4 * 3) - padding;
}

function inlineImage(mimeType, contentBase64, byteLength, allowUnpadded = false) {
    if (!IMAGE_MIME_TYPES.includes(mimeType)) return null;
    const bytes = encodedByteLength(contentBase64, allowUnpadded);
    if (bytes === null || (byteLength !== undefined && byteLength !== bytes)) return null;
    return `data:${mimeType};base64,${contentBase64}`;
}

export function safeInlineImageData(value) {
    if (typeof value !== 'string' || value.length > MAX_PORTABLE_BACKUP_BYTES + 32) return null;
    for (const mimeType of IMAGE_MIME_TYPES) {
        const prefix = `data:${mimeType};base64,`;
        // Legacy browser/inline data URIs may be valid without padding.
        // Typed cloud attachments still require their exact declared length.
        if (value.startsWith(prefix)) return inlineImage(mimeType, value.slice(prefix.length), undefined, true);
    }
    return null;
}

function attachmentView(value, fallbackId) {
    const parsed = PortableAttachmentSchema.safeParse(value);
    if (!parsed.success) {
        // An archive may still reference missing media. Preserve its label,
        // but do not interpret arbitrary live structured payloads as data.
        const id = fallbackId ?? (typeof value?.id === 'string' && value.id.length <= 256 ? value.id : null);
        if (!id) return null;
        return { id, name: id, src: null };
    }
    const asset = parsed.data;
    return { id: asset.id, name: asset.name || asset.id,
        src: inlineImage(asset.mimeType, asset.contentBase64, asset.byteLength, true) };
}

export function localBackupMedia(imagesById, message) {
    const ids = new Set(Array.isArray(message.attachmentIds)
        ? message.attachmentIds.filter(id => typeof id === 'string') : []);
    if (message.content.startsWith('[IMG:') && message.content.endsWith(']')) ids.add(message.content.slice(5, -1));
    if (message.content.startsWith('[FILE]')) ids.add(message.content.slice(6).trim());
    return [...ids].map((id, index) => {
        const name = /^data:/i.test(id) ? `inline-image-${index}` : id;
        return { id: name, name, src: safeInlineImageData(imagesById.get(id) ?? id) };
    });
}

function cloudImageBody(message, media) {
    // An older image message may itself carry a data URI rather than an
    // attachment manifest. Never print the binary body or fetch a remote
    // source; show a bounded safe image or an explicit placeholder instead.
    if (message.kind !== 'image' || typeof message.content !== 'string' || !/^data:image\//i.test(message.content)) {
        return { media, showContent: true };
    }
    const src = safeInlineImageData(message.content);
    if (src && !media.some(item => item.src && item.src.replace(/=+$/, '') === src.replace(/=+$/, ''))) {
        media = [...media, { id: 'inline-content', name: 'inline-image', src }];
    } else if (!src && !media.length) {
        media = [{ id: 'inline-content', name: 'inline-image', src: null }];
    }
    return { media, showContent: false };
}

export function archiveCloudMedia(attachmentsById, message) {
    const media = (message.attachmentIds ?? []).map(id => attachmentView(attachmentsById.get(id), id));
    return cloudImageBody(message, media);
}

export function liveCloudMedia(message) {
    const refs = message.structuredPayload?.attachments;
    const media = Array.isArray(refs) ? refs.flatMap(value => {
        const asset = attachmentView(value);
        return asset ? [asset] : [];
    }) : [];
    return cloudImageBody(message, media);
}
