# 0021: A guest's component runs for members like any other; the hold is removed

Status: accepted (2026-12-14). Part D, the last, of the isolation canvas ADR-0015's amendment
named as the intended end state. Supersedes that amendment ("what a guest writes is held for
members"). Parts A to C are canvas ADR-0019 (a component renders in a sandboxed frame), ADR-0020
(its commands run in a QuickJS sandbox) and ADR-0018 (a turn that read guest text asks before it
reaches outward). Built to the target "every guest is hostile", not to the stage the product is at.

## Context

The hold existed because a component ran with the member's session: a guest's component was
served to a member as a placeholder, the server did not import its commands, and a member
approved one version after reading its source. It was an answer to a risk that no longer exists.
A component now renders in `<iframe sandbox="allow-scripts" srcdoc>` under a CSP of
`default-src 'none'` (opaque origin, no cookies, no storage, no request to an address of its own
choosing, a click for anything it does as the member), and its commands run in a process of their
own with no host function, a memory cap and a deadline. Nothing a guest writes can reach more than
any member-written component could.

Keeping the hold made a guest's work invisible to the people it was written for, and kept a
second mechanism (a stand-in at the edge, an approval route and card, a held-source read, a
read refusal for agents, a render route, a version-pinned approval) whose only remaining job was
what the frame and the sandbox already do.

## Decision

**A component a guest (or the huddle's voice agent, once a guest was in its room) wrote renders
for members in the sandboxed frame and runs its commands in the sandbox, like any other.** The
placeholder, the approval card and route, the held-source read, the `x-held-component` header,
the render route the approval used, the agent read refusal, the commands refusal and the
guest-description suppression in the catalog are deleted, along with the code only they used
(`worker/held-components.ts`, `src/held-component.tsx`, `src/line-diff.ts`, `reattribute` in the
record store). **Two things of the hold stay for one release, for containers from before the
frame, and are named under "The release window":** the edge's stand-in for such a container
(`worker/old-container-hold.ts`, with no approval) and the agent-call header the MCP door sends.

The author marks (`guest:<tag>`, `huddle`, shared in `shared/guest-author.ts`) stay, because they
now decide something narrower. **What the hold protected that parts A to C do not, and where each
now lives:**

| What the hold protected | Covered by parts A to C? | Now |
|---|---|---|
| A guest's component runs as the member in the member's page | Yes (ADR-0019) | The frame: no session, no reach into the page, no outbound request. Nothing to hold. |
| A guest's commands run with all the bridge reaches | Yes (ADR-0020) | The QuickJS sandbox. The commands refusal is gone. |
| **A guest replaces a member's component of the same name.** The hold turned the guest's replacement into a stand-in for members; with no hold the member's text would simply be gone from every canvas that shows it. | No | **Kept in narrower form: the store refuses it.** A write, restore or adopt by an outside author over a live component whose current version is not by an outside author (a member's, or one with no recorded author) throws `GuestWriteRefused`, a 409 at the platform RPC with a reason and a way forward ("write a component with another name"). A guest may write a new name, its own components and another guest's. A member's write over a guest's component makes it the member's, and the guest is then locked out of that name again. A soft-deleted head protects no name. |
| **Promotion to the shared library, and writes to canvases the guest cannot see.** The shared library is imported by every canvas of the workspace. | Partly: the tool layer already denies `write_skill`, `promote_component`, `adopt_shared_component` and `send_message` to a guest's turn (`GUEST_DENIED_TOOLS`), and the gate's allowlist limits a guest to its link's canvas. | **Kept in narrower form: the store refuses it too, whatever route reaches it.** An outside author's write to the shared tier (`canvasId === null`), and `promote` by one, throw `GuestWriteRefused`. `promote` of a component whose current version is by an outside author is refused for a member as well, until a member changes it (their edit makes it theirs): what a guest wrote does not go into the shared library on the strength of a click. |
| A member's agent writing a guest's text back as the member (laundering) | Yes for a tainted turn (ADR-0018): `write_component`, `edit_component`, `restore_component` and `promote_component` are asked about with the member who started the turn. | **Kept as is.** The confirm card now also guards what the hold's read refusal guarded: guest text going into a member-attributed, promotable component. The refusal of a guest component's source to agents and the "not shown to an agent" text are removed; an agent reads guest source like any canvas text (wrapped as untrusted, ADR-0018), the MCP door wraps it the same way, and both are told which components a guest wrote. A restore keeps a guest's mark, so it cannot launder a guest's text into a promotable one. |
| A guest's component appearing on a canvas the guest cannot see | The gate confines a guest to its link's canvas; the own tier is per canvas. | Unchanged. The store's shared-tier refusal closes the one cross-canvas path (the shared library). |

A guest's write to the platform tier by name (a component named like one the product ships)
shadows it on that one canvas only. It was held before, so a member saw a placeholder; it now
renders in the frame. This is **accepted and documented, not blocked**: it is the guest's own
canvas, the frame is the boundary, and a name check against the shipped list would be a
second mechanism for a display risk.

## Consequences

- A guest sees their work run for the members who open the canvas, with no approval step. The
  guest's own agent is no longer told "members see a placeholder".
- A guest can no longer replace a component a member wrote, or restore a version over it, or
  shadow a shared one by that name. They write a new name instead. This is a behaviour change for
  guests who edited a member's component through a link with edit-source.
- **The check and the write are one step.** A guest's write over a member's component is judged
  against the version it saw and made only if the component is still at that version
  (`RecordPut.expectHead`), so a member's write that lands in between is not replaced. A promote
  moves only the version it judged (`move` with `expectRev`).
- **A member's agent is told whose text it is.** The component catalog says, per own or shared
  entry, whether a guest or a member wrote it (`writtenBy`, the kind and never which guest);
  the in-canvas `list_components` marks a guest's, and the MCP door returns a guest's source
  inside the `<canvas-content>` marker and says so (judged by the own copy's author, else the
  shared copy's, the order the bridge resolves in). A nudge, not a boundary. A promote or adopt
  refused by the guest rules is a 409 like a write and a restore.
- **No migration.** The hold was derived from the current version's `updated_by` mark, with no
  column of its own, so there is no stored held state. On deploy, components that were held for
  members simply start rendering in the frame.
- **Residuals** (known, not new): a card can show anything, a phishing prompt included; the
  frame can navigate itself (the known self-navigation gap in ADR-0019); what a click does as
  the member is small and listed there; a guest's text still reaches a member's agent, which asks
  before outward and persistent actions (ADR-0018). A hostile component can still spend the
  sandbox's CPU and memory budget; the limits are ADR-0020's.
- `e2e/specs/component-frame-isolation.spec.ts` now has a **guest** write the hostile component
  through a share link while a member's pad renders it, and asserts the same failures (no other
  canvases, no cookie or parent access, nothing sent, no shape moved). `e2e/specs/guest-component.spec.ts`
  covers the render and the write rules above, and `worker/component-store.test.ts` and
  `worker/platform-rpc.test.ts` pin the rules on the store and the RPC.

## The release window

A release replaces the edge before the containers. A container takes the new image on its next
request, and a workspace's default sandbox later still. The pad itself is served by the container,
so an image up to v0.5.7, the release running when this was written, has no Component frame and no
command sandbox: its pad imports a Component into the member's own page, with the member's
session. Its protection was the hold, and **only the server half of the hold is in the image**:
0.5.5 to 0.5.7 refuse to import a guest's commands, refuse an agent a guest's source, and mark
what a guest writes. **The page half, the placeholder, was the edge's** (the stand-in an edge
answered in place of the module). Removing it at the edge alone would put a v0.5.7 container
behind an edge that serves a guest's module straight into a member's page. So for **one release**
the edge keeps what an older image needs, and serves a guest's Component plainly only when both
the container and the request say the frame pad is asking.

