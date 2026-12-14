# 0020: Component commands run in a QuickJS sandbox, not in the bridge

Status: accepted (2026-12-14). Part B of the isolation ADR-0015's amendment names as the intended
end state ("what a guest writes is held for members"); part A is ADR-0019 (the card renders in a
sandboxed frame) and part C is ADR-0018 (a tainted turn asks before it reaches outward). The hold
and the approval stay until the later part removes them. This ADR changes what an approved or
member-written Component's commands can reach, and it is built to the target "every guest is
hostile", not to the stage the product is at.

## Context

A Component may export `commands`: named, zod-typed pure reducers (`{ args, run(data, args) }`)
that the card's own buttons and the agent's `call_component` both run, so one set of rules edits the
instance's data. The card's half runs in the browser frame (ADR-0019). The agent's half ran in the
bridge: `loadCommands` did `import()` of the component's file into the bridge process, and the
reducer ran there. The bridge holds the canvas documents, the platform RPC credential for this
workspace, the container's disk and its network. So a Component a guest wrote, once a member
approved it (or one a member wrote after reading a guest's), ran with all of that: the top level of
its file ran at import and the reducer ran at each call. Frame isolation did nothing for this half.

## Decision

A command runs in a QuickJS context, compiled to WebAssembly (`quickjs-emscripten-core` and
`@jitl/quickjs-wasmfile-release-sync`, both pinned to an exact version: this is the boundary),
that has no way out.

- **Bundled first** (`server/command-bundle.ts`, `Bun.build`). The component file and the files it
  imports become one script. `zod` is bundled from this package's install. React, react-dom,
  tldraw, mermaid, vega and every other package are inert stand-ins (a value that can be called,
  read, constructed and spread, and does nothing): the card's default export is never run on the
  server, the stand-ins only let the file's top level reach its `commands`. `node:`, `bun:` and
  Node built-in imports are refused with a message. The bundler may read only this canvas's own
  component folder, the shared library, the platform tier and the core files platform components
  import (`CORE_MODULES`), resolved through real paths: `import s from '../../../x.json'`, an
  absolute path and another canvas's own folder are refused, so an `import` is no way to read the
  server's files, or another canvas's source, into a command's data. `@shared/Name` resolves as the
  pad's alias does. Bundles are cached by content: the key is the canvas and the file, and an
  entry is used only while every file the bundle read still hashes as it did, so an edit to a
  sibling is seen and an unchanged component is not rebuilt (at most 64 are kept).
- **Run with nothing given to it** (`server/command-sandbox.ts`). The context has no host
  function: no `fetch`, file system, `process`, `Bun`, `require`, timer or `import()` loader. The
  global object is the language's own intrinsics plus a `console` that discards and a
  `crypto.randomUUID` built from `Math.random` (the platform skill's own example calls it, and an
  id for the data is not a secret). Only JSON text crosses, in each direction. The bridge calls
  one function, held by the bridge alone, which captures `JSON` and `Object` before the
  component's code runs and answers a string; the bridge never calls a function the component made
  and never reads one of its objects. Each reply is validated with zod, a thrown value is reduced
  to its message inside the sandbox, and a reply over 8 MB of JSON, or data that large going in, is
  refused.
- **A fresh WebAssembly module, runtime and context for every call.** Nothing a command did (a
  changed prototype, a global, a heap grown to its limit) is there for the next, and a module that
  aborts ends that call and nothing else. Measured on this machine: about 2 ms to make the module,
  about 20 ms to evaluate the zod bundle inside it (the cost that dominates), under 1 ms for a
  command; about 25 ms a call for Kanban with the bundle cached, about 40 ms the first time.
- **Three limits.** The module's WebAssembly memory has a maximum of 64 MB, which is the limit
  that binds: QuickJS's own `setMemoryLimit` is also set, but this build has no
  `malloc_usable_size`, so it counts a few bytes per allocation and only stops a single allocation
  that is too large (a loop that kept allocating took the process to 2.2 GB of resident memory
  before the maximum was added). A stack limit of 512 KB turns a recursion bomb into a catchable
  error. An interrupt handler ends the call one second after the sandbox opens, for the load, the
  check of the arguments and the run together.
- **The hold stays.** `loadCommands` still refuses before it bundles anything while the canvas's own
  library holds a Component no member approved (ADR-0015, `describeOutsideAuthor`). The sandbox
  makes an approved Component safe to run; it is not what decides a guest's code runs for a member
  at all, until the hold is removed.

## What breaks, and what an author changes

A command can no longer touch the server or the DOM, at the top level of the file or in `run`:
`window`, `document`, `process`, `Bun`, `require`, `fetch`, `setTimeout`, `localStorage`,
`structuredClone`, `TextEncoder`, `URL`, `Buffer`, `performance`, `queueMicrotask`, and no `node:`
or `bun:` import. It must be synchronous (a promise is refused, not written as `{}`). It may import
`zod`, components of its own canvas, the shared library and the platform library, and plain data
files beside it (`.json`, `.csv`, `.txt`, `.md`); a call into any other package from a command
reaches a stand-in that does nothing. The platform skill and the contributor skill say so.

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
  constructor of a prototype, `import()`), that loops forever, that allocates until memory ends,
  that recurses, that returns a result too large, cyclic or not JSON, or that rewrites `JSON`,
  `Object` and `Array` fails with an error, and afterwards the test reads the bridge's own state:
  an environment variable, a file, a listener, the prototypes, the globals and a normal command
  still working.
- It runs on the bridge's thread, so a hostile infinite loop holds the bridge's event loop for the
  deadline, one second, before it is ended. That is the residual cost of an in-process sandbox. If
  it matters, the answer is to run the sandbox in a worker thread the bridge can terminate; the
  bundle and the sandbox have no other dependence on where they run.
- A command that exhausts memory leaves the resident size of the bridge up for a while: a
  collection frees each call's module, and a run of eight bombs settled at roughly the cost of
  two (about 300 MB of resident memory in the test machine's Bun), not at the sum. The cap bounds
  it per call; it does not make it free.
- Bundling adds a dependency on `Bun.build` at runtime (the bridge runs under Bun) and the
  WebAssembly file of QuickJS (about 0.5 MB) in the image's `node_modules`.
- The stand-ins make the top level of almost every card load, but a card that computes at its top
  level from a package (a styled-components template, a registry of icons) reads values that are
  stand-ins; only `commands` is read from the result.
- QuickJS is a small, widely used engine and the boundary is the WebAssembly instance, but it is
  not formally verified; an engine bug is a way out, which is why the memory is capped per call
  and a module is never reused.

## Considered and rejected

- **A Bun `Worker` with its own permissions.** Bun has no permission model for workers: a worker
  reaches the same files and network as the process.
- **A child process.** The workspace already runs in a container (ADR-0028), but what a command
  must not reach is what the bridge holds, which is inside it. A second process per call costs
  tens of milliseconds and a protocol, and it would still start with the container's authority to
  take away; a WebAssembly instance starts with none.
- **`vm` or `ShadowRealm`.** Node's `vm` is documented as not a security boundary; neither gives a
  realm without the host's intrinsics and prototypes shared with the bridge's.
- **Running the reducers in the browser and having the agent ask a card.** The agent's call must
  work with no card in view, and the member's browser is not where the server decides.
- **Stubbing `window` and `document` so a DOM-touching top level loads.** It would let code run
  that cannot work, and the failure would be a stand-in answering where a real value was meant. A
  readable load error is the better refusal.
