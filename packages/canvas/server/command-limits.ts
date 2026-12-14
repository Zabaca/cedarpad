// What a command may use, in one place for the process that enforces it (`command-sandbox.ts`) and
// the bridge that stops the process when the limits inside it do not hold (`command-runner.ts`).

export const SANDBOX_LIMITS = {
  /** The most memory the module may ever hold, as the WebAssembly memory's own maximum: a
   *  command that wants more fails with an out-of-memory error. This is the limit that binds.
   *  QuickJS's `setMemoryLimit` is set to the same figure, but this build has no
   *  `malloc_usable_size`, so it counts a few bytes per allocation and stops only a single
   *  allocation that is too large; a loop that allocates a little at a time is stopped here. */
  memoryBytes: 64 * 1024 * 1024,
  /** Call depth, in bytes of native stack: a recursion bomb is a catchable `InternalError`. */
  stackBytes: 512 * 1024,
  /** From the moment the sandbox opens, for the load, the check of the arguments and the run
   *  together. */
  deadlineMs: 1000,
  /** The most JSON text that crosses, either way. */
  maxJsonChars: 8 * 1024 * 1024,
} as const;

/** The bridge's own limits on the command process (ADR-0020), for what the limits above cannot
 *  reach: a built-in operation that never returns to the interpreter (a search through a
 *  million-character string) is not interrupted, so the process is stopped from outside. */
export const RUNNER_LIMITS = {
  /** Command processes at once, in one bridge. Each is about 120 MB, so this is the bound on what
   *  a burst of calls (hanging ones included) can take of the machine. */
  maxProcesses: 3,
  /** How long a call waits for one of them. Counts against `openMs`: a call's time to be open
   *  is `openMs` from the moment it asked, the wait included. */
  queueMs: 5_000,
  /** From the call asking to the process being about to open the sandbox: the wait for a slot,
   *  the bundle (a cold build of a large component) and the engine's WebAssembly module coming up
   *  (the process says it is sandboxing once that is done). The sandbox's own deadline runs from
   *  there, so a file whose top level hangs is stopped at that deadline, not at this. */
  openMs: 10_000,
  /** How long past the sandbox's own deadline a call may take before the process is stopped. */
  graceMs: 750,
} as const;
