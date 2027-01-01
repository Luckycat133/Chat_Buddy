/**
 * File utilities for handling file uploads and processing
 */

// Supported file types and their MIME types
export const SUPPORTED_FILE_TYPES = {
    'txt': { mime: 'text/plain', icon: '📄', category: 'text' },
    'md': { mime: 'text/markdown', icon: '📝', category: 'text' },
    'json': { mime: 'application/json', icon: '📋', category: 'code' },
    'js': { mime: 'application/javascript', icon: '⚡', category: 'code' },
    'ts': { mime: 'application/typescript', icon: '🔷', category: 'code' },
    'jsx': { mime: 'application/javascript', icon: '⚡', category: 'code' },
    'tsx': { mime: 'application/typescript', icon: '🔷', category: 'code' },
    'py': { mime: 'text/x-python', icon: '🐍', category: 'code' },
    'html': { mime: 'text/html', icon: '🌐', category: 'code' },
    'css': { mime: 'text/css', icon: '🎨', category: 'code' },
    'xml': { mime: 'application/xml', icon: '📰', category: 'code' },
    'csv': { mime: 'text/csv', icon: '📊', category: 'data' },
    'yaml': { mime: 'text/yaml', icon: '📑', category: 'config' },
    'yml': { mime: 'text/yaml', icon: '📑', category: 'config' }
};

// Allowed MIME types mapped to their valid extensions
// This maps both the primary MIME type and common variants
export const ALLOWED_MIME_TYPES = {
    'text/plain': ['txt', 'md', 'json', 'js', 'ts', 'jsx', 'tsx', 'py', 'html', 'css', 'xml', 'csv', 'yaml', 'yml'],
    'text/markdown': ['md'],
    'application/json': ['json'],
    'application/javascript': ['js', 'jsx'],
    'text/javascript': ['js', 'jsx'],
    'text/jsx': ['jsx'],
    'application/typescript': ['ts', 'tsx'],
    'text/typescript': ['ts', 'tsx'],
    'text/tsx': ['tsx'],
    'text/x-python': ['py'],
    'text/html': ['html'],
    'text/css': ['css'],
    'application/xml': ['xml'],
    'text/xml': ['xml'],
    'text/csv': ['csv'],
    'text/yaml': ['yaml', 'yml'],
    'application/x-yaml': ['yaml', 'yml']
};

// Set of allowed MIME types for quick lookup
const ALLOWED_MIME_SET = new Set(Object.keys(ALLOWED_MIME_TYPES));

// Maximum file size (5MB)
export const MAX_FILE_SIZE = 5 * 1024 * 1024;
export const TEXT_FILE_ACCEPT = Object.keys(SUPPORTED_FILE_TYPES).map(ext => '.' + ext).join(',');

/**
 * Get file extension from filename
 */
export function getFileExtension(filename) {
    return typeof filename === 'string' ? filename.split('.').pop()?.toLowerCase() || '' : '';
}

/**
 * Check if file type is supported
 */
export function isFileTypeSupported(filename) {
    const ext = getFileExtension(filename);
    return Object.hasOwn(SUPPORTED_FILE_TYPES, ext);
}

/**
 * Get file type info
 */
export function getFileTypeInfo(filename) {
    const ext = getFileExtension(filename);
    return Object.hasOwn(SUPPORTED_FILE_TYPES, ext) ? SUPPORTED_FILE_TYPES[ext] : { mime: 'application/octet-stream', icon: '📎', category: 'unknown' };
}

/**
 * Format file size for display
 */
export function formatFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

/**
 * Read file as text
 */
export function readFileAsText(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target.result);
        reader.onerror = reject;
        reader.readAsText(file);
    });
}

/**
 * Read file as base64
 */
export function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
    });
}

/**
 * Validate file for upload with security checks
 * Checks: file size, MIME type, extension, and MIME-extension consistency
 */
