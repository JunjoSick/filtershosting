import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { classify } from './article-disclosure.mjs';

if (!isMainThread) {
  parentPort.on('message', ({ site, html, link, colliFeed }) => {
    const metrics = {};
    try { parentPort.postMessage({ decision: classify(site, html, { link, colliFeed, metrics }), reason: metrics.limited || metrics.reason, metrics }); }
    catch { parentPort.postMessage({ decision: 'review', reason: 'unreadable-content' }); }
  });
  // Loading the DOM parser on a cold machine does not consume a record's
  // parsing budget. The parent still bounds startup and supports cancellation.
  parentPort.postMessage('ready');
}

// One reusable worker; its parent timer can terminate even synchronous parsing.
export class DisclosureClassifier {
  constructor({ timeoutMs = 1000, startupMs = 10_000 } = {}) {
    this.timeoutMs = timeoutMs; this.startupMs = startupMs; this.worker = null; this.busy = false;
  }
  async classify(site, html, { signal, link, colliFeed } = {}) {
    signal?.throwIfAborted();
    if (this.busy) throw new Error('Classifier requests must be sequential');
    this.busy = true;
    try {
      const starting = !this.worker;
      const worker = this.worker ||= new Worker(new URL(import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 128 } });
      return await new Promise((resolve, reject) => {
        let finished = false; let timer;
        const finish = (value, error, terminate = false) => {
          if (finished) return; finished = true;
          clearTimeout(timer); worker.off('message', message); worker.off('error', failed); worker.off('exit', exited); signal?.removeEventListener('abort', aborted);
          if (terminate) { this.worker = null; void worker.terminate(); }
          if (error) reject(error); else resolve(value);
        };
        const submit = () => {
          clearTimeout(timer);
          timer = setTimeout(() => finish({ decision: 'review', reason: 'classification-time-limit' }, null, true), this.timeoutMs);
          worker.postMessage({ site, html, link, colliFeed });
        };
        const message = value => value === 'ready' ? submit() : finish(value);
        const failed = () => finish({ decision: 'review', reason: 'classification-worker-failed' }, null, true);
        const exited = () => failed();
        const aborted = () => finish(null, signal.reason, true);
        worker.on('message', message); worker.once('error', failed); worker.once('exit', exited); signal?.addEventListener('abort', aborted, { once: true });
        if (signal?.aborted) aborted();
        else if (starting) timer = setTimeout(() => finish({ decision: 'review', reason: 'classification-startup-time-limit' }, null, true), this.startupMs);
        else submit();
      });
    } finally { this.busy = false; }
  }
  async close() { const worker = this.worker; this.worker = null; if (worker) await worker.terminate(); }
}
