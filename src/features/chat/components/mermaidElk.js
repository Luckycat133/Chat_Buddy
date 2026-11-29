import ELK from 'elkjs/lib/elk-api.js';
import ElkWorker from 'elkjs/lib/elk-worker.min.js?worker';

const LAYOUT_TIMEOUT_MS = 5_000;
const IDLE_TIMEOUT_MS = 5_000;
let backend;
let idleTimer;
let rejectWorkerFailure;
let queue = Promise.resolve();

function closeWorker() {
    clearTimeout(idleTimer);
    backend?.terminateWorker();
    backend = undefined;
}

async function layout(graph, options) {
    clearTimeout(idleTimer);
    if (!backend) {
        const worker = new ElkWorker();
        backend = new ELK({ workerFactory: () => worker });
        const owner = backend;
        worker.addEventListener('error', () => {
            if (backend !== owner) return;
            if (rejectWorkerFailure) rejectWorkerFailure(new Error('Diagram layout worker failed'));
            else closeWorker();
        });
    }

    let timeoutId;
    let succeeded = false;
    try {
        const result = await Promise.race([
            // ELK accepts JSON. Mermaid also attaches shape callbacks to nodes;
            // those stay on the UI thread and are not layout input.
            backend.layout(JSON.parse(JSON.stringify(graph)), options),
            new Promise((_, reject) => {
                rejectWorkerFailure = reject;
                timeoutId = setTimeout(() => reject(new Error('Diagram layout timed out')), LAYOUT_TIMEOUT_MS);
            }),
        ]);
        succeeded = true;
        return result;
    } finally {
        clearTimeout(timeoutId);
        rejectWorkerFailure = undefined;
        if (succeeded) idleTimer = setTimeout(closeWorker, IDLE_TIMEOUT_MS);
        else closeWorker();
    }
}

// Mermaid creates an ELK wrapper per diagram. Share one bounded same-origin
// worker so adjacent/concurrent diagrams do not each load another layout engine.
// Failed workers are discarded; the next request starts a clean one. Idle
// workers expire so opening a diagram does not retain its engine indefinitely.
export default class MermaidElk {
    layout(graph, options) {
        const result = queue.then(() => layout(graph, options));
        queue = result.catch(() => {});
        return result;
    }
}
