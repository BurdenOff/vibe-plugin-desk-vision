/**
 * Keeps a long computation from holding the agent's event loop. The kill
 * switch and the action's timeout arrive as events, so the matcher gives the
 * loop a turn every few milliseconds and stops when the signal aborted.
 */
export class Pacer {
  private last = performance.now();

  constructor(
    private readonly signal: AbortSignal,
    private readonly sliceMs = 12,
  ) {}

  /** Call often (once per row). Throws the signal's reason once it aborted. */
  async tick(): Promise<void> {
    if (performance.now() - this.last < this.sliceMs) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.signal.throwIfAborted();
    this.last = performance.now();
  }

  /** True when the next {@link tick} would give up the event loop. */
  get due(): boolean {
    return performance.now() - this.last >= this.sliceMs;
  }
}
