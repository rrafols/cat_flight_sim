import type { DecodeRequest, DecodedNode } from './decoder.worker';
import DecoderWorker from './decoder.worker?worker';

type Pending = { resolve: (d: DecodedNode) => void; reject: (e: Error) => void };

/** A fixed pool of decoder workers; each worker handles one node at a time. */
export class WorkerPool {
  private idle: Worker[] = [];
  private pending = new Map<number, Pending>();
  private nextId = 1;
  readonly size: number;

  constructor(size = Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 1))) {
    this.size = size;
    for (let i = 0; i < size; i++) this.idle.push(this.spawn());
  }

  get available(): number {
    return this.idle.length;
  }

  private spawn(): Worker {
    const w = new DecoderWorker();
    w.onmessage = (ev: MessageEvent<DecodedNode | { id: number; error: string }>) => {
      const p = this.pending.get(ev.data.id);
      this.pending.delete(ev.data.id);
      this.idle.push(w);
      if (!p) return;
      if ('error' in ev.data) p.reject(new Error(ev.data.error));
      else p.resolve(ev.data);
    };
    return w;
  }

  /** Callers must check `available` first. */
  decode(req: Omit<DecodeRequest, 'id'>): Promise<DecodedNode> {
    const w = this.idle.pop();
    if (!w) throw new Error('No idle worker');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      w.postMessage({ ...req, id });
    });
  }
}
