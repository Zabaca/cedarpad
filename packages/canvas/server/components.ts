// Scoped CRUD for agent-authored component modules. The agent can only touch a validated
// <Name>.tsx (no path escape) inside a canvas's own dir or the workspace shared library, so
// it stays in the locked sandbox while building a real, composable component library that
// vite compiles and the canvas dynamic-imports.
//
// Dirs (ADR-0007 Option B, mirrors src/component-loader.ts):
//   default canvas own dir → src/canvas-components/
//   other canvas own dir   → src/canvas-<id>/components/
//   workspace shared lib    → shared/components/   (the `@shared` alias)
// `promote` MOVES a module from a canvas's own dir into the shared lib (one live source);
// a canvas can `adopt` a shared module back into its own dir to diverge. Reads span the
// canvas's own dir + the shared lib.
//
// RECORDS (ADR-0022). Since the 2026-07-29 loss both WRITABLE tiers' truth is a row, not the
// file: `writeComponent` persists the Record first and writes the file second, and a read with
// no file materializes the Record on demand. The filesystem is a rendering — a cache vite
// compiles from — so a container that comes back with an empty tree is a slow first request,
// never a data event. There is deliberately NO boot restore: the failure mode that destroyed
// the workspace cannot exist where the step does not.
//
// `promote` is therefore no longer a rename(2) but ONE change of tier at the store, and the
// disk is re-rendered from the result. That ordering is the whole point: a promote whose
// shared write was lost after the own copy had gone made placed instances resolve to a
// same-named PLATFORM component and render with the wrong props — silent substitution, worse
// than a 404, because a missing card is visible and a wrong card is not.
//
// The PLATFORM tier stays image-only, and data files still live only on disk (slice #360).

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { assertComponentSourceSize, assertDataFileName, assertDataFileSource, COMPONENT_NAME_RE, COMPONENT_SOURCE_MAX_BYTES, utf8Bytes } from '../shared/bridge-wire.ts';
import { leadingComment } from '../shared/component-description.ts';
import { CANVAS_ID_RE } from '../shared/component-module-paths.ts';
import { describeOutsideAuthor } from '../shared/guest-author.ts';
import type { ComponentCatalogEntry, ComponentTier, ComponentVersion } from '../shared/platform-rpc.ts';
import { PLATFORM_COMPONENTS_DIR, SHARED_COMPONENTS_DIR, SRC_DIR } from './package-paths.ts';
import type { PlatformRpc } from './platform-rpc-client.ts';
import { loadWebPocEnv, platformRpcFromEnv } from './platform-rpc-env.ts';

const DEFAULT_CANVAS_ID = 'default';
const SRC = `${SRC_DIR}/`;
const SHARED_DIR = `${SHARED_COMPONENTS_DIR}/`;
// The PLATFORM tier (ADR-0014): the image-baked seed library. Read-only at runtime —
// no tool ever writes here; editing a base module shadows it into the canvas own dir.
const BASE_DIR = `${PLATFORM_COMPONENTS_DIR}/`;
const NAME = COMPONENT_NAME_RE;
const CANVAS_ID = CANVAS_ID_RE;

/** The own component dir for a canvas — uniform for every canvas, default included
 * (ADR-0014: `src/canvas-components/` is the read-only platform tier, not default's own dir). */
function ownDir(canvasId: string = DEFAULT_CANVAS_ID): string {
  if (!CANVAS_ID.test(canvasId)) throw new Error(`invalid canvas id "${canvasId}"`);
  return `${SRC}canvas-${canvasId}/components/`;
}
/** The same directory, for the one caller outside this module that must tell an own-tier file
 *  from a shared or platform one by its path (`component-commands.ts`). */
export const ownComponentDir = ownDir;
/** The three folders a canvas's component source lives in: what the command bundler
 *  (`command-bundle.ts`) lets one component import from another. */
export const componentTierDirs = (canvasId: string): { own: string; shared: string; platform: string } => ({
  own: ownDir(canvasId),
  shared: SHARED_DIR,
  platform: BASE_DIR,
});

