import React, { useState } from 'react';
import { sanitizeImageURL } from '../utils/sanitizeUtils';

/** A failed historical image is a display fallback, not a stored profile
 * mutation. Key the image by its source so a new choice can decode again. */
function SourceAvatar({ source, alt, imageClassName, fallback }) {
    const [failed, setFailed] = useState(false);
    return source && !failed
        ? <img src={source} alt={alt} className={imageClassName} onError={() => setFailed(true)} />
        : fallback;
}

export default function ProfileAvatar({ src, alt = 'Avatar', imageClassName = 'w-full h-full object-cover', fallback }) {
    const source = sanitizeImageURL(src);
    return <SourceAvatar key={source} source={source} alt={alt} imageClassName={imageClassName} fallback={fallback} />;
}
