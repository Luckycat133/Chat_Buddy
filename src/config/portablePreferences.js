// Separate cross-platform settings transfer, not a full account or Web v2 backup.
import { UI_LANGUAGE_KEY as uiKey, AI_LANGUAGE_KEY as aiKey, THEME_KEY as themeKey } from './preferenceAuthority.js';
import { readUiPreferenceSnapshot, UI_SYSTEM_SENTINEL } from './uiPreferencesStore.js';
const format = 'chat-buddy.preferences';
export function validatePortablePreferences(value) {
    const fields = ['format', 'version', 'uiLanguage', 'aiLanguage', 'themeMode', 'oledEnabled', 'animationIntensity'];
    if (!value || typeof value !== 'object' || Object.keys(value).length !== fields.length
        || !fields.every(key => Object.hasOwn(value, key))
        || value.format !== format || value.version !== 1
        || !['en', 'zh', 'system'].includes(value.uiLanguage)
        || !['en', 'zh', 'auto'].includes(value.aiLanguage)
        || !['dark', 'light', 'system'].includes(value.themeMode)
        || typeof value.oledEnabled !== 'boolean'
        || !['none', 'subtle', 'standard', 'intense'].includes(value.animationIntensity)) {
        throw new Error('invalid_portable_preferences');
    }
    return value;
}

export function buildPortablePreferences() {
    const {raw,view}=readUiPreferenceSnapshot();
    if(Object.values(raw).some(value=>value===undefined))throw new Error('preferences_read_failed');
    return {format,version:1,uiLanguage:view.uiLanguage,aiLanguage:view.aiLanguage,
        themeMode:view.theme.mode,oledEnabled:view.theme.oledEnabled,animationIntensity:view.theme.animationIntensity};
}
// The portable format does not replace local-only settings such as the chat background.
function themeForImport(raw) {
    if (raw === null) return {};
    let value;
    try { value = JSON.parse(raw); } catch { throw new Error('invalid_local_theme'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_local_theme');
    return value;
}

export function importPortablePreferences(value) {
    validatePortablePreferences(value);
    const previous = new Map([themeKey, uiKey, aiKey].map(key => [key, localStorage.getItem(key)]));
    const appearance = themeForImport(previous.get(themeKey));
    const writes = [
        [uiKey, JSON.stringify(value.uiLanguage === 'system' ? UI_SYSTEM_SENTINEL : value.uiLanguage)],
        [aiKey, JSON.stringify(value.aiLanguage)],
        [themeKey, JSON.stringify({ ...appearance, mode: value.themeMode,
            oledEnabled: value.oledEnabled, animationIntensity: value.animationIntensity })],
    ];
    const applied = [];
    try {
        for (const [key, next] of writes) {
            if (previous.get(key) === next) continue;
            localStorage.setItem(key, next);
            applied.push([key,next]);
        }
    } catch (error) {
        // Revisit only successful writes, in reverse: each intermediate state
        // fit the shared quota on the way in, so it fits on the way out.
        let incomplete=false;
        for (const [key,written] of applied.reverse()) {
            try {
                // An older/non-cooperating tab may have changed the key. Do
                // not overwrite that independent value during compensation.
                if(localStorage.getItem(key)!==written){incomplete=true;continue;}
                const oldValue=previous.get(key);
                if(oldValue===null)localStorage.removeItem(key);
                else localStorage.setItem(key,oldValue);
            }catch{incomplete=true;}
        }
        if(incomplete)throw new Error('backup_rollback_incomplete',{cause:error});
        throw error;
    }
    return 5;
}
export function downloadPortablePreferences() {
    const blob = new Blob([JSON.stringify(buildPortablePreferences())], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'chat-buddy-portable-preferences.json';
    document.body.appendChild(link);
    try { link.click(); } finally { link.remove(); URL.revokeObjectURL(url); }
}