function fileIn(dir: string, module: string): string {
  if (!NAME.test(module)) throw new Error(`invalid component name "${module}" — use letters/digits/_/- and no extension`);
  return `${dir}${module}.tsx`;
}

/**
 * The container's door to the Record store (ADR-0022): a Component named by its canvas and
 * module, never a row and never a query. Behind it is the platform RPC's `component.write` /
 * `component.read` — the container holds no database credential and never has.
 *
 * A default-parameter seam (the `bridge.ts` pattern), so the ordering rules below are
 * testable against a fake without a network or a D1.
 */
export interface ComponentRecords {
  /** Persist the source in one of the two writable tiers. `canvasId` is always the canvas
   *  the write is performed FROM — for a shared write it is the entitlement proof, which is
   *  why it is present even though the shared library has no canvas of its own.
   *  THROWS when the store refuses or is unreachable. */
  write(tier: ComponentTier, canvasId: string, module: string, source: string): Promise<void>;
  /** The stored source, or null when that tier holds no Record for that name. */
  read(tier: ComponentTier, canvasId: string, module: string): Promise<string | null>;
  /** Every version of the Component in that tier, newest first: who changed it and when. */
  history(tier: ComponentTier, canvasId: string, module: string): Promise<ComponentVersion[]>;
  /** Make an earlier version of that tier's Component current again, returning the NEW
   *  revision — null when there is no such version. A VERSION number goes out; the source is
   *  read and re-put on the store's own side and never comes back through here. */
  restore(tier: ComponentTier, canvasId: string, module: string, version: number): Promise<number | null>;
  /** The whole library this canvas can see — own and shared Records plus the PLATFORM tier,
   *  which the edge knows from its build-time manifest — each entry labelled with the tier it
   *  resolves in. THROWS when the store is unreachable: an empty library is what makes an
   *  agent author a duplicate of everything, so it must never stand in for "could not ask". */
  list(canvasId: string): Promise<ComponentInfo[]>;
  /** Move the Component from this canvas into the shared library — one change of tier, so it
   *  can never end up in both libraries or in neither. THROWS with the store's reason. */
  promote(canvasId: string, module: string): Promise<void>;
  /** Copy the shared Component into this canvas's own tier so it can diverge deliberately. */
  adopt(canvasId: string, module: string): Promise<void>;
  /** Persist an own-tier DATA file (`sales.json`). Same rules, different door: the edge
   *  enforces the closed extension set and the size cap. THROWS when the store refuses. */
  writeData(canvasId: string, name: string, source: string): Promise<void>;
  /** The stored data-file content, or null when the own tier holds no Record for that name. */
  readData(canvasId: string, name: string): Promise<string | null>;
}

/**
 * The Record store, attributing every write to `author` (ADR-0022 decision 4): the user who
 * started it — a chat turn's initiator, or the edge-stamped `x-canvas-author` on a direct write.
 * A container serves every member of its workspace, so no fixed id can stand in. Unknown (a
 * guest, the voice agent, a headless run) ⇒ **null**: a version row is the permanent answer to
 * "who changed this", and a placeholder there is a history that LOOKS attributed and is not.
 * `userId` is ATTRIBUTION — the edge decides permission itself.
 */
export function componentRecordsOver(rpc: PlatformRpc, workspaceId: string, author: string | null): ComponentRecords {
  const userId = author;
  return {
    write: async (tier, canvasId, module, source) =>
      void (await rpc.componentWrite({ workspaceId, canvasId, tier, userId, name: module, source })),
    read: (tier, canvasId, module) => rpc.componentRead({ workspaceId, canvasId, tier, name: module }),
    history: (tier, canvasId, module) => rpc.componentHistory({ workspaceId, canvasId, tier, name: module }),
    restore: (tier, canvasId, module, version) =>
      rpc.componentRestore({ workspaceId, canvasId, tier, userId, name: module, version }),
    list: (canvasId) => rpc.componentList({ workspaceId, canvasId }),
    promote: async (canvasId, module) => void (await rpc.componentPromote({ workspaceId, canvasId, userId, name: module })),
    adopt: async (canvasId, module) => void (await rpc.componentAdopt({ workspaceId, canvasId, userId, name: module })),
    writeData: async (canvasId, name, source) => void (await rpc.dataWrite({ workspaceId, canvasId, userId, name, source })),
    readData: (canvasId, name) => rpc.dataRead({ workspaceId, canvasId, name }),
  };
}

