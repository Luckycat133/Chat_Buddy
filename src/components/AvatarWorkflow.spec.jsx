import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AvatarSelector from './AvatarSelector';
import AvatarUploadModal from './AvatarUploadModal';
import { LanguageProvider } from '../context/LanguageContext';

const PNG = 'data:image/png;base64,QUJD';
const DRAWN = 'data:image/jpeg;base64,RFJBV04=';
const BLANK = 'data:image/jpeg;base64,QkxBTks=';
let images, readers, draw, encode, readError, canvasError;
class Reader {
    constructor() { readers.push(this); this.readyState = 0; }
    readAsDataURL() { this.readyState = 1; queueMicrotask(() => {
        if (this.readyState !== 1) return;
        this.readyState = 2;
        if (readError) this.onerror?.(new Event('error'));
        else { this.result = PNG; this.onload?.({ target: this }); }
    }); }
    abort() { this.readyState = 2; this.onabort?.(new Event('abort')); }
}
class ImageFixture {
    constructor() { this.width=this.naturalWidth=400; this.height=this.naturalHeight=200; }
    set src(value) { this.source = value; if (value) images.push(this); }
    get src() { return this.source; }
    resolve() { this.onload?.(); }
    fail() { this.onerror?.(new Event('error')); }
}
const wrapper = ({ children }) => <LanguageProvider>{children}</LanguageProvider>;
const mount = child => render(child, { wrapper });
const file = () => new File(['fixture image bytes'], 'avatar.png', { type: 'image/png' });
async function select(view, f = file()) {
    await act(async () => {
        fireEvent.change(view.container.querySelector('input[type=file]'), { target: { files: [f] } });
        await Promise.resolve();
    });
}
async function finish(index=0, error=false) {
    await act(async () => { if(error) images[index].fail(); else images[index].resolve(); await Promise.resolve(); });
}

beforeEach(() => {
    localStorage.setItem('chat-buddy-lang', JSON.stringify('en'));
    images=[];readers=[];readError=false;canvasError=false;
    draw = vi.fn();
    encode = vi.fn();
    vi.stubGlobal('FileReader', Reader);
    vi.stubGlobal('Image', ImageFixture);
    vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockImplementation(function () {
        if(canvasError) return null;
        return { drawImage: (...args) => {draw(...args); this.__fixtureDrawn=true;}, fillRect:vi.fn(), fillStyle:'' };
    });
    vi.spyOn(HTMLCanvasElement.prototype,'toDataURL').mockImplementation(function (...args) {
        encode(...args);return this.__fixtureDrawn?DRAWN:BLANK;
    });
});
afterEach(() => { cleanup();vi.restoreAllMocks();vi.unstubAllGlobals(); });

