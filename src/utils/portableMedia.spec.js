import { describe, expect, it } from 'vitest';
import { archiveCloudMedia, liveCloudMedia, localBackupMedia, safeInlineImageData } from './portableMedia';
import { readRestoredCursor, restoredConversationPath } from './restoredMessages';

const png = 'data:image/png;base64,YWJjZA==';
const valid = { id: 'a', name: 'first.png', mimeType: 'image/png', byteLength: 4, contentBase64: 'YWJjZA==' };
const message = { kind: 'image', content: 'Caption', attachmentIds: ['a'] };

describe('read-only portable media projection', () => {
    it('only projects bounded embedded PNG/JPEG and retains legitimate unpadded legacy data URIs', () => {
        expect(safeInlineImageData(png)).toBe(png);
        expect(safeInlineImageData('data:image/jpeg;base64,YQ')).toBe('data:image/jpeg;base64,YQ');
        for (const invalid of [
            'https://example.invalid/picture.png', 'blob:example', 'data:image/svg+xml;base64,YQ==',
            'data:text/html;base64,YQ==', 'data:image/png;base64,Y===', 'data:image/png;base64,Y',
            'data:image/png;base64,YQ=', 'data:image/png;base64,Y Q==',
        ]) expect(safeInlineImageData(invalid)).toBeNull();
    });

    it('uses the same attachment identity and declared byte count for archive and live message previews', () => {
        const archived = archiveCloudMedia(new Map([['a', valid]]), message);
        const online = liveCloudMedia({ ...message, structuredPayload: { attachments: [valid] } });
        expect(archived).toEqual(online);
        expect(archived).toEqual({ showContent: true, media: [{ id: 'a', name: 'first.png', src: png }] });
        for (const broken of [
            { ...valid, byteLength: 5 },
            { ...valid, mimeType: 'image/svg+xml' },
            { ...valid, contentBase64: 'https://example.invalid' },
            { ...valid, contentBase64: undefined },
        ]) {
            expect(archiveCloudMedia(new Map([['a', broken]]), message).media)
                .toEqual([{ id: 'a', name: 'first.png', src: null }]);
        }
        expect(archiveCloudMedia(new Map(), message).media).toEqual([{ id: 'a', name: 'a', src: null }]);
        const legacy = { ...valid, byteLength: 1, contentBase64: 'YQ' };
        expect(liveCloudMedia({ kind: 'image', content: 'data:image/png;base64,YQ==',
            structuredPayload: { attachments: [legacy] } })).toEqual({ showContent: false,
            media: [{ id: 'a', name: 'first.png', src: 'data:image/png;base64,YQ' }] });
    });

    it('does not print or duplicate matching image bytes, handles older inline-only images, and preserves original objects', () => {
        const original = { ...message, content: png, structuredPayload: { attachments: [valid] } };
        const snapshot = structuredClone(original);
        expect(liveCloudMedia(original)).toEqual({ showContent: false, media: [{ id: 'a', name: 'first.png', src: png }] });
        expect(archiveCloudMedia(new Map([['a', valid]]), original).showContent).toBe(false);
        expect(original).toEqual(snapshot);
        expect(liveCloudMedia({ kind: 'image', content: png })).toEqual({
            showContent: false, media: [{ id: 'inline-content', name: 'inline-image', src: png }],
        });
        expect(liveCloudMedia({ kind: 'image', content: 'data:image/svg+xml;base64,YQ==' })).toEqual({
            showContent: false, media: [{ id: 'inline-content', name: 'inline-image', src: null }],
        });
        // Ordinary text, even if it mentions an encoded address, is not hidden.
        expect(liveCloudMedia({ kind: 'text', content: png }).showContent).toBe(true);
    });

    it('keeps local image references and legacy inline markers without resolving a remote URI', () => {
        const images = new Map([['local', png], ['remote', 'https://example.invalid/p.png']]);
        expect(localBackupMedia(images, { content: '[IMG:local]', attachmentIds: ['remote', 'missing'] }))
            .toEqual([{ id: 'remote', name: 'remote', src: null }, { id: 'missing', name: 'missing', src: null },
                { id: 'local', name: 'local', src: png }]);
        expect(localBackupMedia(images, { content: '[IMG:' + png + ']' })).toEqual([
            { id: 'inline-image-0', name: 'inline-image-0', src: png },
        ]);
        expect(localBackupMedia(images, { content: '[IMG:data:image/svg+xml;base64,YQ==]' })).toEqual([
            { id: 'inline-image-0', name: 'inline-image-0', src: null },
        ]);
    });
});

describe('restored reader links', () => {
    it('distinguishes an absent cursor from a malformed or duplicated read-only link', () => {
        expect(readRestoredCursor(new URLSearchParams())).toEqual({ kind: 'live' });
        expect(readRestoredCursor(new URLSearchParams('restoredFrom=0'))).toEqual({ kind: 'restored', cursor: 0 });
        expect(readRestoredCursor(new URLSearchParams('restoredFrom=2147483647'))).toEqual({ kind: 'restored', cursor: 2147483647 });
        for (const query of ['restoredFrom=', 'restoredFrom=-1', 'restoredFrom=1e3',
            'restoredFrom=1.2', 'restoredFrom=2147483648', 'restoredFrom=1&restoredFrom=2']) {
            expect(readRestoredCursor(new URLSearchParams(query))).toEqual({ kind: 'invalid' });
        }
    });

    it('reads from zero only for explicitly reopened whole conversations and never guesses a missing appended cursor', () => {
        const receipt = { affectedConversationIds: ['restored', 'added', 'missing'],
            restoredConversationIds: ['restored'], affectedConversationStarts: { restored: 1, added: 78 } };
        expect(restoredConversationPath(receipt, 'restored')).toBe('/chats/restored?restoredFrom=0');
        expect(restoredConversationPath(receipt, 'added')).toBe('/chats/added?restoredFrom=78');
        expect(restoredConversationPath(receipt, 'missing')).toBeNull();
        expect(restoredConversationPath(receipt, 'unrelated')).toBeNull();
        expect(restoredConversationPath({ ...receipt, affectedConversationStarts: { added: 2147483648 } }, 'added')).toBeNull();
    });
});