- **The container says so, and so does the request.** Every response of a current container's dev
  server carries `x-components-sandboxed: 1` (`COMPONENTS_SANDBOXED_HEADER` in
  `shared/component-module-paths.ts`, set in `vite.config.ts`). The container's header is not
  enough on its own, because **the code that runs a Component is the page the member has open, not
  the container**: a tab left open from before the update keeps the old pad (a background tab is
  not reloaded by the dev server's client until it is shown, and a visible one has a second or so
  of the same gap), and that pad `import()`s a guest's new module into the member's own page
  while the updated container answers it. So the edge also judges the request. The frame pad
  reads a module with `fetch()` (`src/component-frame/module-fetch.ts`), which a browser sends
  with `Sec-Fetch-Dest: empty`; the old pad's `import()` is `script`; page code cannot set that
  header. Nothing in the new pad loads an own-tier module as a script: the frame's inline boot
  and es-module-shims scripts are inline, a component's own imports go through the same page
  fetch, and blob URLs are made inside the frame and never reach the edge.
  **Condition:** the edge answers a member's GET (any status) of an own-tier Component module with
  the stand-in (`worker/old-container-hold.ts`) unless the container's answer carries that header
  **and** the request's `Sec-Fetch-Dest` is `empty`, when the Component's current version is by
  an outside author. A request with no `Sec-Fetch-Dest` (an old browser, curl) fails closed: it
  gets the stand-in. **One exception: a 304 to an `empty` request passes without the header.** The
  dev server answers a conditional request (a reload, or a module asked for again after the page's
  reuse window) with a 304 before it sets its response headers, so a current container's 304 has
  no mark; a 304 has no body, and the browser reuses what it already holds under the validator it
  sent (the stand-in is `no-store`, so it never holds one). A `script` 304 is still the stand-in.
  A module that is a member's, a data file, a shared or platform module, and
  any method but GET are passed through untouched. The stand-in is the old one (it imports the old
  pad's own `src/held-component.tsx` and carries none of the source). In a tab left open behind an
  updated container that file is gone, so the old pad's card shows a load error until the tab is
  reloaded: nothing of the guest's code ran. **There is no approval in the window**: the
  approve and held-source routes are gone with the hold, so the placeholder stays until the
  container updates, and the old card's buttons fail. A short window is the price of not running
  a guest's code in a member's session.
- **`AGENT_CALL_HEADER`** (`x-canvas-agent`, `shared/bridge-wire.ts`). The edge's MCP door keeps
  stamping it on the bridge calls it makes for a member's outside agent
  (`agentCallHeaders`): an older container refuses such a caller a guest-written Component's
  source by it. A current container ignores it.
- **`heldBy` in the component catalog** (`shared/platform-rpc.ts`, `worker/component-catalog.ts`).
  An older container imports a component's commands into the bridge and refuses a guest-written
  one by reading `heldBy` from the edge's `component.list`. Dropping the field with the hold
  would let such a container run a guest's code unsandboxed. It is an exception to "no shims"
  because the consumer is a deployed image the edge does not control.
- **`HOLDS_GUEST_WRITES_HEADER`** (`x-holds-guest-writes`). The edge still refuses the guest
  writes of a container that does not send it, as before; the header's name is the first thing
  the mark was for. Containers already running send it, so it is not renamed.
- **A restore keeps a guest's mark.** A version a guest wrote comes back as the guest's whoever
  asks, so a member's agent in an older container cannot make a guest's text a member's, and so
  servable plainly to an old pad, by restoring it. This stays after the window: bringing a text
  back is not taking it over. The shared library takes no guest's text at all, so a version a
  guest wrote is not restored into it by anyone (the shared tier has no stand-in, and its
  modules are imported by every canvas of the workspace); a member reads it and writes it.

**Closed by:** delete `worker/old-container-hold.ts` and its test, its call in `worker/index.ts`,
`COMPONENTS_SANDBOXED_HEADER` and its line in `vite.config.ts`, `AGENT_CALL_HEADER` and
`agentCallHeaders` (back to `CANVAS_AUTHOR_HEADER` in `worker/mcp-server.ts`), `heldBy` and its
line in `worker/component-catalog.ts`, and the `x-holds-guest-writes` refusal, **in the release
after the one that ships this ADR**, once every workspace's container (the default sandbox
included) runs an image that sends the header.
