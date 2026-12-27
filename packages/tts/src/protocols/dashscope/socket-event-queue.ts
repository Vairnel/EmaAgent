type QueueEntry<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'done' };

/** Async iterable queue bridging callback-based WebSocket messages to an AsyncGenerator. */
export class SocketEventQueue<T> {
  /** Buffered messages not yet consumed by the async generator. */
  private readonly entries: QueueEntry<T>[] = [];
  /** Pending consumer resolvers waiting for the next WebSocket event. */
  private readonly pendingReads: Array<(entry: QueueEntry<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    this.enqueue({ kind: 'value', value });
  }

  close(): void {
    this.enqueue({ kind: 'done' });
  }

  fail(error: unknown): void {
    if (this.closed) return;
    // Discard buffered unconsumed audio on error or cancellation so the next read immediately rejects.
    this.entries.length = 0;
    this.enqueue({ kind: 'error', error });
  }

  async *iterate(): AsyncGenerator<T> {
    while (true) {
      const entry = this.entries.shift() ?? await new Promise<QueueEntry<T>>((resolve) => {
        this.pendingReads.push(resolve);
      });
      if (entry.kind === 'done') return;
      if (entry.kind === 'error') throw entry.error;
      yield entry.value;
    }
  }

  private enqueue(entry: QueueEntry<T>): void {
    if (this.closed) return;
    if (entry.kind !== 'value') this.closed = true;
    const resolveRead = this.pendingReads.shift();
    if (resolveRead) resolveRead(entry);
    else this.entries.push(entry);
  }
}
