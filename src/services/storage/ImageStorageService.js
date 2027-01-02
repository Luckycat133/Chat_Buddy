/** Existing image row format; receipts only after native IDB completion. */
import { imageStoreSchema, isBrowserIndexedDBAvailable, openDatabase } from './indexedDB.js';
import { GLOBAL_BACKGROUND_KEY, CHAT_BACKGROUNDS_KEY, BACKGROUND_MIGRATION_HINT,
    readBackgroundRecord, writeBackgroundRecord, isCustomInline, withBackgroundConfigLock, withBackgroundMediaOperation,
    newBackgroundImageId, notifyBackgroundsChanged, disposeUnreferencedBackgroundImage } from './backgroundAuthority.js';

function imageTransaction(db, mode, requestFor, resultFor) {
    if (!db) return Promise.reject(new Error('Image storage unavailable'));
    return new Promise((resolve, reject) => {
        const tx = db.transaction(imageStoreSchema.storeName, mode);
        let result, failure;
        const abort = error => {
            failure = error;
            try { tx.abort(); } catch { reject(error); }
        };
        tx.oncomplete = () => failure ? reject(failure) : resolve(result);
        tx.onabort = () => reject(failure || tx.error || new Error('Image transaction aborted'));
        tx.onerror = event => abort(event?.target?.error || tx.error || new Error('Image transaction failed'));
        try {
            const request = requestFor(tx.objectStore(imageStoreSchema.storeName));
            request.onsuccess = () => {
                try { result = resultFor(request); } catch (error) { abort(error); }
            };
            // A result for writes need not depend on an IDB request payload.
            // Tests and legacy request mocks can commit without onsuccess.
            if (mode === 'readwrite') result = resultFor(request);
        } catch (error) { abort(error); }
    });
}

class ImageStorageService {
    async init() {
        if (!isBrowserIndexedDBAvailable()) return null;
        if (!this._initPromise) {
            const opening = openDatabase(imageStoreSchema, { rejectBlocked: true });
            this._initPromise = opening;
            const reset = () => { if (this._initPromise === opening) this._initPromise = null; };
            opening.then(db => {
                if (!db) { reset(); return; }
                db.onversionchange = () => { db.close(); reset(); };
                db.onclose = reset;
            }, reset);
        }
        return this._initPromise;
    }

    async saveImage(id, base64) {
        return imageTransaction(await this.init(), 'readwrite',
            store => store.put({ id, data: base64, savedAt: Date.now() }), () => id);
    }
    async getImage(id) {
        return imageTransaction(await this.init(), 'readonly', store => store.get(id),
            request => typeof request.result?.data === 'string' && request.result.data ? request.result.data : null);
    }
    async deleteImage(id) {
        return imageTransaction(await this.init(), 'readwrite', store => store.delete(id), () => undefined);
    }

    /** Migrate actual inline bytes, never trust a restored historical 'done'
     * hint. Publish each committed image independently. Compare the current
     * configuration just before replacing it and compensate only our new,
     * unreferenced image if that publication did not happen. */
    async migrateFromLocalStorage() {
        let changed = false;
        try {
            // The actual configuration, not the historical hint, determines
            // whether migration has work. A normal startup with no inline
            // bytes must not acquire a maintenance mutation permit merely
            // to create an optional hint or compete with a user's import.
            const initialGlobal = readBackgroundRecord(GLOBAL_BACKGROUND_KEY, null);
            const initialChats = readBackgroundRecord(CHAT_BACKGROUNDS_KEY, {});
            if (!isCustomInline(initialGlobal) &&
                !Object.values(initialChats).some(isCustomInline)) return { ok: true, pending: false };
            const result = await withBackgroundMediaOperation(async () => {
                const global = readBackgroundRecord(GLOBAL_BACKGROUND_KEY, null);
                const chats = readBackgroundRecord(CHAT_BACKGROUNDS_KEY, {});
                const migrate = async (key, chatId, oldConfig) => {
                    if (!isCustomInline(oldConfig)) return;
                    const id = newBackgroundImageId();
                    await this.saveImage(id, oldConfig.value);
                    let published = false;
                    try {
                        await withBackgroundConfigLock(() => {
                            const current = readBackgroundRecord(key, chatId === null ? null : {});
                            const cfg = chatId === null ? current : (Object.hasOwn(current, chatId) ? current[chatId] : null);
                            if (!isCustomInline(cfg) || cfg.value !== oldConfig.value) return;
                            const reference = { ...cfg, value: id };
                            writeBackgroundRecord(key, chatId === null ? reference : { ...current, [chatId]: reference });
                            published = true;
                            changed = true;
                        });
                    } finally {
                        if (!published) {
                            try { await disposeUnreferencedBackgroundImage(id, key => this.deleteImage(key)); }
                            catch (error) { console.warn('[ImageStorageService] Unreferenced new image retained:', error); }
                        }
                    }
                };
                // A later failure cannot strand previously committed images
                // waiting for a final batch config write.
                await migrate(GLOBAL_BACKGROUND_KEY, null, global);
                for (const [chatId, cfg] of Object.entries(chats)) await migrate(CHAT_BACKGROUNDS_KEY, chatId, cfg);
                return withBackgroundConfigLock(() => {
                    const pending = isCustomInline(readBackgroundRecord(GLOBAL_BACKGROUND_KEY, null)) ||
                        Object.values(readBackgroundRecord(CHAT_BACKGROUNDS_KEY, {})).some(isCustomInline);
                    if (!pending && localStorage.getItem(BACKGROUND_MIGRATION_HINT) !== '1') localStorage.setItem(BACKGROUND_MIGRATION_HINT, '1');
                    return { ok: true, pending };
                });
            });
            return result;
        } catch (error) {
            console.warn('[ImageStorageService] Background migration did not complete:', error);
            return { ok: false, error };
        } finally {
            if (changed) notifyBackgroundsChanged(false);
        }
    }
}
export default new ImageStorageService();
