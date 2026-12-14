// How many command processes the bridge runs at once (ADR-0020). Each is a Bun process of about
// 120 MB, and a call that hangs holds its process until the bridge's deadline stops it, so without
// a bound a burst of calls (30 hanging ones took the machine to about 3.6 GB) is a way to take
// the container down. A call that finds every slot taken waits in a queue, and the wait is part
// of the call's own time: it gives up, with a clear error, when its wait is over.

/** The call waited for a command process and none came free in time. */
export class CommandQueueTimeout extends Error {}

export class CommandSlots {
  #held = 0;
  readonly #queue: Array<() => void> = [];

  constructor(readonly max: number) {
    if (!Number.isInteger(max) || max < 1) throw new Error('a command slot count must be a whole number of at least 1');
  }

  /** Slots in use now. */
  get held(): number {
    return this.#held;
  }
  /** Calls waiting for one. */
  get waiting(): number {
    return this.#queue.length;
  }

  /**
   * A slot, as the function that gives it back (safe to call twice), in the order calls asked.
   * REJECTS with `CommandQueueTimeout` when none came free within `waitMs`.
   */
  acquire(waitMs: number): Promise<() => void> {
    if (this.#held < this.max) return Promise.resolve(this.#take());
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        clearTimeout(timer);
        resolve(this.#take());
      };
      const timer = setTimeout(() => {
        const at = this.#queue.indexOf(grant);
        if (at !== -1) this.#queue.splice(at, 1);
        reject(new CommandQueueTimeout(`too many commands are running at once (${this.max} at a time) and none finished within ${Math.round(waitMs)} ms; try again`));
      }, Math.max(0, waitMs));
      this.#queue.push(grant);
    });
  }

  #take(): () => void {
    this.#held++;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.#held--;
      this.#queue.shift()?.();
    };
  }
}
