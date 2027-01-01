import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import PortableMediaAttachment from './PortableMediaAttachment';

describe('portable image decoding lifetime', () => {
    it('does not issue a remote image request, and a failure for an old identity cannot hide replacement bytes', () => {
        const placeholderLabel = 'attachment placeholder';
        const media = { id: 'same', name: 'Image.png', src: 'data:image/png;base64,YWJjZA==' };
        const view = render(<PortableMediaAttachment media={media} placeholderLabel={placeholderLabel} />);
        const image = screen.getByRole('img', { name: media.name });
        expect(image).toHaveAttribute('loading', 'lazy');
        fireEvent.error(image);
        expect(screen.getByText('Image.png (attachment placeholder)')).toBeInTheDocument();
        view.rerender(<PortableMediaAttachment media={{ ...media, src: 'data:image/png;base64,YQ==' }} placeholderLabel={placeholderLabel} />);
        expect(screen.getByRole('img', { name: media.name })).toHaveAttribute('src', 'data:image/png;base64,YQ==');
        view.rerender(<PortableMediaAttachment media={{ ...media, src: 'https://example.invalid/image.png' }} placeholderLabel={placeholderLabel} />);
        expect(screen.queryByRole('img')).not.toBeInTheDocument();
        expect(screen.getByText('Image.png (attachment placeholder)')).toBeInTheDocument();
    });
});
