/** Existing version-one settings share, deliberately not an image backup. */
import { shareableBackground, validateSharedBackground } from './backgroundConfig';
const MAGIC_TYPE = 'chat-buddy-background';
const MAX_SHARE_BYTES = 64 * 1024;

class BackgroundShareService {
    exportConfig(config) {
        const payload = { _type: MAGIC_TYPE, _version: 1, _exportedAt: new Date().toISOString(), config: shareableBackground(config) };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `chat-buddy-bg-${Date.now()}.json`;
        document.body.appendChild(a);
        try { a.click(); } finally { a.remove(); setTimeout(() => URL.revokeObjectURL(url), 0); }
    }

    async importConfig(jsonStr, { currentConfig } = {}) {
        if (typeof jsonStr !== 'string' || new TextEncoder().encode(jsonStr).byteLength > MAX_SHARE_BYTES) throw new Error('background_import_error');
        let parsed;
        try { parsed = JSON.parse(jsonStr); } catch { throw new Error('background_import_error'); }
        if (parsed?._type !== MAGIC_TYPE || parsed._version !== 1) throw new Error('background_import_error');
        return validateSharedBackground(parsed.config, currentConfig);
    }
}
export { MAX_SHARE_BYTES };
export default new BackgroundShareService();