/** This container's platform-RPC door, resolved once from env: null when there is no edge in
 *  front of this process (local dev without the Worker, the unit suite) — an explicit state,
 *  not a fallback: with no store the filesystem is all there is. */
const recordsDoor = (() => {
  const env = loadWebPocEnv();
  const rpc = platformRpcFromEnv(env);
  // 'default' is the legacy/prod workspace id (worker/shell-routing.ts DEFAULT_WORKSPACE_ID).
  return rpc ? { rpc, workspaceId: env.CANVAS_WORKSPACE || 'default' } : null;
})();

/** The env-wired store whose writes are attributed to `author`; null with no edge in front. */
export function componentRecordsFor(author: string | null): ComponentRecords | null {
  return recordsDoor ? componentRecordsOver(recordsDoor.rpc, recordsDoor.workspaceId, author) : null;
}

/**
 * One writer at a time per module name, in this process. A write is two steps (the Record,
 * then the file), and two of them interleaved can leave the file a version behind the Record:
 * the second save's Record lands last while the first save's file does. The file is what the
 * pad is served and what `call_component` imports, and who wrote the Record is what decides
 * whether a member is served it at all, so the two must not disagree. Everything in this
 * process that writes a component file goes through here.
 */
const componentLocks = new Map<string, Promise<unknown>>();
function withComponentLock<T>(module: string, run: () => Promise<T>): Promise<T> {
  const before = componentLocks.get(module) ?? Promise.resolve();
  const mine = before.then(run, run);
  const settled = mine.catch(() => {});
  componentLocks.set(module, settled);
  void settled.then(() => {
    if (componentLocks.get(module) === settled) componentLocks.delete(module);
  });
  return mine;
}

/**
 * Write the own-tier file of `module` again from its Record, whatever is on disk now. Asked by
 * the edge before a member's approval takes effect (`worker/held-components.ts`), so the file
 * a member is then served is the text of the version they approved. True when there was a
 * Record to render. With no store in front of this process there is nothing to render from.
 */
export async function renderComponent(
  module: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<boolean> {
  fileIn(ownDir(canvasId), module); // validates the name before anything is asked
  return withComponentLock(module, async () => (await materializeComponent(module, canvasId, records)) !== null);
}

/** The store reads and materialization go through. Null = no edge in front of this process.
 *  Its writes would be unattributed, so a writer passes `componentRecordsFor(author)` instead. */
export const componentRecordStore = componentRecordsFor(null);

function namesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.tsx'))
    .map((f) => f.replace(/\.tsx$/, ''));
}

/** Names (no extension) of every module a canvas can see: own tier, then the workspace
 *  shared library, then the platform base. */
