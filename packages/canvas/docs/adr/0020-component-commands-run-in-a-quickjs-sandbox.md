# 0020: Component commands run in a QuickJS sandbox, in a process of their own

Status: accepted (2026-12-14). Part B of the isolation that canvas ADR-0015's amendment names as the
intended end state ("what a guest writes is held for members"); part A is canvas ADR-0019 (the card
renders in a sandboxed frame) and part C is canvas ADR-0018 (a tainted turn asks before it reaches
outward). The hold and the approval stayed until ADR-0021 removed them (part D). This ADR changes what a
Component's commands can reach, and it is built to the target "every
guest is hostile", not to the stage the product is at. ADR numbers here are this package's own
(`packages/canvas/docs/adr/`), except "root ADR-0028", which is `docs/adr/0028` at the repository
root.

## Context

A Component may export `commands`: named, zod-typed pure reducers (`{ args, run(data, args) }`)
that the card's own buttons and the agent's `call_component` both run, so one set of rules edits the
instance's data. The card's half runs in the browser frame (canvas ADR-0019). The agent's half ran in
the bridge: `loadCommands` did `import()` of the component's file into the bridge process, and the
reducer ran there. The bridge holds the canvas documents, the platform RPC credential for this
workspace, the container's disk and its network. So a Component a guest wrote, once a member
approved it (or one a member wrote after reading a guest's), ran with all of that: the top level of
its file ran at import and the reducer ran at each call. Frame isolation did nothing for this half.

## Decision

A command runs in a QuickJS context, compiled to WebAssembly (`quickjs-emscripten-core` and
`@jitl/quickjs-wasmfile-release-sync`, both pinned to an exact version: this is the boundary), that has
no way out, inside a process the bridge starts for the call and stops.

- **A process per call** (`server/command-runner.ts`, `server/command-child.ts`). The bridge starts
  `bun` on the command process's script with an empty environment, no `.env` (Bun's automatic loading
  is switched off), no stdin and no output, and talks to it over Bun's process channel in the zod
  shapes of `shared/command-wire.ts`, parsed on both sides: the process never trusts the bridge's
  request and the bridge never trusts its reply. The bridge's event loop is never held, since every
  wait is a promise. The process is stopped from outside, with SIGKILL, when the call is over, when
  it has not got to opening the sandbox within 10 seconds of the call asking (the wait for a slot
  and the bundle and the engine's WebAssembly module), when the file's top level, a check or a run is more than 750 ms past the
  sandbox's own deadline (which runs from the moment the process says it is opening the sandbox,
  which it says once, after the module is up and before the component's code is touched: a second time, or in answer to anything else, ends it),
  with the whole call never longer than the 10 seconds plus the deadline plus the 750 ms, and when
  it ends on its own. A process that ends with an error without being stopped has the first 2,000
  characters of its standard error written to the bridge's log, so a failed start (a `setpriv`
  that the sandbox's kernel refuses, say) says why; the bridge also starts one process at start-up
  that only says which user it runs as and logs that once, or the reason it could not start. Why a process and
  not a thread: the interrupt handler inside the sandbox is looked at between bytecode steps, so one
  built-in operation that never returns to the interpreter is not stopped by it (a search with a
  10,000-character needle through a million characters ran for 5 seconds before this, and a larger one
  would run for hours); and a source built to overflow the parser's stack ended the process that
  parsed it with SIGILL or SIGTRAP, under the source cap, on macOS. A thread shares the bridge's memory and
  its fate; a process that hangs or crashes is a failed call.
- **Bounded: three at once.** Each command process is about 120 MB, and one that hangs holds it
  until the deadline stops it; 30 hanging calls took a machine to about 3.6 GB before this. The
  bridge keeps a semaphore (`server/command-slots.ts`) of 3 processes. A call that finds none
  free for its canvas waits in a queue for at most 5 seconds, and that wait is part of
  its time (the 10 seconds to be open count from the moment it asked). A call whose wait ends is
  refused with "too many commands are running at once (3 at a time) and none finished within ... ms;
  try again", and has started no process. A slot is given back when the process has really exited,
  not when it was asked to, so the count is of live processes.
- **Shared out by canvas.** A hostile component that hangs holds a slot for about 1.75 seconds, and
  a canvas that floods the bridge with such calls used to hold all three and queue the rest in front of
  every other canvas, whose calls then failed with the queue error. Now a canvas holds at most all but
  one of the slots (two of three; one when there is one slot), so that one is always free for a
  canvas that holds none; a slot that comes free goes to the waiting canvas that holds the fewest
  (the one that asked first, of canvases holding the same), and within a canvas calls are served
  in the order they asked. A call is keyed by the canvas it is on (`openRemoteCommands`'s
  `canvasId`). The price is that a canvas alone on the bridge runs two commands at once, not three:
  a third call that overlaps two others waits for the first to finish, which is about 60 ms
  unless they hang. What a flood from one canvas can still do is keep two slots busy, 1.75 seconds
  at a time, so that every other canvas shares the third; and canvases that all flood take turns
  by the rule above, each waiting for the next slot to come free and not for another canvas's whole
  queue. The bound is still on memory, not a defence against that annoyance. The fairness is
  between canvases, not between the people on one: a guest who floods a canvas it shares with
  members (through a share link) keeps that canvas's two slots busy, and the members' calls on that
  same canvas queue behind it and fail with the queue error, while other canvases are unaffected.
- **Fewer privileges than the bridge, where the bridge has them to give up.** The workspace image
  (container and sandbox forms) runs the bridge as root: the container is the boundary, and in the
  sandbox the walls are gVisor and the network policy. Bun's `spawn` ignores a `uid` option (it
  was tried: the process still ran as the bridge's user, with no error), so when the bridge is root
  on Linux the command process is started through `/usr/bin/setpriv` (a fixed path; util-linux, which
  the image has) as `nobody` (65534:65534) with no supplementary groups and `no_new_privs` set
  (`privilegePrefix` in `server/command-runner.ts`). Each process alive at once gets a user of its
  own (65534, 65533, 65532, counting down from the first free one), so that one guest's process is
  never the same user as another's: processes of one user can read each other's `/proc` entries and
  memory, and a process is not marked non-dumpable, because `setpriv` has no option for it and Bun
  cannot call `prctl`. Different users make that unreachable instead of closing it. Checked in the last container image built (its bun 1.3.12, util-linux and
  user table) with this code mounted, the command process alive and `/proc/<pid>/status` read: `Uid`/`Gid` 65534, `Groups` empty, `CapEff`
  0, `NoNewPrivs` 1; the process's descriptors are `/dev/null` for 0 to 2, its own channel to the
  bridge, `/dev/urandom` and the loader's own (the `bun` and `setpriv` binaries and the event
  loop's), no file or socket of the bridge's; its environment holds only the channel's two
  variables. If the bridge is root and `/usr/bin/setpriv` is missing, commands are refused, not run as root.
  **A user is cleaned before it is used again.** Stopping the process from outside kills that
  process only, so what an escaped child left behind (a fork that outlives it) would still be
  running as that user when its number came round again, as the same user as a later guest's
  process. So once a process has exited its user is cleaned (`server/command-uids.ts`, `cleanUid`
  in `server/command-runner.ts`): `setpriv` as that user, with no groups and `no_new_privs`, runs
  `/bin/sh -c 'kill -9 -1'`, a SIGKILL to every process the user may signal, which is its own and
  no one else's, and which the kernel delivers with no process of the user able to fork past it.
  The user is free for another process only when that has finished. It is done only on this
  root-on-Linux path (elsewhere there is only the bridge's own user, and nothing to clean), and it
  fails closed. Whether the user is clean is decided by the bridge, not by the cleaner: after the
  cleaner has run (its exit code and what it printed decide nothing, since a leftover process of
  that user could fake either), the bridge, as root, reads `/proc/*/status` until no process that
  is not a zombie has the user as its real, effective or saved id, which it waits for because
  SIGKILL is not instant. A user that still has one at 5 seconds, or whose cleaner cannot start,
  is logged and never used again. So that a run of those cannot count down into the system's own
  users, the users are a fixed 64 from 65534 down, and when all are taken or given up, commands
  are refused with a message that says so. The slot is given back at the exit as before, without
  waiting for the cleaning. Checked on Linux as root (the bun 1.3.12 image): a process and the
  forks it left behind (`sleep`s started from subshells, as that user) are gone after the cleaning
  while another user's process is not, a user with nothing left running is clean, and a
  cleaner that only says what the first version took for success does not make a user with a
  leftover process clean.
  What the cleaning does not reach: it kills processes, not what a user left behind in files or
  shared memory (a file in `/tmp`, a System V segment, a socket path), which the next process of
  that number could read or write; a command process is the same user as no one else's while it
  lives, but that is all this gives. And the pool is bounded, not self-healing: a leftover process
  that cannot be killed (stuck in an uninterruptible wait, say) or that keeps forking past the
  scan makes its user unusable for good, so 64 such escapes exhaust the pool and every call is
  refused until the bridge restarts. That is bounded (64 runs, each logged with the user and the
  cleaner's exit) and fails closed, which is why it is not made to recover.
  What this changes: the process cannot read a file the bridge keeps private (a root-only file, a
  mode 700 folder, `/proc/<bridge>/environ`), write anything the bridge owns, signal the bridge
  or its other children, or gain anything from a setuid file. What it does not: it still reads
  anything world-readable in the image (all the source in `/app`, `/etc/passwd`), and it still has
  the container's network, since a network namespace needs a capability the container
  does not give and a seccomp profile is the image's to set, which it does not do. The sandbox
  inside the process is what has no network. When the bridge is not root (a developer's machine, a
  CI runner) nothing is added, since the process is then already only the bridge's own user. A
  folder the bridge makes with mode 700 is unreadable to the command process: the folders the
  bridge makes for components are not.
- **Bundled first** (`server/command-bundle.ts`, `Bun.build`, in that process). The component file
  and the files it imports become one script. `zod` is bundled from this package's install. React,
  react-dom, tldraw, mermaid, vega and every other package are inert stand-ins (a value that can be
  called, read, constructed and spread, and does nothing): the card's default export is never run on
  the server, the stand-ins only let the file's top level reach its `commands`. `node:`, `bun:`, `bun`
  and the Node built-ins are refused with a message. The bundler may read only this canvas's own
  component folder, the shared library, the platform tier, the core files platform components
  import (`CORE_MODULES`, listed in `CONTEXT.md`) and, from a core file, the pad's own `src/` and
  `shared/`, all through real paths, so `import s from '../../../x.json'`, an absolute path and another
  canvas's own folder are refused, and an `import` is no way to read the server's files, or another
  canvas's source, into a command's data. `@shared/Name` resolves in the shared root of the request, as
  the pad's alias does, and `~/` resolves in `src/`. Data files (`.json`, `.csv`, `.txt`, `.md`)
  beside the components may be imported.
- **No Bun macro.** A Bun macro (`import x from 'y' with { type: 'macro' }`, also `assert` and either
  quote) is a call into any module that Bun makes on the host while it bundles, and it is not an import
  `onResolve` sees, so none of the rules above apply to it; the review of the first version of this
  change read a file outside the roots and ran a program through one. Bun.build has no option that
  refuses a macro (`macros: false`, `noMacros` and `macro: false` on it do nothing). Every code file is
  therefore parsed first with `new Bun.Transpiler({ macro: false })`, which refuses a macro import and a
  macro call in each spelling (the `false` is not in Bun's types, and without it the transpiler
  accepts the import), and a file that has one fails the bundle with a message. A call into the `bun`
  module as a macro, or in any other, is refused by the same parse.
- **Virtual names.** The bundler is given each component file under a virtual name (`c0/Kanban.tsx`),
  so the bundle's comments carry no path of this machine.
- **A cache in the bridge, by content.** The key is the canvas and the file; an entry is used only
  while every file the bundle read still hashes as it did and every path that would have won a
  resolution but did not exist still does not (`Foo.tsx` appearing beside `Foo.ts` is a new bundle).
  At most 64 are kept. On a hit the bridge hands the process the bundle and the process does not
  build.
- **Run with nothing given to it** (`server/command-sandbox.ts`). The context has no host function:
  no `fetch`, file system, `process`, `Bun`, `require`, timer or `import()` loader. The global object
  is the language's own intrinsics plus a `console` that discards and a `crypto.randomUUID` built from
  `Math.random` (the platform skill's own example calls it, and an id for the data is not a secret).
  Only JSON text crosses into the VM and one string comes out of each call. The process calls one
  function, held by the process alone, which captures `JSON` and `Object` before the component's code
  runs and answers a string; it never calls a function the component made, and the only thing it reads
  out of the VM besides that string is the name and message of an error that escaped the driver, which
  `ctx.dump` reads inside the VM (an interrupt, an out-of-memory error). Each reply is validated with
  zod, a thrown value is reduced to its message inside the sandbox, and a result over 8 MB of JSON, or
  data that large going in, is refused.
- **A fresh WebAssembly module, runtime and context for every call**, in a fresh process. Nothing a
  command did (a changed prototype, a global, a heap grown to its limit) is there for the next. A
  fault of the engine itself before a line of the component is read (the module will not
  instantiate, a runtime or a context cannot be made; seen once on CI as "access to a null
  reference" out of a fresh module's first context) is tried once more with a new module, and its
  second occurrence is the answer; a fault after the component was read is never retried.
- **Three limits inside the sandbox, and one outside.** The module's WebAssembly memory has a maximum
  of 64 MB, which is the limit that binds: QuickJS's own `setMemoryLimit` is also set, but this build has
  no `malloc_usable_size`, so it counts a few bytes per allocation and only stops a single allocation
  that is too large (a loop that kept allocating took a process to 2.2 GB of resident memory before the
  maximum was added). A stack limit of 512 KB turns a recursion bomb into a catchable error. An
  interrupt handler ends the call one second after the sandbox opens, for the load, the check of the
  arguments and the run together. Outside, the bridge stops the process (above) when a built-in
  operation holds it past that.
- **Source size.** A Component source over 256 KB is refused by `write_component`, `edit_component`
  and every other door (`componentStore.write` at the edge, `writeComponent` in the container), and by
  the bundler for a file already on disk. A Component that was saved before the cap and is already
  over it may be edited so long as the edit keeps or reduces its size; one that grows it is refused
  with a message that says why. The cap is not what keeps the bridge up (on macOS a 252 KB source
  of nested types still ended the parsing process with SIGILL, and the process absorbs it; on the
  Linux CI runner the same source loads, so how deep it takes depends on the stack); it keeps a source that size out
  of the store.
- **The reducer is run against the data it was given.** The sandbox answers later than an in-process
  reducer did, so `callComponentOp` (now async) compares the instance's data after the run with what
  the reducer was given, and runs it again on the new data when it changed, up to three times, so a
  write is never made from a read that is older than the instance. `callComponent` reads the
  instance's module before it loads the commands (which can queue, bundle and open for seconds) and
  passes it in as the module the commands belong to; if the instance has become a different component
  at any point after that, whether during the load or during the run, the result is not written onto
  it and the call says so. A reducer that answers at once never meets this.
- **The hold stayed until part D, and is gone (canvas ADR-0021).** `loadCommands` used to refuse before
  it bundled anything while the canvas's own library held a Component no member approved. The sandbox
  is what makes a guest's Component safe to run, so a guest's commands now run in it like any other's.
  The edge still sends `heldBy` in the catalog, and answers an older container's pad a stand-in for a
  guest's module, until the release after ADR-0021's, for containers that do the in-bridge `import()`
  and refuse by it (see that ADR's release window).

## What breaks, and what an author changes

A command can no longer touch the server or the DOM, at the top level of the file or in `run`:
`window`, `document`, `process`, `Bun`, `require`, `fetch`, `setTimeout`, `localStorage`,
`structuredClone`, `TextEncoder`, `URL`, `Buffer`, `performance`, `queueMicrotask`, and no `node:`
or `bun:` import. It must be synchronous (a promise is refused, not written as `{}`). It may import
`zod`, components of its own canvas, the shared library and the platform library, the core files, and
the data files beside them; a call into any other package from a command reaches a stand-in that does
nothing. A Bun macro and a source over 256 KB are refused. Both skills say so.

Every component this repo ships was checked by loading it in the sandbox
(`command-bundle.test.ts`, "every shipped component"): the 22 in the platform tier and `Roadmap` in
the shared tier all load. Only `Kanban` declares commands, and it needed no change: its ids use
`crypto.randomUUID` with its own fallback, its imports are `react` and `zod`, and its reducers are
plain functions. The skill's worked example uses `crypto.randomUUID()` and keeps working because of
the shim. Own-tier components are rows of the store and cannot be listed from the repository; one
that touches the DOM or Node at the top level of a file that exports commands stops loading with a
message that names the missing global ("could not load <Name> to run its commands: ReferenceError:
'window' is not defined ..."), where before it failed with the server's own import error.

## Consequences

- A hostile command (`server/command-sandbox.test.ts`) that reaches for `process`, `Bun`,
  `require`, `fetch`, a socket or a `globalThis` escape (`Function`, indirect `eval`, the
  constructor of a prototype, `import()`), that loops forever, that sits in one built-in operation,
  that allocates until memory ends, that recurses, that returns a result too large, cyclic or not
  JSON, or that rewrites `JSON`, `Object` and `Array` fails with an error, and afterwards the test
  reads the bridge's own state: an environment variable, a file, a listener, the prototypes, the
  globals and a normal command still working. While a call sits past the deadline the bridge's timer
  keeps ticking (no gap near the call's length).
- A call costs a process start, the evaluation of zod's 140 KB bundle inside QuickJS, and the command:
  about 57 ms with the bundle cached and about 70 ms the first time, measured on this machine (a
  process start and module load about 30 ms, making the WebAssembly module about 2 ms, evaluating zod
  about 20 ms, a command under 1 ms). The WebAssembly file is 0.5 MB.
- The memory a bomb takes is the process's, and is returned when the process is stopped; the bridge's
  own resident size does not move (tested).
- Bundling needs `Bun.build` at runtime (the bridge runs under Bun) and the WebAssembly file of QuickJS
  in the image's `node_modules`.
- The stand-ins make the top level of almost every card load, but a card that computes at its top
  level from a package (a styled-components template, a registry of icons) reads values that are
  stand-ins; only `commands` is read from the result.
- A process per call is a process start for every `call_component`; a pool of warm processes would
  remove most of it and is not built, since a process is used once. With a bound of three, a pool
  would also be how the bound is spent, which is a reason to build one only if the wait for a slot
  is seen.
- QuickJS is a small, widely used engine and the boundary is the WebAssembly instance inside an
  unprivileged process with nothing in its environment, but it is not formally verified: an engine
  bug is a way out of the instance, not of the process, which is why the process has no secret and
  is never reused. The process runs as the same user as the bridge and can read what that user can:
  what the bundler is allowed to read is the bundler's rule, not the operating system's.

## Considered and rejected

- **A Bun `Worker` thread with `terminate()`.** It was the first design to be reviewed against, and
  it shares the bridge's memory: a native crash in the parser (SIGILL was reproduced) ends the
  whole process, and Bun has no permission model for workers. A process that is killed from outside
  also stops a built-in operation that never returns, which an interrupt handler cannot.
- **`vm` or `ShadowRealm`.** Node's `vm` is documented as not a security boundary; neither gives a
  realm without the host's intrinsics and prototypes shared with the bridge's.
- **Running the process under the container's own sandbox.** The workspace already runs in a
  container (root ADR-0028), but what a command must not reach is what the bridge holds, which is
  inside it; a WebAssembly instance starts with no authority to take away.
- **Running the reducers in the browser and having the agent ask a card.** The agent's call must
  work with no card in view, and the member's browser is not where the server decides.
- **Stubbing `window` and `document` so a DOM-touching top level loads.** It would let code run
  that cannot work, and the failure would be a stand-in answering where a real value was meant. A
  readable load error is the better refusal.
