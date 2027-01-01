import { DEFAULT_BACKGROUND } from '../themes';
import imageStorage from '../../../services/storage/ImageStorageService';
import { GLOBAL_BACKGROUND_KEY, CHAT_BACKGROUNDS_KEY, readBackgroundRecord, writeBackgroundRecord,
    withBackgroundMutation, withBackgroundConfigLock, withBackgroundMediaOperation, newBackgroundImageId,
    notifyBackgroundsChanged, isBackgroundRecord, disposeUnreferencedBackgroundImage } from '../../../services/storage/backgroundAuthority.js';
import { manualBackground, backgroundSelectionIdentity } from './backgroundConfig';

export function readBackgroundSettings() {
    return { globalTheme: readBackgroundRecord(GLOBAL_BACKGROUND_KEY, DEFAULT_BACKGROUND),
        chatBackgrounds: readBackgroundRecord(CHAT_BACKGROUNDS_KEY, {}) };
}
export const emptyBackgroundSettings = () => ({ globalTheme: DEFAULT_BACKGROUND, chatBackgrounds: {} });

function publishSettings({ chatId, personaId, patch, replace, remove, isCurrent, expectedSelection }) {
    if (!isCurrent()) return { status: 'cancelled' };
    const latest = readBackgroundSettings();
    const previous = manualBackground(latest, chatId, personaId);
    if (expectedSelection !== undefined && backgroundSelectionIdentity(previous) !== expectedSelection) {
        return { status: 'cancelled', reason: 'selection_changed' };
    }
    const next = replace ? patch : { ...previous, ...patch };
    if (!remove && !isBackgroundRecord(next)) throw new Error('background_storage_invalid');
    if (chatId == null) {
        writeBackgroundRecord(GLOBAL_BACKGROUND_KEY, next);
        latest.globalTheme = next;
    } else {
        const backgrounds = { ...latest.chatBackgrounds };
        if (remove) delete backgrounds[chatId];
        else Object.defineProperty(backgrounds, chatId, { value: next, enumerable: true, writable: true, configurable: true });
        writeBackgroundRecord(CHAT_BACKGROUNDS_KEY, backgrounds);
        latest.chatBackgrounds = backgrounds;
    }
    return { status: 'applied', settings: latest };
}

export async function commitBackground(options) {
    const result = await withBackgroundMutation(() => publishSettings(options));
    if (result.status === 'applied') notifyBackgroundsChanged(false);
    return result;
}

export async function commitCustomBackground(options, data) {
    const result = await withBackgroundMediaOperation(async () => {
        if (!options.isCurrent()) return { status: 'cancelled' };
        const id = newBackgroundImageId();
        await imageStorage.saveImage(id, data);
        let applied = false;
        try {
            const receipt = await withBackgroundConfigLock(() => publishSettings({ ...options,
                patch: { type: 'custom', value: id }, replace: false, remove: false }));
            applied = receipt.status === 'applied';
            return receipt;
        } finally {
            if (!applied) {
                // Only the ID generated for this operation is disposable.
                // Old/shared/backup image rows are never garbage-collected.
                try { await disposeUnreferencedBackgroundImage(id, key => imageStorage.deleteImage(key)); } catch (error) { console.warn('[BackgroundSettings] New unreferenced image retained:', error); }
            }
        }
    });
    if (result.status === 'applied') notifyBackgroundsChanged(false);
    return result;
}