export function validateFile(file) {
    const errors = [];

    // Check file size
    if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.includes('\u0000') || !Number.isSafeInteger(file.size) || file.size < 0) {
        return { valid: false, errors: ['invalid_file'] };
    }
    if (file.size > MAX_FILE_SIZE) errors.push('file_too_large');

    // Check file extension
    const ext = getFileExtension(file.name);
    if (!isFileTypeSupported(file.name)) {
        errors.push('unsupported_file_type');
    }

    // Check MIME type is allowed
    const mimeType = typeof file.type === 'string' ? file.type.trim() : '';
    if (mimeType && !ALLOWED_MIME_SET.has(mimeType)) {
        errors.push('unsupported_mime_type');
    }

    // Check extension matches MIME type when the browser supplied a MIME value.
    const validExtensions = ALLOWED_MIME_SET.has(mimeType) ? ALLOWED_MIME_TYPES[mimeType] : null;
    if (validExtensions && ext && !validExtensions.includes(ext)) {
        errors.push('extension_mime_mismatch');
    }

    return {
        valid: errors.length === 0,
        errors
    };
}

/** Read exactly one bounded byte snapshot. The bytes that passed validation
 * are also the bytes decoded for storage; don't sniff one read and save another. */
async function readValidatedText(file) {
    let buffer;
    try {
        buffer = typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error);
            reader.onabort = () => reject(new Error('File read aborted'));
            reader.readAsArrayBuffer(file);
        });
        if (!buffer || typeof buffer.byteLength !== 'number' || buffer.byteLength !== file.size) {
            return { valid: false, errors: ['content_read_error'] };
        }
    } catch {
        return { valid: false, errors: ['content_read_error'] };
    }
    if (buffer.byteLength > MAX_FILE_SIZE) return { valid: false, errors: ['file_too_large'] };
    const bytes = new Uint8Array(buffer);
    // Every accepted extension is text, even if a browser supplied no MIME.
    // Check the entire bounded file, not only its first 8 KiB.
    if (bytes.includes(0)) return { valid: false, errors: ['binary_content_detected'] };
    let content;
    try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return { valid: false, errors: ['invalid_text_encoding'] };
    }
    if (getFileExtension(file.name) === 'json') {
        try { JSON.parse(content); }
        catch { return { valid: false, errors: ['invalid_json_content'] }; }
    }
    return { valid: true, errors: [], content };
}

/** Validate content using the same bounded text pipeline as actual upload. */
export async function validateFileContent(file) {
    const basic = validateFile(file);
    if (!basic.valid) return basic;
    const { valid, errors } = await readValidatedText(file);
    return { valid, errors };
}

export async function validateFileComprehensive(file) {
    return validateFileContent(file);
}

/** Existing Web text/code formats only. Both the file picker and local
 * knowledge base share this exact validation and metadata path. */
export async function processFileForChat(file) {
    const basic = validateFile(file);
    if (!basic.valid) throw new Error(basic.errors[0]);
    const result = await readValidatedText(file);
    if (!result.valid) throw new Error(result.errors[0]);
    const typeInfo = getFileTypeInfo(file.name);
    return {
        name: file.name,
        size: file.size,
        type: getFileExtension(file.name),
        mimeType: file.type,
        icon: typeInfo.icon,
        category: typeInfo.category,
        content: result.content,
        uploadedAt: new Date().toISOString()
    };
}

/**
 * Create a downloadable file from content
 */
export function downloadFile(filename, content, mimeType = 'text/plain') {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

/**
 * Extract text content for RAG indexing
 * Handles different file types appropriately
 */
export function extractTextContent(fileData) {
    const { content, type } = fileData;

    try {
        switch (type) {
            case 'json': {
                // Pretty print JSON for better readability
                const parsed = JSON.parse(content);
                return JSON.stringify(parsed, null, 2);
            }
            case 'csv':
                // CSV is already text
                return content;
            case 'html':
                // Strip HTML tags
                return content.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            default:
                return content;
        }
    } catch {
        return content;
    }
}