describe('actual avatar selection and crop lifecycle', () => {
    it('serializes the already decoded crop only after drawing actual source pixels', async () => {
        const upload=vi.fn(),close=vi.fn();
        const view=mount(<AvatarUploadModal isOpen onClose={close} onUpload={upload} />);
        await select(view); await finish();
        fireEvent.click(screen.getByRole('button',{name:'Preview',exact:true}));
        const preview=screen.getByAltText('Avatar preview');
        expect(draw).toHaveBeenCalledTimes(1);
        expect(images).toHaveLength(1);
        expect(preview).toHaveAttribute('src',DRAWN);
        expect(draw.mock.calls[0].slice(1)).toEqual([100,0,200,200,0,0,256,256]);
        fireEvent.click(screen.getByRole('button',{name:'Confirm',exact:true}));
        expect(upload).toHaveBeenCalledWith(DRAWN);
        expect(close).toHaveBeenCalledTimes(1);
    });
    it('a newer preset selection cancels an older image decode instead of being overwritten', async () => {
        const onSelect=vi.fn();
        const view=mount(<AvatarSelector isOpen currentAvatar="/avatars/default_cat.png" onSelect={onSelect} onClose={vi.fn()} />);
        await select(view);
        fireEvent.click(screen.getByRole('button',{name:'Robot'}));
        await finish();
        expect(screen.getByAltText('Avatar preview')).toHaveAttribute('src','/avatars/default_robot.png');
        fireEvent.click(screen.getByRole('button',{name:'Confirm',exact:true}));
        expect(onSelect).toHaveBeenCalledWith('/avatars/default_robot.png');
    });
    it('a failed image decoder is a visible retryable error, not an endless upload', async () => {
        const view=mount(<AvatarSelector isOpen onSelect={vi.fn()} onClose={vi.fn()} />);
        await select(view); await finish(0,true);
        expect(screen.getByRole('alert')).toBeVisible();
        expect(screen.getByRole('button',{name:'Upload Photo'})).toBeEnabled();
    });
    it('a failed file read returns the advanced crop to its usable selection state', async () => {
        readError=true;
        const view=mount(<AvatarUploadModal isOpen onClose={vi.fn()} onUpload={vi.fn()} />);
        await select(view);
        expect(screen.getByRole('alert')).toBeVisible();
        expect(screen.getByRole('button',{name:'Select Photo'})).toBeEnabled();
        expect(images).toHaveLength(0);
    });
    it('closing then reopening a mounted selector cannot retain a late old preview or upload spinner', async () => {
        const props={onSelect:vi.fn(),onClose:vi.fn()};
        const view=mount(<AvatarSelector {...props} isOpen currentAvatar="/avatars/default_cat.png" />);
        await select(view);
        view.rerender(<AvatarSelector {...props} isOpen={false} currentAvatar="/avatars/default_cat.png"/>);
        view.rerender(<AvatarSelector {...props} isOpen currentAvatar="/avatars/default_robot.png"/>);
        await finish();
        expect(screen.getByAltText('Avatar preview')).toHaveAttribute('src','/avatars/default_robot.png');
        expect(screen.getByRole('button',{name:'Upload Photo'})).toBeEnabled();
    });
    it('confirm is unavailable while a newer file is still being decoded', async () => {
        const onSelect=vi.fn();
        const view=mount(<AvatarSelector isOpen currentAvatar="/avatars/default_cat.png" onSelect={onSelect} onClose={vi.fn()} />);
        await select(view);
        expect(screen.getByRole('button',{name:'Confirm',exact:true})).toBeDisabled();
        fireEvent.click(screen.getByRole('button',{name:'Confirm',exact:true}));
        expect(onSelect).not.toHaveBeenCalled();
        await finish();
        expect(screen.getByRole('button',{name:'Confirm',exact:true})).toBeEnabled();
    });
    it('a canvas failure does not create a preview or report a successful crop', async () => {
        canvasError=true;
        const onUpload=vi.fn();
        const view=mount(<AvatarUploadModal isOpen onUpload={onUpload} onClose={vi.fn()} />);
        await select(view);await finish();
        fireEvent.click(screen.getByRole('button',{name:'Preview',exact:true}));
        expect(screen.getByRole('alert')).toBeVisible();
        expect(screen.getByRole('button',{name:'Preview',exact:true})).toBeEnabled();
        expect(onUpload).not.toHaveBeenCalled();
    });
    it('a new portrait zoom stays centered and inside the decoded source', async () => {
        const view=mount(<AvatarUploadModal isOpen onUpload={vi.fn()} onClose={vi.fn()} />);
        await select(view);
        images[0].width=images[0].naturalWidth=200;images[0].height=images[0].naturalHeight=400;
        await finish();
        // The old icon-only controls lacked accessible names; preserve a
        // direct keyboard-operable Zoom in action in the corrected crop.
        fireEvent.click(screen.getByRole('button',{name:'Zoom in'}));
        fireEvent.click(screen.getByRole('button',{name:'Preview',exact:true}));
        const [x,y,w,h,...rest]=draw.mock.calls[0].slice(1);
        expect(x).toBeCloseTo((200-200/1.1)/2);
        expect(y).toBeCloseTo((400-200/1.1)/2);
        expect(w).toBeCloseTo(200/1.1);
        expect(h).toBeCloseTo(w);
        expect(rest).toEqual([0,0,256,256]);
    });
});

it('profile avatar decode fallback is scoped to the failed source and a new image can recover', async () => {
    const { default: ProfileAvatar } = await import('./ProfileAvatar');
    const view = mount(<ProfileAvatar src="/avatars/bad.png" alt="Local photo" fallback={<span>Initial</span>} />);
    fireEvent.error(screen.getByAltText('Local photo'));
    expect(screen.getByText('Initial')).toBeVisible();
    view.rerender(<ProfileAvatar src="/avatars/default_robot.png" alt="Local photo" fallback={<span>Initial</span>} />);
    expect(screen.getByAltText('Local photo')).toHaveAttribute('src', '/avatars/default_robot.png');
});
