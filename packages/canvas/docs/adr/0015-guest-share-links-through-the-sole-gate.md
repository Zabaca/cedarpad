# Guest share links flow through the sole gate as scoped sessions

Status: accepted (design). Amends PRD #42's sole-gate model; does not replace it. The amendment
"what a guest writes is held for members" is superseded by ADR-0021.

A canvas share link is a member-minted, revocable capability row (`share_links` in Turso).
Visiting `/share/<linkId>` validates the row and mints a real **guest session** carrying
`{linkId, canvasId, permissions}`. Every subsequent guest request flows through the existing
edge auth gate — the gate learns to *accept* guest sessions and confine them to an explicit
per-canvas path allowlist. There is no second auth path and no unauthenticated path to the
container.

## Why

We want "send someone a link, they see (and collaborate on) one canvas, not the workspace
shell" — but PRD #42's design goal is explicit: unauthenticated requests must never reach the
container (no pre-auth source disclosure, no anonymous cold-boot of a paid container). A naive
public link breaks both properties.

## Decision

- **Link = capability, session = credential.** The link URL is used once, at the door; after
  that the guest holds a session cookie like any member. Revoking the link kills its sessions
  at next gate check.
- **Sole gate preserved.** The gate remains the single choke point. Guest confinement is an
  edge allowlist (that canvas's sync, data, component-module, and permitted chat paths);
  everything else — canvas list, inbox, MCP, other canvas ids — is rejected at the edge. The
  container keeps its trusting-behind-the-gate model.
- **A valid link is authorization to wake the container.** A member deliberately minted it;
  guest traffic is sanctioned traffic. Cost exposure is bounded by revocation.
- **Guests are the existing per-browser guest identity** (#211) plus a display-name prompt —
  no new identity concept.

## Consequences

- Guests can read the TSX source of components the shared canvas resolves (own → shared →
  platform) — rendering requires serving those modules. This is a deliberate, scoped
  relaxation of #42's "no pre-auth source disclosure": it is post-auth (guest session) and
  limited to one canvas's component closure.
- The gate's allowlist is the security boundary; every new container route is guest-denied by
  default until explicitly allowlisted.
- Member conversations are always view-only to guests. A link may grant "guests can start
  their own conversation", scoped to that canvas with canvas-scoped agent tools; no turn
  budget in v1 (revocation is the brake).

## Considered and rejected

- **Token-in-every-URL / signed JWT:** leaks via referrers and logs, or makes revocation only
  as good as the expiry window; both end up needing the DB check anyway.
- **A second, unauthenticated render path** (static snapshot from R2 for cold containers):
  a whole parallel render mode, and full collaboration degrades silently when no member is
  around.
- **Container-side scope enforcement:** puts the boundary in the component with the most
  routes to miss, and breaks the container's assumption that all traffic is gated.

## Amendment: component-scoped links (PRD #221, 2026-07-16)

A share link may narrow to a single placed component: the same `share_links` capability row
with a nullable `shapeId`. Same door (`/share/<linkId>`), same `cs_guest` session (payload
gains an optional `shapeId`), same revocation model. What changes per scope:

- **Guest surface**: the pad in component-guest mode — that one shape's component rendered
  fullscreen (no tldraw, no other shapes' UI). Interactive: `setData` persists to the shape
  and syncs to members. The shared unit is the placed instance, not the module.
- **Chat**: fully denied — no stream, no transcripts, no sends. A component link shares an
  artifact, not a conversation.
- **Confinement (accepted v1 gap)**: the API grant reuses the canvas-guest allowlist
  (canvas read + stream + shapes/update), so a component link technically grants
  canvas-wide reads/writes even though its UI shows one component. Shape-scoped endpoints
  (edge-stamped `x-guest-shape`, bridge-filtered) were considered and deferred: real
  confinement at the right layer, but new bridge surface v1 didn't need. Revisit before
  component links are pitched as safe for untrusted audiences.

## Amendment: what a guest writes is held for members (2026-12-13)

**Superseded by canvas ADR-0021 (2026-12-14): the hold, the placeholder, the approval and the
held-source read are removed.** A guest's component renders for members in the sandboxed frame
(ADR-0019) and its commands run in the sandbox (ADR-0020), like any other's. What remains of the
protection is narrower and is in ADR-0021: a guest writes nothing over a Component a member wrote
and nothing into the shared library. (For one release the edge still answers a placeholder for a
guest's module behind a container from before the frame, which ADR-0021 names.) The text below is kept as the record of what the hold was.

A guest may still build on the one canvas: write component source where the link grants it,
and have the agent of their own conversation write it. What changes is who it runs for. A
component is code the pad imports into its own page, and a member's page carries the member's
session, which reaches more than the one canvas the guest was invited to. So a component whose
current version a guest wrote (or the huddle's voice agent once a guest has been in the room,
since it cannot tell whose voice asked) is **held**: guests are served it as before, a member
is served a placeholder naming who wrote it, and the server does not import it, until a member
approves it or restores a version a member wrote.

- **Decided at the edge**, like every guest rule here: it is the one door every module request
  passes and the only side that knows whether the request is a member's.
- **Approval is a member's act**: an edge route no guest allowlist reaches, no agent has a
  tool for and the container has no verb for. An approved component runs like any member's.
- **No write lifts the hold.** A writer that has read a guest's text can write it back, so a
  write over a held component is refused whoever it is by (an agent on anyone's turn, the MCP
  door, the voice agent, a member's own save), and no agent but the guest's own is shown its
  source. A conversation a guest has spoken in stays a guest's, whoever sends into it next,
  for the same reason.
- **A member reads before approving; an agent does not.** The placeholder shows the held
  version's source to a signed-in member as plain text, fetched from an edge route that
  answers only a member's own page, so the approval is not made blind. No agent is on the
  way to that text: the container has no such route.
- **Approval is of one version.** The member approves the version their page was shown a
  placeholder for. A guest's edit before the approval lands makes it a refusal, and one after
  it is held again, so what a member approves is always the text they were shown. The
  container writes the file again from the store before the approval is recorded, and the edge
  asks who wrote a module after the container has answered, so the file served and the
  version approved cannot disagree.
- **A release replaces the edge before the containers.** Until a container says it marks what
  a guest writes, the edge refuses it the component writes a guest could be behind
  (`worker/platform-rpc.ts`), so nothing a guest writes lands in a container that would not
  hold it.
- **Approval was full trust, not isolation; steps A and B of the isolation have landed (2026-12-14, canvas ADR-0019 and canvas ADR-0020).**
  An approved component used to run in the pad's own page with the member's own access, so it
  could approve a later version itself. It now renders in a sandboxed frame with no session and a
  narrow bridge to the pad (ADR-0019): it cannot reach the member's canvases, approve anything or
  start a turn without a click, and the card says what a click can still do. The hold and the
  approval remain, for what a card can still show and do on a click, until the later steps
  remove them. Step B (canvas ADR-0020) is the server's half: a component's `commands` used to run
  by importing its file into the bridge, so an approved component ran with all the bridge
  reaches; they now run in a QuickJS sandbox, in a process of its own that has no host function,
  a memory cap and a deadline. The server still does not run a held component's commands at all
  (the hold is checked before anything is bundled). A guest's browser is also no longer served
  another canvas's component source by the gate's vite-path allowance.

- **A member's turn on a shared canvas asks before it reaches outward** (ADR-0018). What a guest wrote on the canvas is read by a member's agent, so such a turn is tainted and confirms `write_skill`, `promote_component`, component writes, deleting shapes, web fetch and search and outside MCP tools with the member who started it. A guest's own turn is not offered the web tools.
