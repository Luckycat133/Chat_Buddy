import { useMemo, useState } from 'react';
import { safeInlineImageData } from '../utils/portableMedia';

/** Read-only presentation of embedded archive bytes. Keep lazy decoding,
 * and let an actual decode failure become an honest reference placeholder. */
export default function PortableMediaAttachment({ media, placeholderLabel, className }) {
    const source = useMemo(() => safeInlineImageData(media.src), [media.src]);
    const [failedSource, setFailedSource] = useState(null);
    const name = media.name || media.id;
    return source && failedSource !== source
        ? <img className={className} loading="lazy" decoding="async" src={source} alt={name}
            onError={() => setFailedSource(source)} />
        : <span>{name} ({placeholderLabel})</span>;
}
