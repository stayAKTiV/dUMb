import { Worker } from 'node:worker_threads';

export class VisionInferenceWorker {
  #worker;
  #nextId = 0;
  #pending = new Map();
  #closed = false;

  constructor(modelDirectory, { timeoutMs = 60_000 } = {}) {
    this.timeoutMs = timeoutMs;
    this.#worker = new Worker(new URL('./inference-worker.mjs', import.meta.url), { workerData: { modelDirectory } });
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MoveNet worker did not initialize within 60 seconds')), timeoutMs);
      this.#worker.on('message', (message) => {
        if (message.type === 'ready') { clearTimeout(timer); this.backend = message.backend; resolve(); return; }
        if (message.type === 'startup-error') { clearTimeout(timer); reject(new Error(`MoveNet initialization failed: ${message.error}`)); return; }
        if (message.type === 'result' || message.type === 'request-error') {
          const pending = this.#pending.get(message.id);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.#pending.delete(message.id);
          if (message.type === 'result') pending.resolve(message.detections);
          else pending.reject(new Error(`MoveNet inference failed: ${message.error}`));
        }
      });
      this.#worker.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
        this.#rejectPending(error);
      });
      this.#worker.on('exit', (code) => {
        if (code !== 0 && !this.#closed) this.#rejectPending(new Error(`MoveNet worker exited with code ${code}`));
      });
    });
  }

  #rejectPending(error) {
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.#pending.clear();
  }

  async detect(frame, width, height) {
    await this.ready;
    if (this.#closed) throw new Error('MoveNet worker is already closed');
    if (!(frame instanceof Uint8Array) || frame.length !== width * height * 3) throw new Error('RGB frame dimensions do not match the MoveNet input');
    const id = ++this.#nextId;
    const transferable = Uint8Array.from(frame);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error('MoveNet inference timed out after 60 seconds'));
      }, this.timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#worker.postMessage({ type: 'frame', id, frame: transferable, width, height }, [transferable.buffer]);
    });
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#rejectPending(new Error('MoveNet worker closed'));
    await this.#worker.terminate();
  }
}
