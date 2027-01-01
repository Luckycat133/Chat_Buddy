import { DEFAULT_BACKGROUND, BACKGROUND_THEMES, BACKGROUND_THEMES_ANIMATED } from '../themes';
import { INITIAL_PERSONAS } from '../../../data/personas';
import { TASK_AGENTS } from '../../../data/taskAgents';
import { isBackgroundRecord, isInlineBackgroundImage } from '../../../services/storage/backgroundAuthority.js';

const TYPES = new Set(['none', 'preset', 'animated', 'custom', 'video']);
const ANIMATIONS = new Set(['particles', 'aurora', 'rain', 'gradient']);
const presets = Object.values(BACKGROUND_THEMES).flat();
const animated = BACKGROUND_THEMES_ANIMATED.ANIMATED;
const personas = [...INITIAL_PERSONAS, ...TASK_AGENTS];
const finiteIn = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const color = value => typeof value === 'string' && value.length <= 100 &&
    /^(?:#[a-f0-9]{3,8}|rgba?\([\d.,%\s]+\)|hsla?\([\d.,%\s-]+\)|[a-z]+)$/i.test(value);
const colors = value => Array.isArray(value) && value.length > 0 && value.length <= 8 && value.every(color);
const optionalValue = value => value === undefined || value === null || value === '' || typeof value === 'string';

export function isBackgroundUrl(value) {
    if (typeof value !== 'string' || !value) return false;
    if (value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')) return true;
    try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol);
    } catch { return false; }
}
export const isStoredImageId = value => typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    !value.includes('\u0000') && !isInlineBackgroundImage(value) && !isBackgroundUrl(value) && !value.includes(':');
export const isDirectCustomImage = value => isInlineBackgroundImage(value) || isBackgroundUrl(value);
const presetUrl = value => presets.find(theme => theme.id === value)?.url || (isBackgroundUrl(value) ? value : null);
const animatedTheme = value => animated.find(theme => theme.id === value);

/** A projection only: unknown historical bytes remain in the original stores.
 * Never let invalid imported fields crash the background or its editor. */
export function projectBackground(config) {
    if (!isBackgroundRecord(config) || !TYPES.has(config.type)) return { ...DEFAULT_BACKGROUND };
    const out = {
        ...DEFAULT_BACKGROUND,
        type: config.type,
        value: typeof config.value === 'string' && config.value ? config.value : null,
        blur: finiteIn(config.blur, 0, 20) ? config.blur : 0,
        opacity: finiteIn(config.opacity, 0, 1) ? config.opacity : 1,
        overlayColor: color(config.overlayColor) ? config.overlayColor : DEFAULT_BACKGROUND.overlayColor,
        parallax: finiteIn(config.parallax, 0, 100) ? config.parallax : 0,
        autoSwitch: config.autoSwitch === true,
        dayValue: typeof config.dayValue === 'string' ? config.dayValue : '',
        nightValue: typeof config.nightValue === 'string' ? config.nightValue : '',
    };
    if (config.type === 'animated') {
        const known = animatedTheme(out.value);
        out.animationType = ANIMATIONS.has(config.animationType) ? config.animationType : (known?.animationType || 'particles');
        out.colors = colors(config.colors) ? config.colors : (known?.colors || ['#1a1a2e', '#16213e']);
    }
    if (config.type === 'none') out.value = null;
    return out;
}

// A delayed image/JSON selection is conditional on the manual selection
// it started from. Numeric visual adjustments can still rebase independently.
export function backgroundSelectionIdentity(raw) {
    const config = projectBackground(raw);
    return JSON.stringify([config.type, config.value]);
}

function personaBackground(personaId) {
    const persona = personas.find(row => row.id === personaId);
    const theme = presets.find(row => row.id === persona?.defaultBackgroundId);
    return theme ? { type: 'preset', value: theme.url, blur: 0, opacity: 0.6, overlayColor: '#000000' } : null;
}
export function manualBackground(settings, chatId, personaId) {
    if (chatId != null && Object.hasOwn(settings.chatBackgrounds, chatId) && isBackgroundRecord(settings.chatBackgrounds[chatId])) {
        return settings.chatBackgrounds[chatId];
    }
    return personaBackground(personaId) || settings.globalTheme;
}

/** Time switching is a display decision, not a storage mutation. Resolve
 * the already advertised preset IDs as well as their old URL form. */
