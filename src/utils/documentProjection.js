import { chunkText, extractKeywords } from './ragUtils';
import { MAX_FILE_SIZE } from './fileUtils';

const validId = value => typeof value === 'string' && value.length > 0;
const validKeywords = value => Array.isArray(value) && value.every(word => typeof word === 'string');
const validEmbedding = value => Array.isArray(value) && value.length === 256 && value.every(Number.isFinite);
function viewChunk(doc, content, chunkIndex, existing) {
    const result = {
        documentId: doc.id, documentName: doc.name, chunkIndex, content,
        keywords: existing?.content === content && validKeywords(existing.keywords) ? existing.keywords : extractKeywords(content),
    };
    if (existing?.content === content && validEmbedding(existing.embedding)) result.embedding = existing.embedding;
    return result;
}

/** Keep raw database records untouched. A searchable index is admissible only
 * for a uniquely identified live document, and actual stored document text
 * outranks stale derived chunks. Old metadata-only documents may retain their
 * own valid index text; an orphan index never creates a document. */
export function projectDocumentSnapshot({ documents, indexedChunks }) {
    const counts = new Map();
    for (const doc of documents) if (validId(doc?.id)) counts.set(doc.id, (counts.get(doc.id) || 0) + 1);
    const visible = [], byId = new Map(), byDoc = new Map();
    let warning = false;
    for (const row of documents) {
        if (!validId(row?.id) || counts.get(row.id) !== 1 || typeof row.name !== 'string' || !row.name.trim() ||
            (row.content != null && typeof row.content !== 'string')) {
            warning = true;
            continue;
        }
        const doc = { ...row, size: Number.isSafeInteger(row.size) && row.size >= 0 ? row.size : 0,
            type: typeof row.type === 'string' ? row.type : '' };
        visible.push(doc);
        byId.set(doc.id, doc);
    }
    for (const chunk of indexedChunks) {
        if (!byId.has(chunk?.documentId) || !Number.isSafeInteger(chunk.chunkIndex) || chunk.chunkIndex < 0 ||
            typeof chunk.content !== 'string' || !chunk.content.trim() || chunk.content.includes('\u0000')) {
            warning = true;
            continue;
        }
        if (!byDoc.has(chunk.documentId)) byDoc.set(chunk.documentId, []);
        byDoc.get(chunk.documentId).push(chunk);
    }
    const chunks = [];
    for (const doc of visible) {
        const retained = byDoc.get(doc.id) || [];
        const byIndex = new Map();
        for (const row of retained) {
            if (byIndex.has(row.chunkIndex)) { byIndex.set(row.chunkIndex, null); warning = true; }
            else byIndex.set(row.chunkIndex, row);
        }
        if (typeof doc.content === 'string') {
            if (doc.content.length > MAX_FILE_SIZE || doc.content.includes('\u0000')) {
                // Historic oversized uploads remain readable/exportable.
                // Don't perform an unbounded repair or truncate their text.
                warning = true;
                continue;
            }
            const expected = chunkText(doc.content);
            if (retained.length !== expected.length) warning = true;
            expected.forEach((content, index) => {
                const old = byIndex.get(index);
                if (old?.content !== content) warning = true;
                chunks.push(viewChunk(doc, content, index, old));
            });
        } else {
            // A legitimate legacy metadata-only row can still own its raw
            // chunks. Split oversized old chunks for this view, never rewrite
            // them, and do not choose between conflicting duplicates.
            let index = 0;
            for (const old of [...byIndex.values()].filter(Boolean).sort((a, b) => a.chunkIndex - b.chunkIndex)) {
                if (old.content.length > MAX_FILE_SIZE) { warning = true; continue; }
                const parts = chunkText(old.content);
                if (parts.length !== 1 || parts[0] !== old.content) warning = true;
                for (const content of parts) chunks.push(viewChunk(doc, content, index++, old));
            }
        }
    }
    return { documents: visible, indexedChunks: chunks, warning };
}