export async function listComponents(
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<string[]> {
  return (await listComponentDetails(canvasId, records)).map((c) => c.name);
}

// The description extractor moved to `shared/component-description.ts` (#363): the EDGE now
// derives the same descriptions from Record sources, and it cannot import a module that pulls
// in `node:fs`. Re-exported here so this file stays the container's one component door.
export { leadingComment };

/** One line of the library. The contract's type, not a mirror of it (CLAUDE.md §7): the edge
 *  composes this answer and the container renders it, so a second declaration here could
 *  drift from the one on the wire. */
export type ComponentInfo = ComponentCatalogEntry;

/**
 * The library this canvas can see: every module's name, its first-comment description, and
 * the TIER it resolves in (own beats shared beats base, ADR-0014 precedence unchanged).
 *
 * The STORE answers it (#363), not the directories. After a recycle the own and shared dirs
 * are empty while their Records are not, and a disk-only listing would report a library the
 * workspace still has — which is precisely what the agent avoids duplicates with, so it would
 * author a second copy of everything. The edge answers all three tiers from one place: the two
 * writable ones as Records, the platform tier from its build-time manifest. Asking it also
 * means the container and the edge give the SAME answer, from one implementation.
 *
 * With no edge in front of this process (local dev without the Worker, the unit suite) the
 * filesystem is all there is, exactly as it was before ADR-0022.
 */
export async function listComponentDetails(
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<ComponentInfo[]> {
  if (records) return await records.list(canvasId);
  const own = ownDir(canvasId);
  const names = [...new Set([...namesIn(own), ...namesIn(SHARED_DIR), ...namesIn(BASE_DIR)])].sort();
  return names.map((name) => {
    const dir = existsSync(fileIn(own, name)) ? own : existsSync(fileIn(SHARED_DIR, name)) ? SHARED_DIR : BASE_DIR;
    let description = '';
    try {
      description = leadingComment(readFileSync(fileIn(dir, name), 'utf8'));
    } catch {
      /* unreadable: name-only card */
    }
    return { name, description, tier: dir === own ? 'own' : dir === SHARED_DIR ? 'shared' : 'base' };
  });
}

/**
 * The mark of the non-member whose version of `module` no member has approved yet
 * (shared/guest-author.ts), when it is this canvas's own Component; else null. The store's
 * answer: with no edge in front of this process there are no guests and nothing is held.
 */
export async function heldAuthorOf(
  module: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<string | null> {
  if (!records) return null;
  return (await records.list(canvasId)).find((c) => c.name === module && c.tier === 'own')?.heldBy ?? null;
}

/** What an agent is told when it asks for the source of a held Component. An agent that has
 *  read the text can write it back under another name, and that copy would be a member's. */
export const heldReadRefusal = (module: string, by: string): string =>
  `${module} was written by ${describeOutsideAuthor(by)} and is waiting for a member's approval. Its source is not shown to an agent until a member approves it with the Approve button on its card on the canvas.`;

/**
 * True when the module IS the workspace's shared source — which the Record decides, not the
 * file. After a recycle the shared file is gone while its Record is not, and answering from
 * disk alone would send the next edit into the canvas's own tier: a silent fork of the one
 * live source, exactly what promote exists to prevent.
 */
export async function isShared(
  module: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<boolean> {
  if (existsSync(fileIn(SHARED_DIR, module))) return true;
  return records ? (await records.read('shared', canvasId, module)) !== null : false;
}

/** The platform tier: image code, never a Record, never written. The last thing tried. */
function baseFile(module: string): string | null {
  const base = fileIn(BASE_DIR, module);
  return existsSync(base) ? base : null;
}

/**
 * Write a Record's source to the file vite compiles from, and return it; null when that tier
 * holds no such Component. This is the ONLY way a component file ever appears on disk —
 * ADR-0022 decision 5 deletes boot restore rather than guarding it, so there can be no "boot
 * restored nothing" bug. That claim was aspirational until #366 actually removed the restore
 * from `scripts/container-start.ts`; `server/boot-contract.test.ts` is what keeps it true.
 * One Component per call: a cold container pays for what is asked for, never for the whole
 * library.
 */
async function materializeInto(
  tier: ComponentTier,
  module: string,
  canvasId: string,
  records: ComponentRecords | null,
  seen: Set<string> = new Set(),
): Promise<string | null> {
  if (!records) return null;
  const dir = tier === 'shared' ? SHARED_DIR : ownDir(canvasId);
  const file = fileIn(dir, module); // validates the name before we ask anything
  seen.add(`${tier}/${module}`);
  const source = await records.read(tier, canvasId, module);
  if (source === null) return null;
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, source);
  // …and the data files it imports, because vite resolves those against the filesystem while
  // it transforms THIS module. A sibling that is still a row here is a broken card.
  for (const sibling of dataSiblingImports(source)) {
    if (existsSync(`${ownDir(canvasId)}${sibling}`)) continue;
    await materializeDataFile(sibling, canvasId, records);
  }
  // …and the same for the MODULES it imports, for exactly the same reason. A Component that
  // nothing places — a kit of shared bits its neighbours import — is never requested over
  // HTTP, so the middleware never materializes it: it can only arrive with its importer.
  for (const sibling of componentSiblingImports(source, tier)) {
    if (seen.has(`${sibling.tier}/${sibling.module}`)) continue;
    const dir = sibling.tier === 'shared' ? SHARED_DIR : ownDir(canvasId);
    if (existsSync(`${dir}${sibling.module}.tsx`)) continue;
    await materializeInto(sibling.tier, sibling.module, canvasId, records, seen);
  }
  return source;
}

/** Materialize the canvas's OWN copy of a module (the vite middleware's path). */
export const materializeComponent = (
  module: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<string | null> => materializeInto('own', module, canvasId, records);

/** Materialize the workspace SHARED copy. `canvasId` is the canvas asking — the edge proves
 *  entitlement to the workspace's library through it, so a shared read still names one. */
export const materializeSharedComponent = (
  module: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<string | null> => materializeInto('shared', module, canvasId, records);

/**
 * Own tier, then shared, then platform (ADR-0014 precedence, unchanged) — but each writable
 * tier is now "the file OR its Record". Consulting the Record before falling through matters:
 * writing a platform module's name shadows it into the canvas, and after a recycle the shadow
 * file is gone while the Record is not. Falling straight through to base would silently hand
 * back the platform component the user deliberately replaced — the substitution that made
 * three promoted cards render blank with no error anywhere.
 */
export async function readComponent(
  module: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<string> {
  return readFileSync(await resolveComponentFile(module, canvasId, records), 'utf8');
}

/**
 * The file a canvas resolves `module` to (the same walk `readComponent` does, materializing
 * a Record-only tier onto disk on the way) as a PATH, for callers that bundle the module
 * rather than read it (`call_component` loads its `commands` export).
 */
export async function resolveComponentFile(
  module: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<string> {
  const own = fileIn(ownDir(canvasId), module);
  if (existsSync(own) || (await materializeComponent(module, canvasId, records)) !== null) return own;

  const shared = fileIn(SHARED_DIR, module);
  if (existsSync(shared) || (await materializeSharedComponent(module, canvasId, records)) !== null) return shared;

  const base = baseFile(module);
  if (base) return base;
  throw new Error(`component "${module}" does not exist (list_components to see what does)`);
}

/**
 * Which writable tier a canvas resolves a module in — the SAME first-match-wins walk a read
 * does, own before shared. An overwrite therefore edits the source that canvas actually
 * resolves: editing a shared module stays the one shared source (propagation), unless this
 * canvas adopted it, which is what adopting is FOR. Falls back to own, which is where a new
 * module is born, and it is also the tier whose history a canvas is asking about.
 *
 * Files first, Records second: on a live container the file answers for free, and only a
 * container that has lost its tree pays for the round trips.
 */
async function resolvedTier(module: string, canvasId: string, records: ComponentRecords | null): Promise<ComponentTier> {
  if (existsSync(fileIn(ownDir(canvasId), module))) return 'own';
  if (existsSync(fileIn(SHARED_DIR, module))) return 'shared';
  if (records) {
    if ((await records.read('own', canvasId, module)) !== null) return 'own';
    if ((await records.read('shared', canvasId, module)) !== null) return 'shared';
  }
  return 'own';
}

/**
 * Create or overwrite a module — in the tier that canvas already resolves it from, else the
 * canvas's own library.
 *
 * ORDERING IS THE POINT (ADR-0022): the Record is persisted FIRST, and only then is the file
 * written. A store write that fails throws, so the tool call fails and the agent can retry;
 * the alternative — the old one — was a disk write that reported success and evaporated at
 * the next bad boot. The file write is best-effort by comparison: under on-demand
 * materialization it is only an HMR trigger.
 */
export function writeComponent(
  module: string,
  source: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<void> {
  return withComponentLock(module, () => writeComponentUnlocked(module, source, canvasId, records));
}

async function writeComponentUnlocked(module: string, source: string, canvasId: string, records: ComponentRecords | null): Promise<void> {
  if (typeof source !== 'string' || source.trim().length === 0) throw new Error('source must be non-empty');
  // Only a source over the cap needs the one it replaces: a Component that was saved before the
  // cap and is already over it may be edited so long as the edit does not grow it.
  if (utf8Bytes(source) > COMPONENT_SOURCE_MAX_BYTES) assertComponentSourceSize(source, await readComponent(module, canvasId, records).catch(() => null));
  const shared = (await resolvedTier(module, canvasId, records)) === 'shared';
  const dir = shared ? SHARED_DIR : ownDir(canvasId);
  const file = fileIn(dir, module); // validates the name before we ask the store anything
  await records?.write(shared ? 'shared' : 'own', canvasId, module, source);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(file, source);
  } catch (err) {
    // Only forgivable because the Record already landed: the next request materializes it.
    if (!records) throw err;
    console.error(`[components] ${module}.tsx did not reach disk; it will materialize on next fetch:`, err);
  }
}

/**
 * What has happened to a Component: every version, newest first, with WHO wrote it and WHEN
 * (ADR-0022 decision 4). Before Records nothing in this product recorded either, which is why
 * the 2026-07-29 loss could only be reconstructed from chat transcripts.
 *
 * The history comes from the store and nowhere else — the filesystem holds exactly one
 * revision and no author at all — so with no edge in front of this process the honest answer
 * is "none", the same explicit state every other Record path has here.
 */
export async function componentHistory(
  module: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<ComponentVersion[]> {
  fileIn(ownDir(canvasId), module); // validates the name before we ask anything
  if (!records) return [];
  // The history of the Component this canvas RESOLVES: a promoted module's past lives under
  // the shared key, and asking the own tier for it would answer "no history" about a
  // Component that has one.
  return await records.history(await resolvedTier(module, canvasId, records), canvasId, module);
}

/**
 * Put a Component back the way it was at an earlier version (#362), returning the NEW revision
 * the restore created. This is what turns history into recovery: before Records, undoing a bad
 * edit meant production credentials and a database fork at a timestamp.
 *
 * A restore is a FORWARD WRITE. It appends a version rather than truncating the ones after the
 * chosen point, so nothing is erased and the restore is itself undoable — a "recover" that
 * destroyed history would just be a second way to lose work.
 *
 * WHERE THE SOURCE LIVES: not here. This sends a version NUMBER; the store reads that version
 * and re-puts it on its own side. What comes back is a revision. The `materializeComponent`
 * that follows is the ORDINARY render path — the same call any read after a recycle makes —
 * and it exists because the stale file on disk is what vite compiles until something replaces
 * it. Moving the row alone would leave the canvas rendering the bad edit.
 */
export async function restoreComponent(
  module: string,
  version: number,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<number> {
  fileIn(ownDir(canvasId), module); // validates the name before we ask anything
  // No edge in front of this process ⇒ no version rows anywhere. Succeeding here would be a
  // recovery that recovered nothing, which is precisely the silent shape ADR-0022 removes.
  if (!records) throw new Error(`no version history for "${module}" — this workspace has no Record store in front of it`);
  // The SAME walk `componentHistory` uses, and that is the point: a restore must act on the
  // Component whose history the caller was just shown. Choosing the tiers differently would
  // let `component_history` list a promoted module's past while the restore quietly rebuilt
  // it in the canvas's own library — a fork of the one live source, which promote exists to
  // prevent.
  return withComponentLock(module, async () => {
    const tier = await resolvedTier(module, canvasId, records);
    const rev = await records.restore(tier, canvasId, module, version);
    if (rev === null) throw new Error(`no version ${version} of "${module}": component_history lists the versions that exist`);
    await (tier === 'shared' ? materializeSharedComponent : materializeComponent)(module, canvasId, records);
    return rev;
  });
}

// Data files live NEXT TO components so vite resolves `import data from "./sales.json"`.
// Non-executable extensions only — code must go through writeComponent (the registered,
// hot-reloading path); a data door that accepts .tsx would just be the bypass again.
//
// The name rule, the size cap and the JSON rule are one definition in `shared/bridge-wire.ts`,
// checked here so the agent gets the message without a round trip AND at the edge, which
// never trusts the container's payload. The cap is re-derived from what the store can hold
// (ADR-0022); the old 1 MiB number was justified by a tar sink that no longer exists.

/** True when a data file of this name lives in the shared library, which is where
 *  `writeDataFile` would then write it. The name is checked first: it becomes a path. */
export function isSharedDataFile(name: string): boolean {
  assertDataFileName(name);
  return existsSync(`${SHARED_DIR}${name}`);
}

/**
 * Create or overwrite a data file a component can import as a sibling — shared lib if it
 * already lives there (one shared source, like writeComponent), else the canvas own dir.
 *
 * Same ORDERING as `writeComponent` (ADR-0022): the Record is persisted first and the file
 * written second, so a store write that fails fails the tool call instead of reporting
 * success for content that will evaporate at the next recycle.
 */
export async function writeDataFile(
  name: string,
  source: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<void> {
  assertDataFileName(name);
  assertDataFileSource(name, source);
  const shared = isSharedDataFile(name);
  const dir = shared ? SHARED_DIR : ownDir(canvasId);
  // The shared tier is still filesystem-only; it becomes a Record in a later slice of #354.
  if (!shared) await records?.writeData(canvasId, name, source);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(`${dir}${name}`, source);
  } catch (err) {
    // Only forgivable because the Record already landed: the next request materializes it.
    if (shared || !records) throw err;
    console.error(`[components] ${name} did not reach disk; it will materialize on next fetch:`, err);
  }
}

/**
 * Write an own-tier data-file Record to the file vite reads, and return its content; null
 * when the store holds no such data file. The data-file half of `materializeComponent`.
 */
export async function materializeDataFile(
  name: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  records: ComponentRecords | null = componentRecordStore,
): Promise<string | null> {
  if (!records) return null;
  assertDataFileName(name); // validates before we ask anything, and before any path is built
  const dir = ownDir(canvasId);
  const source = await records.readData(canvasId, name);
  if (source === null) return null;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}${name}`, source);
  return source;
}

/**
 * Pure: the data siblings a module's source imports (`./sales.json`, `./notes.md?raw`).
 *
 * Why a Component cannot materialize alone: vite resolves a relative import against the
 * FILESYSTEM while it transforms the importing module, so a missing sibling is a failed
 * import analysis — the browser never gets as far as requesting the data file, and the card
 * is broken. The siblings have to be on disk by the time vite reads the module that imports
 * them, which means they come down WITH it.
 */
function dataSiblingImports(source: string): string[] {
  const re = /['"]\.\/([A-Za-z][A-Za-z0-9_-]*\.(?:json|csv|txt|md))(?:\?[^'"]*)?['"]/g;
  return [...new Set([...source.matchAll(re)].map((m) => m[1] as string))];
}

/**
 * Pure: the Component modules a source imports, and the tier each resolves in — `./Kit` in the
 * importer's own tier, `@shared/Kit` in the workspace library (the vite alias).
 *
 * The data-sibling rule applied to code. A relative import is resolved from disk during
 * transform, so a kit module that is only ever imported — never placed on a canvas, so never
 * fetched, so never materialized by the middleware — has to travel with whatever imports it.
 */
function componentSiblingImports(source: string, tier: ComponentTier): Array<{ tier: ComponentTier; module: string }> {
  const own = /['"]\.\/([A-Za-z][A-Za-z0-9_-]*)(?:\.tsx)?['"]/g;
  const shared = /['"]@shared\/([A-Za-z][A-Za-z0-9_-]*)(?:\.tsx)?['"]/g;
  const found = [
    ...[...source.matchAll(own)].map((m) => ({ tier, module: m[1] as string })),
    ...[...source.matchAll(shared)].map((m) => ({ tier: 'shared' as const, module: m[1] as string })),
  ];
  return [...new Map(found.map((s) => [`${s.tier}/${s.module}`, s])).values()];
}

/**
 * Targeted edit: replace an occurrence of `oldStr` with `newStr`. Reads through
 * `readComponent`, so an edit after a recycle patches the stored source rather than racing a
 * file that is not there.
 *
 * Ambiguity is REFUSED rather than resolved to the first match: two identical snippets are
 * indistinguishable in a diff review, so silently picking one edits the occurrence the caller
 * did not mean and looks correct afterwards. `replaceAll` is how a caller says it meant all of
 * them — the deliberate answer to the same question, which is why it lifts the check.
 */
export async function editComponent(
  module: string,
  oldStr: string,
  newStr: string,
  canvasId: string = DEFAULT_CANVAS_ID,
  replaceAll = false,
  records: ComponentRecords | null = componentRecordStore,
): Promise<void> {
  // The read and the write are one step under the module's lock, so a save that lands between
  // them is not silently undone by this edit.
  return withComponentLock(module, () => editComponentUnlocked(module, oldStr, newStr, canvasId, replaceAll, records));
}

async function editComponentUnlocked(
  module: string,
  oldStr: string,
  newStr: string,
  canvasId: string,
  replaceAll: boolean,
  records: ComponentRecords | null,
): Promise<void> {
  const cur = await readComponent(module, canvasId, records);
  const first = cur.indexOf(oldStr);
  if (first === -1) throw new Error('old_string not found — read_component first and copy the exact text');
  if (!replaceAll && cur.indexOf(oldStr, first + 1) !== -1) {
    throw new Error('old_string is not unique — include more surrounding context, or pass replace_all');
  }
  // split/join rather than a RegExp: the anchor is arbitrary source text, and escaping it
  // into a pattern is a bug waiting for the first component containing a `(` or a `$`.
  const next = replaceAll ? cur.split(oldStr).join(newStr) : cur.slice(0, first) + newStr + cur.slice(first + oldStr.length);
  await writeComponentUnlocked(module, next, canvasId, records);
}

/**
 * Move a component from a canvas's own library into the workspace shared library (one live
 * source). Placed instances keep referencing it by bare name; the loader falls back to shared.
 *
 * The STORE performs the move — one change of tier, so the Component is never in both
 * libraries and never in neither — and only then is the disk re-rendered from the result, in
 * the order that keeps a half-finished render harmless: the shared file lands BEFORE the own
 * file goes, so no instant exists where the name resolves past both writable tiers and onto a
 * same-named platform component.
 */
export async function promoteComponent(
  canvasId: string,
  module: string,
  records: ComponentRecords | null = componentRecordStore,
): Promise<void> {
  const src = fileIn(ownDir(canvasId), module); // validates the name before anything else
  const dest = fileIn(SHARED_DIR, module);
  if (!records) {
    // No edge in front of this process (local dev without the Worker, the unit suite): the
    // filesystem is the only truth there is, so the move IS the promote.
    if (!existsSync(src)) throw new Error(`component "${module}" is not in canvas "${canvasId}" own dir to promote`);
    if (existsSync(dest)) throw new Error(`a shared component "${module}" already exists`);
    if (!existsSync(SHARED_DIR)) mkdirSync(SHARED_DIR, { recursive: true });
    renameSync(src, dest);
    return;
  }
  await records.promote(canvasId, module); // throws → nothing moved, the own copy is untouched
  await materializeSharedComponent(module, canvasId, records);
  if (existsSync(src)) rmSync(src);
}

/** Copy a shared component back into a canvas's own library so that canvas can diverge (its
 * own tier then wins own-first resolution, decoupling it from later shared edits). */
export async function adoptSharedComponent(
  canvasId: string,
  module: string,
  records: ComponentRecords | null = componentRecordStore,
): Promise<void> {
  const src = fileIn(SHARED_DIR, module);
  if (!records) {
    if (!existsSync(src)) throw new Error(`no shared component "${module}" to copy`);
    const dir = ownDir(canvasId);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    copyFileSync(src, fileIn(dir, module));
    return;
  }
  await records.adopt(canvasId, module);
  await materializeComponent(module, canvasId, records);
}
