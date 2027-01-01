import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { compressBackgroundImage, MAX_BACKGROUND_FILE_BYTES } from './compressBackgroundImage';
let originalImage;
const file = () => new File(['synthetic'], 'fixture.png', { type: 'image/png' });
const jpeg = 'data:image/jpeg;base64,VEVTVA==';
beforeEach(() => {
    originalImage = window.Image;
    window.Image = class { naturalWidth = 8000; naturalHeight = 4000; set src(_value) { queueMicrotask(() => this.onload?.()); } };
});
afterEach(() => { window.Image = originalImage; vi.restoreAllMocks(); });
it('keeps the established 1920x1080 fit and JPEG quality', async () => {
    const draw = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw });
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(jpeg);
    await expect(compressBackgroundImage(file())).resolves.toBe(jpeg);
    expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 0, 1920, 960);
    expect(encode).toHaveBeenCalledWith('image/jpeg', 0.85);
});
it('R26 a native canvas failure settles rather than leaving the uploader pending', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => { throw new Error('canvas unavailable'); } });
    await expect(compressBackgroundImage(file())).rejects.toThrow('canvas unavailable');
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    await expect(compressBackgroundImage(file())).rejects.toThrow('background_upload_error');
});
it('R26 never creates a zero-sized output on a narrow valid image or reports an empty JPEG as saved', async () => {
    window.Image = class { naturalWidth = 1; naturalHeight = 100000; set src(_value) { queueMicrotask(() => this.onload?.()); } };
    const draw = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw });
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:,');
    await expect(compressBackgroundImage(file())).rejects.toThrow('background_upload_error');
    expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 0, 1, 1080);
});
it('does not read a file above the existing size cap or an explicitly non-image input', async () => {
    const read = vi.spyOn(FileReader.prototype, 'readAsDataURL');
    await expect(compressBackgroundImage({ size: MAX_BACKGROUND_FILE_BYTES + 1, type: 'image/png' })).rejects.toThrow('background_upload_too_large');
    await expect(compressBackgroundImage(new File(['bad'], 'no.png', { type: 'text/plain' }))).rejects.toThrow('background_upload_error');
    expect(read).not.toHaveBeenCalled();
});
