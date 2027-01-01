import { describe, expect, it } from 'vitest';
import share from './BackgroundShareService';
const config = { type: 'preset', value: '/backgrounds/cyberpunk.png', blur: 3, opacity: 0.8 };
const archive = (value, version = 1) => JSON.stringify({ _type: 'chat-buddy-background', _version: version, config: value });

describe('R26 background configuration share', () => {
    it('keeps a legitimate old version-one preset file readable', async () => {
        await expect(share.importConfig(archive(config))).resolves.toMatchObject(config);
    });
    it('rejects an unknown share version and invalid visual fields', async () => {
        await expect(share.importConfig(archive(config, 2))).rejects.toThrow();
        await expect(share.importConfig(archive({ ...config, opacity: 'garbage', colors: {} }))).rejects.toThrow();
    });
    it('does not overwrite a background with a custom-image placeholder whose bytes are intentionally omitted', async () => {
        await expect(share.importConfig(archive({ ...config, type: 'custom', value: null }))).rejects.toThrow();
    });
    it('can apply a version-one custom style without replacing the currently selected local image', async () => {
        const local = { type: 'custom', value: 'img-owned', blur: 0 };
        await expect(share.importConfig(archive({ ...config, type: 'custom', value: null }), { currentConfig: local }))
            .resolves.toMatchObject({ type: 'custom', value: 'img-owned', blur: 3, opacity: 0.8 });
    });
});
