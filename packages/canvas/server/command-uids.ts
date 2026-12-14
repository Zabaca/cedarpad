// The users command processes run as when the bridge is root (ADR-0020). Each live process has one
// of its own, so that one guest's process is never the same user as another's, and a user is
// cleaned before it is given to another process: a process an escaped child left behind (a fork
// that outlived it) is the same user as the next process that gets the number, and could read its
// memory and signal it. A user that cannot be cleaned is never used again.

/** Every user the pool may give out is taken, or could not be cleaned. */
export class CommandUidsExhausted extends Error {}

export class CommandUids {
  readonly #inUse = new Set<number>();
  readonly #unusable = new Set<number>();

  /**
   * `first` is the first user, and the next ones count down from it, `count` in all (the floor
   * keeps a run of users that could not be cleaned from counting down into the system's own users).
   * `clean` kills everything running as a user and answers whether nothing is left; it is waited
   * for before the user is free again.
   */
  constructor(
    readonly first: number,
    readonly count: number,
    readonly clean: (uid: number) => Promise<boolean>,
  ) {}

  /** The users taken now, lowest first. */
  live(): number[] {
    return [...this.#inUse].sort((a, b) => a - b);
  }

  /** The first user not taken and not given up. THROWS `CommandUidsExhausted` when there is none. */
  take(): number {
    for (let uid = this.first; uid > this.first - this.count; uid--) {
      if (this.#inUse.has(uid) || this.#unusable.has(uid)) continue;
      this.#inUse.add(uid);
      return uid;
    }
    throw new CommandUidsExhausted('commands cannot run: every user a command process may run as is taken or could not be cleaned of leftover processes');
  }

  /** A user nothing ever ran as (the process did not start): free at once. */
  discard(uid: number): void {
    this.#inUse.delete(uid);
  }

  /** The user's process is gone: clean the user, then free it, or, when it cannot be cleaned (or
   *  `clean` throws), never use it again. Never rejects. */
  async giveBack(uid: number): Promise<void> {
    let clean = false;
    let why = '';
    try {
      clean = await this.clean(uid);
    } catch (e) {
      // A user that cannot be cleaned is not reused, whatever the reason.
      why = `: ${(e as Error).message}`;
    }
    if (!clean) {
      this.#unusable.add(uid);
      console.error(`[commands] user ${uid} could not be cleaned of leftover processes and will not be used again${why}`);
    }
    this.#inUse.delete(uid);
  }
}