export function effectiveBackground(rawConfig, isDay) {
    const config = projectBackground(rawConfig);
    const target = config.autoSwitch ? (isDay ? config.dayValue : config.nightValue) : null;
    if (config.type === 'preset') return { ...config, value: presetUrl(target) || presetUrl(config.value) };
    if (config.type === 'video') return { ...config, value: isBackgroundUrl(target) ? target : isBackgroundUrl(config.value) ? config.value : null };
    if (config.type === 'custom') {
        const valid = value => isStoredImageId(value) || isDirectCustomImage(value);
        return { ...config, value: valid(target) ? target : valid(config.value) ? config.value : null };
    }
    if (config.type === 'animated' && target) {
        const theme = animatedTheme(target);
        if (theme) return { ...config, value: theme.id, animationType: theme.animationType, colors: theme.colors };
    }
    return config;
}

export function referencedImageIds(settings) {
    const ids = new Set();
    for (const raw of [settings.globalTheme, ...Object.values(settings.chatBackgrounds)]) {
        const config = projectBackground(raw);
        if (config.type !== 'custom') continue;
        for (const value of [config.value, ...(config.autoSwitch ? [config.dayValue, config.nightValue] : [])]) {
            if (isStoredImageId(value)) ids.add(value);
        }
    }
    return [...ids].sort();
}

/** Version-one share files are settings, not an image archive. Preserve
 * their field names, accept old supported preset/animation URLs, and never
 * install the intentionally omitted custom-image reference. */
export function validateSharedBackground(raw, currentConfig) {
    if (!isBackgroundRecord(raw) || !TYPES.has(raw.type) || (raw.value != null && typeof raw.value !== 'string')) throw new Error('background_import_error');
    const out = { type: raw.type, value: raw.value ?? null };
    for (const [key, min, max] of [['blur', 0, 20], ['opacity', 0, 1], ['parallax', 0, 100]]) {
        if (Object.hasOwn(raw, key)) {
            if (!finiteIn(raw[key], min, max)) throw new Error('background_import_error');
            out[key] = raw[key];
        }
    }
    if (Object.hasOwn(raw, 'overlayColor')) {
        if (!color(raw.overlayColor)) throw new Error('background_import_error');
        out.overlayColor = raw.overlayColor;
    }
    if (Object.hasOwn(raw, 'autoSwitch')) {
        if (typeof raw.autoSwitch !== 'boolean') throw new Error('background_import_error');
        out.autoSwitch = raw.autoSwitch;
    }
    for (const key of ['dayValue', 'nightValue']) {
        if (!Object.hasOwn(raw, key)) continue;
        if (!optionalValue(raw[key])) throw new Error('background_import_error');
        if (raw.type === 'custom') continue; // never import another browser's local image references
        if (raw[key] && !(raw.type === 'animated' ? animatedTheme(raw[key]) : raw.type === 'preset' ? presetUrl(raw[key]) : isBackgroundUrl(raw[key]))) {
            throw new Error('background_import_error');
        }
        out[key] = raw[key];
    }
    if (Object.hasOwn(raw, 'colors') && !colors(raw.colors)) throw new Error('background_import_error');
    if (Object.hasOwn(raw, 'animationType') && !ANIMATIONS.has(raw.animationType)) throw new Error('background_import_error');
    if (raw.type === 'custom') {
        const current = projectBackground(currentConfig);
        if (raw.value != null || current.type !== 'custom' || !(isStoredImageId(current.value) || isDirectCustomImage(current.value))) {
            throw new Error('background_import_image_missing');
        }
        out.value = current.value;
        if (current.dayValue) out.dayValue = current.dayValue;
        if (current.nightValue) out.nightValue = current.nightValue;
    } else if (raw.type === 'preset') {
        if (!presetUrl(raw.value)) throw new Error('background_import_error');
    } else if (raw.type === 'video') {
        if (!isBackgroundUrl(raw.value)) throw new Error('background_import_error');
    } else if (raw.type === 'animated') {
        const known = animatedTheme(raw.value);
        if (raw.value != null && !known && !ANIMATIONS.has(raw.animationType)) throw new Error('background_import_error');
        if (raw.animationType || known) out.animationType = raw.animationType || known.animationType;
        if (raw.colors || known) out.colors = raw.colors || known.colors;
    } else out.value = null;
    return out;
}

export function shareableBackground(raw) {
    const config = projectBackground(raw);
    const output = { ...config };
    if (config.type === 'custom') {
        output.value = null;
        delete output.dayValue;
        delete output.nightValue;
    } else {
        // Stale local image IDs/data left in an old auto-switch field are
        // not meaningful to recipients and must not escape the style file.
        for (const key of ['dayValue', 'nightValue']) {
            if (output[key] && !(config.type === 'animated' ? animatedTheme(output[key]) : config.type === 'preset' ? presetUrl(output[key]) : isBackgroundUrl(output[key]))) delete output[key];
        }
    }
    return output;
}
