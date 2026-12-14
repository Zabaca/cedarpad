// How many command processes the bridge runs at once (ADR-0020). Each is a Bun process of about
// 120 MB, and a call that hangs holds its process until the bridge's deadline stops it, so without
// a bound a burst of calls (30 hanging ones took the machine to about 3.6 GB) is a way to take
// the container down. A call that finds every slot taken waits in a queue, and the wait is part
// of the call's own time: it gives up, with a clear error, when its wait is over.
//
// The slots are shared out by canvas, so that one canvas flooding the bridge with calls that hang
// cannot keep every other canvas out: a canvas holds at most all but one of them (so one is always
// there for a canvas that has none), a freed slot goes to the waiting canvas that holds the fewest,
// and within a canvas the calls are served in the order they asked.

/** The call waited for a command process and none came free in time. */
export class CommandQueueTimeout extends Error {}

interface Waiter {
  canvasId: string;
  grant: () => void;
}

export class CommandSlots {
  #held = 0;
  readonly #heldBy = new Map<string, number>();
  readonly #queue: Waiter[] = [];

  constructor(readonly max: number) {
    if (!Number.isInteger(max) || max < 1) throw new Error('a command slot count must be a whole number of at least 1');
  }

  /** The most slots one canvas holds at once: all but one, so that one is always free to a canvas
   *  that holds none. With a single slot there is nothing to keep back. */
  get share(): number {
    return Math.max(1, this.max - 1);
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
   * A slot for a call on `canvasId`, as the function that gives it back (safe to call twice).
   * Within a canvas, in the order calls asked; between canvases, the one holding the fewest first
   * (the one that asked first when they hold the same). REJECTS with `CommandQueueTimeout` when none
   * came free within `waitMs`.
   */
  acquire(waitMs: number, canvasId: string): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        canvasId,
        grant: () => {
          clearTimeout(timer);
          resolve(this.#take(canvasId));
        },
      };
      const timer = setTimeout(() => {
        const at = this.#queue.indexOf(waiter);
        if (at !== -1) this.#queue.splice(at, 1);
        reject(new CommandQueueTimeout(`too many commands are running at once (${this.max} at a time) and none finished within ${Math.round(waitMs)} ms; try again`));
      }, Math.max(0, waitMs));
      this.#queue.push(waiter);
      this.#serve();
    });
  }

  /** Gives slots to waiters while there are free ones and a waiter whose canvas is under its share. */
  #serve(): void {
    while (this.#held < this.max) {
      let next: Waiter | undefined;
      let fewest = Infinity;
      // `<` and not `<=`: of two canvases holding the same, the one that asked first keeps its place.
      for (const waiter of this.#queue) {
        const held = this.#heldBy.get(waiter.canvasId) ?? 0;
        if (held < this.share && held < fewest) (next = waiter), (fewest = held);
      }
      if (!next) return;
      this.#queue.splice(this.#queue.indexOf(next), 1);
      next.grant();
    }
  }

  #take(canvasId: string): () => void {
    this.#held++;
    this.#heldBy.set(canvasId, (this.#heldBy.get(canvasId) ?? 0) + 1);
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.#held--;
      const left = (this.#heldBy.get(canvasId) ?? 1) - 1;
      if (left > 0) this.#heldBy.set(canvasId, left);
      else this.#heldBy.delete(canvasId);
      this.#serve();
    };
  }
}
