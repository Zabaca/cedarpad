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
record store, the agent-call header the read refusal used).

The author marks (`guest:<tag>`, `huddle`, shared in `shared/guest-author.ts`) stay, because they
now decide something narrower. **What the hold protected that parts A to C do not, and where each
now lives:**

| What the hold protected | Covered by parts A to C? | Now |
|---|---|---|
| A guest's component runs as the member in the member's page | Yes (ADR-0019) | The frame: no session, no reach into the page, no outbound request. Nothing to hold. |
| A guest's commands run with all the bridge reaches | Yes (ADR-0020) | The QuickJS sandbox. The commands refusal is gone. |
| **A guest replaces a member's component of the same name.** The hold turned the guest's replacement into a stand-in for members; with no hold the member's text would simply be gone from every canvas that shows it. | No | **Kept in narrower form: the store refuses it.** A write, restore or adopt by an outside author over a live component whose current version is not by an outside author (a member's, or one with no recorded author) throws `GuestWriteRefused`, a 409 at the platform RPC with a reason and a way forward ("write a component with another name"). A guest may write a new name, its own components and another guest's. A member's write over a guest's component makes it the member's, and the guest is then locked out of that name again. A soft-deleted head protects no name. |
| **Promotion to the shared library, and writes to canvases the guest cannot see.** The shared library is imported by every canvas of the workspace. | Partly: the tool layer already denies `write_skill`, `promote_component`, `adopt_shared_component` and `send_message` to a guest's turn (`GUEST_DENIED_TOOLS`), and the gate's allowlist limits a guest to its link's canvas. | **Kept in narrower form: the store refuses it too, whatever route reaches it.** An outside author's write to the shared tier (`canvasId === null`), and `promote` by one, throw `GuestWriteRefused`. `promote` of a component whose current version is by an outside author is refused for a member as well, until a member changes it (their edit makes it theirs): what a guest wrote does not go into the shared library on the strength of a click. |
| A member's agent writing a guest's text back as the member (laundering) | Yes for a tainted turn (ADR-0018): `write_component`, `edit_component`, `restore_component` and `promote_component` are asked about with the member who started the turn. | **Kept as is.** The confirm card now also guards what the hold's read refusal guarded: guest text going into a member-attributed, promotable component. The refusal of a guest component's source to agents and the "not shown to an agent" text are removed; an agent reads guest source like any canvas text (wrapped as untrusted, ADR-0018), and the MCP door reads it raw as it reads the canvas. |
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

A release replaces the edge before the containers, and containers from 0.5.5 to 0.5.7 contain the
hold. Two things stay for that window, both with the condition that closes them:

- **`heldBy` in the component catalog** (`shared/platform-rpc.ts`, `worker/component-catalog.ts`).
  Containers from before the sandbox import a component's commands into the bridge and refuse a
  guest-written one by reading `heldBy` from the edge's `component.list`. Dropping the field with
  the hold would let such a container import a guest's code unsandboxed in the window. It is an
  exception to "no shims" because the consumer is a deployed image the edge does not control.
  **Delete the field and its one line in `worker/component-catalog.ts` in the release after the one
  that ships this ADR**, once no container older than the sandbox runs.
- **`HOLDS_GUEST_WRITES_HEADER`** (`x-holds-guest-writes`). The edge still refuses the guest
  writes of a container that does not send it, as before; the header's name is the first thing
  the mark was for. Containers already running send it, so it is not renamed.
