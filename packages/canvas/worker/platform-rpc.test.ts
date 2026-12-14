import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createClient } from '@libsql/client';
import { makeDb } from '../web-poc/lib/db/index.ts';
import * as canvasRegistry from '../web-poc/lib/db/queries/canvases.ts';
import { createShareLink, revokeShareLink } from '../web-poc/lib/db/queries/share-links.ts';
import { createWorkspace } from '../web-poc/lib/db/queries/workspaces.ts';
import { user } from '../web-poc/lib/db/schema.ts';
import { DATA_MAX_BYTES } from '../shared/bridge-wire.ts';
import {
  ComponentHistoryOutput,
  ComponentListOutput,
  ComponentReadOutput,
  ComponentRestoreOutput,
  ComponentWriteOutput,
  DataReadOutput,
  DataWriteOutput,
  HOLDS_GUEST_WRITES_HEADER,
  PLATFORM_RPC_PATH,
  SkillListOutput,
  SkillWriteOutput,
  platformRpcToken,
} from '../shared/platform-rpc.ts';
import { workspaceKey } from '../shared/workspace-key.ts';
import { componentStore } from './component-store.ts';
import { GUEST_SAVE_DURING_UPDATE, handlePlatformRpc } from './platform-rpc.ts';
import { d1RecordStore } from './record-store.ts';
import { d1SkillFileStore } from './skill-file-store.ts';

// The platform RPC (ADR-0018): the container's ONLY way back into the platform data layer.
// Named, behavioural operations. No query, no exec, no table name: the rejected sqlite-proxy
// alternative is unrepresentable in this surface by construction.
//
// The edge half is exercised against a real in-memory platform data layer built from the
// Drizzle migrations, so these are behaviour tests, not mock choreography.

const MIGRATIONS_DIR = fileURLToPath(new URL('../web-poc/lib/db/migrations', import.meta.url));
function migrationStatements(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .flatMap((f) =>
      readFileSync(`${MIGRATIONS_DIR}/${f}`, 'utf8')
        .split('--> statement-breakpoint')
        .map((s) => s.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim())
        .filter(Boolean),
    );
}

async function freshDb() {
  const client = createClient({ url: ':memory:' });
  for (const stmt of migrationStatements()) await client.execute(stmt);
  return makeDb(client);
}

const SECRET = 'better-auth-test-secret';

/** The bearer a container for `workspaceId` presents (#374): derived from that workspace's key. */
const bearerFor = async (workspaceId: string) => platformRpcToken(await workspaceKey(SECRET, workspaceId));

/** The workspace a payload names, which is the workspace whose container sends it. */
const namedWorkspace = (body: unknown): string => (body as { input?: { workspaceId?: string } })?.input?.workspaceId ?? '';

const rpc = async (
  body: unknown,
  opts: {
    db: Awaited<ReturnType<typeof freshDb>>;
    /** Override the bearer. `null` sends none. Default: the bearer of the workspace the body names. */
    token?: string | null;
  },
): Promise<Response> =>
  handlePlatformRpc(
    new Request(`https://app.cedarpad.com${PLATFORM_RPC_PATH}`, {
      method: 'POST',
      headers: opts.token === null ? {} : { authorization: `Bearer ${opts.token ?? (await bearerFor(namedWorkspace(body)))}` },
      body: JSON.stringify(body),
    }),
    { BETTER_AUTH_SECRET: SECRET } as never,
    { db: opts.db },
  );

describe('platform RPC: the edge authenticates the caller', () => {
  test('an unauthenticated request cannot invoke an operation', async () => {
    const db = await freshDb();
    const res = await rpc(
      { op: 'component.read', input: { workspaceId: 'w', canvasId: 'c', tier: 'own', name: 'Card' } },
      { db, token: null },
    );
    expect(res.status).toBe(401);
  });
});

// #374: the bearer proves WHICH WORKSPACE a container is, not only that it is one. Before, every
// container minted the identical constant, and the edge's ownership checks could only reject a
// mismatched (workspace, canvas) pair: a container naming a real, consistent pair that belonged
// to someone else passed them all.
describe('platform RPC: the bearer is bound to the workspace the payload names (#374)', () => {
  const component = (workspaceId: string, canvasId: string, source = 'export default () => null;') => ({
    op: 'component.write' as const,
    input: { workspaceId, canvasId, userId: 'u_1', name: 'KpiCard', source },
  });

  test("a container for workspace A cannot write workspace B's canvas, even with a coherent (B, canvas of B) pair", async () => {
    const db = await freshDb();
    const canvasB = await registerCanvas(db, 'ws_b');

    // The attack: A's own bearer, a payload that names B and one of B's real canvases.
    const res = await rpc(component('ws_b', canvasB, 'export default () => "owned";'), { db, token: await bearerFor('ws_a') });
    expect(res.status).toBe(401);

    // Nothing landed in B's Record, and B's own container still reads an empty library.
    const read = await rpc({ op: 'component.read', input: { workspaceId: 'ws_b', canvasId: canvasB, name: 'KpiCard' } }, { db });
    expect(ComponentReadOutput.parse(await read.json()).source).toBeNull();
  });

  test('the same holds for every operation: reads, history, restore, promote, data and skills', async () => {
    const db = await freshDb();
    const canvasB = await registerCanvas(db, 'ws_b');
    const asA = await bearerFor('ws_a');
    const bodies = [
      { op: 'component.read', input: { workspaceId: 'ws_b', canvasId: canvasB, name: 'KpiCard' } },
      { op: 'component.history', input: { workspaceId: 'ws_b', canvasId: canvasB, name: 'KpiCard' } },
      { op: 'component.list', input: { workspaceId: 'ws_b', canvasId: canvasB } },
      { op: 'component.restore', input: { workspaceId: 'ws_b', canvasId: canvasB, userId: 'u_1', name: 'KpiCard', version: 1 } },
      { op: 'component.promote', input: { workspaceId: 'ws_b', canvasId: canvasB, userId: 'u_1', name: 'KpiCard' } },
      { op: 'component.adopt', input: { workspaceId: 'ws_b', canvasId: canvasB, userId: 'u_1', name: 'KpiCard' } },
      { op: 'data.write', input: { workspaceId: 'ws_b', canvasId: canvasB, userId: 'u_1', name: 'rows.json', source: '[]' } },
      { op: 'data.read', input: { workspaceId: 'ws_b', canvasId: canvasB, name: 'rows.json' } },
      { op: 'skill.list', input: { workspaceId: 'ws_b' } },
      { op: 'skill.write', input: { workspaceId: 'ws_b', userId: 'u_1', skill: 'poison', files: [{ path: 'SKILL.md', content: 'x' }] } },
    ];
    for (const body of bodies) {
      expect((await rpc(body, { db, token: asA })).status, body.op).toBe(401);
    }
  });

  test("workspace B's own bearer works for B, so the check is not simply refusing everything", async () => {
    const db = await freshDb();
    const canvasB = await registerCanvas(db, 'ws_b');
    expect((await rpc(component('ws_b', canvasB), { db })).status).toBe(200);
  });

  test('the old constant bearer, derived straight from the secret, opens no workspace', async () => {
    const db = await freshDb();
    const canvasA = await registerCanvas(db, 'ws_a');
    const legacy = await platformRpcToken(SECRET);
    expect((await rpc(component('ws_a', canvasA), { db, token: legacy })).status).toBe(401);
    expect((await rpc(component('default', 'default'), { db, token: legacy })).status).toBe(401);
  });

  test('a payload that names no workspace cannot be authenticated: 401, not 400', async () => {
    const db = await freshDb();
    const bodies = [{}, { op: 'component.read' }, { op: 'component.read', input: {} }, { op: 'component.read', input: { workspaceId: '' } }, null];
    for (const body of bodies) {
      expect((await rpc(body, { db, token: await bearerFor('ws_a') })).status, JSON.stringify(body)).toBe(401);
    }
  });

  test('a good bearer with a body that fails the contract is still a 400', async () => {
    const db = await freshDb();
    const res = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a' } }, { db });
    expect(res.status).toBe(400);
  });

  test('with no secret configured at the edge nothing is admitted', async () => {
    const db = await freshDb();
    const res = await handlePlatformRpc(
      new Request(`https://app.cedarpad.com${PLATFORM_RPC_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await bearerFor('ws_a')}` },
        body: JSON.stringify({ op: 'skill.list', input: { workspaceId: 'ws_a' } }),
      }),
      {} as never,
      { db },
    );
    expect(res.status).toBe(401);
  });
});

// --- Records (ADR-0022) ------------------------------------------------------------
// Component source crosses the container/edge boundary as a DOMAIN VERB, and the edge —
// not the container's payload — decides whether the write is allowed and well-formed.

/** A canvas registered to a workspace, so the ownership check has something real to check. */
const registerCanvas = async (db: Awaited<ReturnType<typeof freshDb>>, workspaceId: string) =>
  (await canvasRegistry.create(db, { workspaceId, name: 'Board' })).id;

describe('platform RPC: component.write / component.read', () => {
  test('a written Component is readable back as a Record', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');

    const written = await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'KpiCard', source: 'export default () => null;' } },
      { db },
    );
    expect(written.status).toBe(200);
    expect(ComponentWriteOutput.parse(await written.json()).rev).toBe(1);

    const read = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a', canvasId, name: 'KpiCard' } }, { db });
    expect(read.status).toBe(200);
    expect(ComponentReadOutput.parse(await read.json()).source).toBe('export default () => null;');
  });

  test('reading a Component nobody wrote answers "absent", not an error', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const read = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a', canvasId, name: 'Ghost' } }, { db });
    expect(read.status).toBe(200);
    expect(ComponentReadOutput.parse(await read.json()).source).toBeNull();
  });

  test('the edge refuses a canvas that does not belong to the named workspace', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_owner');

    const res = await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_intruder', canvasId, userId: 'u_1', name: 'Card', source: 'x' } },
      { db },
    );
    expect(res.status).toBe(403);
    // …and nothing was stored under the real owner either.
    const read = await rpc({ op: 'component.read', input: { workspaceId: 'ws_owner', canvasId, name: 'Card' } }, { db });
    expect(ComponentReadOutput.parse(await read.json()).source).toBeNull();
  });

  test('the edge refuses a canvas with no registry row at all', async () => {
    const db = await freshDb();
    const res = await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_a', canvasId: 'cv_never_registered', userId: 'u_1', name: 'Card', source: 'x' } },
      { db },
    );
    expect(res.status).toBe(403);
  });

  test('the legacy default canvas is writable only under the legacy default workspace', async () => {
    const db = await freshDb();
    const ok = await rpc(
      { op: 'component.write', input: { workspaceId: 'default', canvasId: 'default', userId: 'u_1', name: 'Card', source: 'x' } },
      { db },
    );
    expect(ok.status).toBe(200);

    const nope = await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_other', canvasId: 'default', userId: 'u_1', name: 'Card', source: 'x' } },
      { db },
    );
    expect(nope.status).toBe(403);
  });

  test('the edge validates the name itself — a traversing name never reaches the store', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const res = await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: '../../../etc/passwd', source: 'x' } },
      { db },
    );
    expect(res.status).toBe(400);
  });

  test('the edge refuses a blank source rather than storing an empty Component', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const res = await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'Card', source: '   \n' } },
      { db },
    );
    expect(res.status).toBe(400);
  });

  // The SHARED tier has no canvas of its own, so the ownership check above has nothing to
  // look up — and "no canvas to check" must never quietly mean "no check". A shared-tier
  // operation therefore names the canvas it is acting FROM, that canvas is checked exactly
  // as an own-tier write is, and the null canvas key is minted at the EDGE. The container
  // never sends the null: entitlement to a workspace's shared library is proved by naming a
  // canvas the registry agrees is in it.
  test('a shared-tier write is readable back from the shared tier of that workspace', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');

    const written = await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_a', canvasId, tier: 'shared', userId: 'u_1', name: 'Legend', source: 'shared source' } },
      { db },
    );
    expect(written.status).toBe(200);

    const shared = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a', canvasId, tier: 'shared', name: 'Legend' } }, { db });
    expect(ComponentReadOutput.parse(await shared.json()).source).toBe('shared source');
    // …and it did NOT land in the calling canvas's own library: the tier is a real distinction.
    const own = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a', canvasId, name: 'Legend' } }, { db });
    expect(ComponentReadOutput.parse(await own.json()).source).toBeNull();
  });

  test('a shared-tier write for a workspace the caller cannot name a canvas in is refused', async () => {
    const db = await freshDb();
    const victim = await registerCanvas(db, 'ws_victim');
    await registerCanvas(db, 'ws_intruder');

    // Naming someone else's canvas under your own workspace: the pair is a lie, so 403.
    const stolen = await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_intruder', canvasId: victim, tier: 'shared', userId: 'u_1', name: 'Legend', source: 'x' } },
      { db },
    );
    expect(stolen.status).toBe(403);

    // Naming no real canvas at all — the shape that would let any authenticated container
    // write into any workspace's shared library if the check degenerated to nothing.
    const invented = await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_victim', canvasId: 'cv_never_registered', tier: 'shared', userId: 'u_1', name: 'Legend', source: 'x' } },
      { db },
    );
    expect(invented.status).toBe(403);

    expect(await d1RecordStore(db).get({ workspaceId: 'ws_victim', canvasId: null, name: 'Legend' })).toBeNull();
    expect(await d1RecordStore(db).get({ workspaceId: 'ws_intruder', canvasId: null, name: 'Legend' })).toBeNull();
  });

  test('each workspace has its own shared library', async () => {
    const db = await freshDb();
    const [a, b] = [await registerCanvas(db, 'ws_a'), await registerCanvas(db, 'ws_b')];
    await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_a', canvasId: a, tier: 'shared', userId: 'u_1', name: 'Legend', source: 'a source' } },
      { db },
    );

    const other = await rpc({ op: 'component.read', input: { workspaceId: 'ws_b', canvasId: b, tier: 'shared', name: 'Legend' } }, { db });
    expect(ComponentReadOutput.parse(await other.json()).source).toBeNull();
  });
});

describe('platform RPC: component.promote / component.adopt', () => {
  test('promote moves the Component into the shared library and out of the canvas', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    await rpc({ op: 'component.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'Legend', source: 'v1' } }, { db });

    const promoted = await rpc({ op: 'component.promote', input: { workspaceId: 'ws_a', canvasId, userId: 'u_2', name: 'Legend' } }, { db });
    expect(promoted.status).toBe(200);

    const shared = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a', canvasId, tier: 'shared', name: 'Legend' } }, { db });
    expect(ComponentReadOutput.parse(await shared.json()).source).toBe('v1');
    const own = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a', canvasId, name: 'Legend' } }, { db });
    expect(ComponentReadOutput.parse(await own.json()).source).toBeNull();
  });

  test('adopt copies the shared Component into the canvas and leaves it shared', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_a', canvasId, tier: 'shared', userId: 'u_1', name: 'Legend', source: 'shared source' } },
      { db },
    );

    const adopted = await rpc({ op: 'component.adopt', input: { workspaceId: 'ws_a', canvasId, userId: 'u_2', name: 'Legend' } }, { db });
    expect(adopted.status).toBe(200);

    const own = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a', canvasId, name: 'Legend' } }, { db });
    expect(ComponentReadOutput.parse(await own.json()).source).toBe('shared source');
    const shared = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a', canvasId, tier: 'shared', name: 'Legend' } }, { db });
    expect(ComponentReadOutput.parse(await shared.json()).source).toBe('shared source');
  });

  test('promote and adopt are refused for a canvas that is not in the named workspace', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_owner');
    await rpc({ op: 'component.write', input: { workspaceId: 'ws_owner', canvasId, userId: 'u_1', name: 'Legend', source: 'v1' } }, { db });

    const promote = await rpc({ op: 'component.promote', input: { workspaceId: 'ws_intruder', canvasId, userId: 'u_1', name: 'Legend' } }, { db });
    expect(promote.status).toBe(403);
    const adopt = await rpc({ op: 'component.adopt', input: { workspaceId: 'ws_intruder', canvasId, userId: 'u_1', name: 'Legend' } }, { db });
    expect(adopt.status).toBe(403);
    // The Component is still exactly where its owner left it.
    expect((await d1RecordStore(db).get({ workspaceId: 'ws_owner', canvasId, name: 'Legend' }))?.source).toBe('v1');
  });

  test('a promote the store refuses is a failure, not a success — and nothing moves', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    await rpc({ op: 'component.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'Legend', source: 'v1' } }, { db });
    await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_a', canvasId, tier: 'shared', userId: 'u_1', name: 'Legend', source: 'theirs' } },
      { db },
    );

    const res = await rpc({ op: 'component.promote', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'Legend' } }, { db });
    expect(res.status).toBe(400);
    expect((await d1RecordStore(db).get({ workspaceId: 'ws_a', canvasId, name: 'Legend' }))?.source).toBe('v1');
    expect((await d1RecordStore(db).get({ workspaceId: 'ws_a', canvasId: null, name: 'Legend' }))?.source).toBe('theirs');
  });
});

describe('platform RPC: component.write / component.read (history)', () => {
  test('a rewrite bumps the rev and history records who wrote each one', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const input = { workspaceId: 'ws_a', canvasId, name: 'Card' };
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'v1' } }, { db });
    const second = await rpc({ op: 'component.write', input: { ...input, userId: 'u_2', source: 'v2' } }, { db });

    expect(ComponentWriteOutput.parse(await second.json()).rev).toBe(2);
    const versions = await d1RecordStore(db).listVersions({ workspaceId: 'ws_a', canvasId, name: 'Card' });
    expect(versions.map((v) => [v.version, v.source, v.createdBy])).toEqual([
      [2, 'v2', 'u_2'],
      [1, 'v1', 'u_1'],
    ]);
  });
});

describe('platform RPC: component.history', () => {
  test('a Component reports its versions newest first, each with its author', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const input = { workspaceId: 'ws_a', canvasId, name: 'Card' };
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'v1' } }, { db });
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_2', source: 'v2' } }, { db });

    const res = await rpc({ op: 'component.history', input }, { db });
    expect(res.status).toBe(200);
    const { versions } = ComponentHistoryOutput.parse(await res.json());
    expect(versions.map((v) => [v.version, v.createdBy])).toEqual([
      [2, 'u_2'],
      [1, 'u_1'],
    ]);
    // The timestamp survives the hop as a real instant, not a string nobody can order.
    expect(versions[0]?.createdAt).toBeInstanceOf(Date);
  });

  test('the history omits the source — asking what happened must not cost the whole corpus', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const input = { workspaceId: 'ws_a', canvasId, name: 'Card' };
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'a very long component source' } }, { db });

    const body = await (await rpc({ op: 'component.history', input }, { db })).text();
    expect(body).not.toContain('a very long component source');
  });

  test('a Component nobody wrote has an empty history, not an error', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const res = await rpc({ op: 'component.history', input: { workspaceId: 'ws_a', canvasId, name: 'Ghost' } }, { db });
    expect(ComponentHistoryOutput.parse(await res.json()).versions).toEqual([]);
  });

  test('a write from a container with no identity is stored UNATTRIBUTED, not under a placeholder', async () => {
    // "We do not know who" is a real state. A history that names a placeholder no user query
    // will ever match looks attributed and is not — the failure mode this slice exists to close.
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const input = { workspaceId: 'ws_a', canvasId, name: 'Card' };
    const written = await rpc({ op: 'component.write', input: { ...input, userId: null, source: 'v1' } }, { db });
    expect(written.status).toBe(200);

    const { versions } = ComponentHistoryOutput.parse(await (await rpc({ op: 'component.history', input }, { db })).json());
    expect(versions.map((v) => v.createdBy)).toEqual([null]);
  });

  test('the edge refuses a canvas that does not belong to the named workspace', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_owner');
    await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_owner', canvasId, userId: 'u_1', name: 'Card', source: 'v1' } },
      { db },
    );

    // History is a read of someone else's workspace unless the same ownership rule gates it.
    const res = await rpc({ op: 'component.history', input: { workspaceId: 'ws_intruder', canvasId, name: 'Card' } }, { db });
    expect(res.status).toBe(403);
  });
});

// The listing verb (#363). The container asks rather than reading its own directories, because
// after a recycle those directories are empty while the Records are not — and because only the
// edge can put the image-only PLATFORM tier in the same answer.
describe('platform RPC: component.list', () => {
  test('answers all three tiers at once, each labelled with the tier it resolves in', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const write = (tier: 'own' | 'shared', name: string, source: string) =>
      rpc({ op: 'component.write', input: { workspaceId: 'ws_a', canvasId, tier, userId: 'u_1', name, source } }, { db });
    await write('own', 'OwnCard', '// Mine.\n');
    await write('shared', 'SharedCard', '// The workspace copy.\n');

    const res = await rpc({ op: 'component.list', input: { workspaceId: 'ws_a', canvasId } }, { db });
    expect(res.status).toBe(200);
    const { components } = ComponentListOutput.parse(await res.json());
    expect(components).toContainEqual({ name: 'OwnCard', description: 'Mine.', tier: 'own', writtenBy: 'member' });
    expect(components).toContainEqual({ name: 'SharedCard', description: 'The workspace copy.', tier: 'shared', writtenBy: 'member' });
    // The platform tier comes from the manifest bundled with the worker — no filesystem.
    expect(components.find((c) => c.name === 'MarkdownCard')?.tier).toBe('base');
  });

  test('the edge refuses a canvas that does not belong to the named workspace', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_owner');
    const res = await rpc({ op: 'component.list', input: { workspaceId: 'ws_intruder', canvasId } }, { db });
    expect(res.status).toBe(403);
  });
});

// Workspace skills as Records (#361). Same "the edge owns the rows" shape as the Component
// verbs, but a two-level key (the skill, then the path inside it) — a skill is a DIRECTORY.
// `skill.list` answers with the workspace's WHOLE tree because that is the only question
// materialization ever asks: the agent SDK discovers skills by SCANNING a directory.
describe('platform RPC: skill.write / skill.list', () => {
  const makeWorkspace = async (db: Awaited<ReturnType<typeof freshDb>>) => {
    await db.insert(user).values({ id: 'u_owner', name: 'Owner', email: 'owner@example.com' }).onConflictDoNothing();
    return (await createWorkspace(db, { name: 'W', ownerUserId: 'u_owner' })).id;
  };

  test('an uploaded multi-file skill comes back as the workspace tree', async () => {
    const db = await freshDb();
    const workspaceId = await makeWorkspace(db);

    const written = await rpc(
      {
        op: 'skill.write',
        input: {
          workspaceId,
          userId: 'u_1',
          skill: 'corpus-linguist',
          files: [
            { path: 'SKILL.md', content: '---\nname: corpus-linguist\n---\nbody' },
            { path: 'data/corpus.yaml', content: 'a: 1' },
          ],
        },
      },
      { db },
    );
    expect(written.status).toBe(200);
    expect(SkillWriteOutput.parse(await written.json()).files).toBe(2);

    const listed = await rpc({ op: 'skill.list', input: { workspaceId } }, { db });
    expect(listed.status).toBe(200);
    expect(SkillListOutput.parse(await listed.json()).files).toEqual([
      { skill: 'corpus-linguist', path: 'SKILL.md', content: '---\nname: "corpus-linguist"\n---\nbody' },
      { skill: 'corpus-linguist', path: 'data/corpus.yaml', content: 'a: 1' },
    ]);
  });

  test('a workspace with no skills lists an empty tree, not an error', async () => {
    const db = await freshDb();
    const listed = await rpc({ op: 'skill.list', input: { workspaceId: await makeWorkspace(db) } }, { db });
    expect(listed.status).toBe(200);
    expect(SkillListOutput.parse(await listed.json()).files).toEqual([]);
  });

  test('one workspace never sees another workspace’s skills', async () => {
    const db = await freshDb();
    const mine = await makeWorkspace(db);
    const theirs = await makeWorkspace(db);
    await rpc(
      { op: 'skill.write', input: { workspaceId: theirs, userId: 'u_1', skill: 'secret', files: [{ path: 'SKILL.md', content: 'x' }] } },
      { db },
    );

    const listed = await rpc({ op: 'skill.list', input: { workspaceId: mine } }, { db });
    expect(SkillListOutput.parse(await listed.json()).files).toEqual([]);
  });

  test('the edge refuses a workspace that does not exist', async () => {
    const db = await freshDb();
    const res = await rpc(
      { op: 'skill.write', input: { workspaceId: 'ws_never_created', userId: 'u_1', skill: 'x', files: [{ path: 'SKILL.md', content: 'x' }] } },
      { db },
    );
    expect(res.status).toBe(403);
  });

  test('the legacy default workspace is writable without a registry row', async () => {
    const db = await freshDb();
    const res = await rpc(
      { op: 'skill.write', input: { workspaceId: 'default', userId: 'u_1', skill: 'x', files: [{ path: 'SKILL.md', content: 'x' }] } },
      { db },
    );
    expect(res.status).toBe(200);
  });

  test.each([['../escape.md'], ['/etc/passwd'], ['.hidden']])(
    'the edge validates the file path itself — %p never reaches the store',
    async (path) => {
      const db = await freshDb();
      const res = await rpc(
        { op: 'skill.write', input: { workspaceId: await makeWorkspace(db), userId: 'u_1', skill: 'ok', files: [{ path, content: 'x' }] } },
        { db },
      );
      expect(res.status).toBe(400);
    },
  );

  test('the edge validates the skill name itself — a traversing name is a 400', async () => {
    const db = await freshDb();
    const res = await rpc(
      {
        op: 'skill.write',
        input: { workspaceId: await makeWorkspace(db), userId: 'u_1', skill: '../evil', files: [{ path: 'SKILL.md', content: 'x' }] },
      },
      { db },
    );
    expect(res.status).toBe(400);
  });

  test('a re-upload bumps the file’s rev and history records who wrote each one', async () => {
    const db = await freshDb();
    const workspaceId = await makeWorkspace(db);
    const upload = (userId: string, content: string) =>
      rpc({ op: 'skill.write', input: { workspaceId, userId, skill: 'linter', files: [{ path: 'SKILL.md', content }] } }, { db });
    await upload('u_1', 'v1');
    await upload('u_2', 'v2');

    const versions = await d1SkillFileStore(db).listVersions({ workspaceId, skill: 'linter', path: 'SKILL.md' });
    // A SKILL.md is stored as content, so a bare body gains the frontmatter naming its skill.
    expect(versions.map((v) => [v.version, v.content, v.createdBy])).toEqual([
      [2, '---\nname: "linter"\n---\nv2', 'u_2'],
      [1, '---\nname: "linter"\n---\nv1', 'u_1'],
    ]);
  });
});

describe('platform RPC: data.write / data.read', () => {
  test('a written data file is readable back as a Record', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');

    const written = await rpc(
      { op: 'data.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'sales.json', source: '{"rows":[1]}' } },
      { db },
    );
    expect(written.status).toBe(200);
    expect(DataWriteOutput.parse(await written.json()).rev).toBe(1);

    const read = await rpc({ op: 'data.read', input: { workspaceId: 'ws_a', canvasId, name: 'sales.json' } }, { db });
    expect(DataReadOutput.parse(await read.json()).source).toBe('{"rows":[1]}');
  });

  test('reading a data file nobody wrote answers "absent", not an error', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const read = await rpc({ op: 'data.read', input: { workspaceId: 'ws_a', canvasId, name: 'ghost.csv' } }, { db });
    expect(read.status).toBe(200);
    expect(DataReadOutput.parse(await read.json()).source).toBeNull();
  });

  test('the edge refuses a canvas that does not belong to the named workspace', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_owner');

    const res = await rpc(
      { op: 'data.write', input: { workspaceId: 'ws_intruder', canvasId, userId: 'u_1', name: 'sales.json', source: '[]' } },
      { db },
    );
    expect(res.status).toBe(403);
    const read = await rpc({ op: 'data.read', input: { workspaceId: 'ws_owner', canvasId, name: 'sales.json' } }, { db });
    expect(DataReadOutput.parse(await read.json()).source).toBeNull();
  });

  test.each([['evil.tsx'], ['../../etc/passwd'], ['noext']])('the edge refuses the name %p at the boundary', async (name) => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const res = await rpc({ op: 'data.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name, source: 'x' } }, { db });
    expect(res.status).toBe(400);
  });

  test('unparseable JSON is a 400 the agent can act on, not a 5xx that reads as a store failure', async () => {
    // The distinction matters: a 5xx means "retry", and retrying a payload that will never
    // parse is a loop. The store's own rule has to surface as a client error.
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const res = await rpc(
      { op: 'data.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'sales.json', source: '{nope' } },
      { db },
    );
    expect(res.status).toBe(400);

    const read = await rpc({ op: 'data.read', input: { workspaceId: 'ws_a', canvasId, name: 'sales.json' } }, { db });
    expect(DataReadOutput.parse(await read.json()).source).toBeNull();
  });

  test('the edge refuses a data file over the cap — a large upload cannot reach the store', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const res = await rpc(
      { op: 'data.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'big.txt', source: 'x'.repeat(DATA_MAX_BYTES + 1) } },
      { db },
    );
    expect(res.status).toBe(400);
  });

  test('a data file far larger than D1 max SQL statement round-trips — values are bound', async () => {
    // D1's maximum SQL *statement* is 100 KB. This is the payload that makes a data file
    // different from a 20 KB Component: interpolated into SQL it would fail outright.
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const big = 'x'.repeat(400_000);

    const written = await rpc(
      { op: 'data.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'big.txt', source: big } },
      { db },
    );
    expect(written.status).toBe(200);

    const read = await rpc({ op: 'data.read', input: { workspaceId: 'ws_a', canvasId, name: 'big.txt' } }, { db });
    expect(DataReadOutput.parse(await read.json()).source).toBe(big);
  });

  test('a rewrite bumps the rev and appends a version, exactly as a Component does', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const input = { workspaceId: 'ws_a', canvasId, name: 'sales.csv' };
    await rpc({ op: 'data.write', input: { ...input, userId: 'u_1', source: 'a,b' } }, { db });
    const second = await rpc({ op: 'data.write', input: { ...input, userId: 'u_2', source: 'c,d' } }, { db });

    expect(DataWriteOutput.parse(await second.json()).rev).toBe(2);
    const versions = await d1RecordStore(db).listVersions({ workspaceId: 'ws_a', canvasId, name: 'sales.csv' });
    expect(versions.map((v) => [v.version, v.source, v.createdBy])).toEqual([
      [2, 'c,d', 'u_2'],
      [1, 'a,b', 'u_1'],
    ]);
  });
});

describe('platform RPC: component.restore', () => {
  // The verb that turns history into recovery (#362). Its SHAPE is the point: the container
  // names a VERSION, and the read-then-put happens entirely here, at the edge. The source
  // never makes the trip out and back — so a restore cannot be forged by a container
  // composing a payload, and a large Component is not shipped twice for no reason.
  test('write v1, write v2, restore v1 — v1 is current again and a v3 records the restore', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const input = { workspaceId: 'ws_a', canvasId, name: 'Card' };
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'v1 source' } }, { db });
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'v2 source' } }, { db });

    const restored = await rpc({ op: 'component.restore', input: { ...input, userId: 'u_2', version: 1 } }, { db });
    expect(restored.status).toBe(200);
    expect(ComponentRestoreOutput.parse(await restored.json()).rev).toBe(3);

    const read = await rpc({ op: 'component.read', input }, { db });
    expect(ComponentReadOutput.parse(await read.json()).source).toBe('v1 source');

    // Append-only: the version that was replaced is still on the record, and the restore is
    // attributed to whoever performed it rather than to the author of the text brought back.
    const { versions } = ComponentHistoryOutput.parse(await (await rpc({ op: 'component.history', input }, { db })).json());
    expect(versions.map((v) => [v.version, v.createdBy])).toEqual([
      [3, 'u_2'],
      [2, 'u_1'],
      [1, 'u_1'],
    ]);
  });

  test('the request names a version, never a source — the edge is where the old text is read', async () => {
    // Structural, not incidental: `component.restore` has no `source` field to carry one, so
    // a container cannot restore a Component to text of its own invention, and the corpus
    // does not cross the hop twice. A `source` in the payload is simply not part of the verb.
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const input = { workspaceId: 'ws_a', canvasId, name: 'Card' };
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'the real v1' } }, { db });

    const res = await rpc({ op: 'component.restore', input: { ...input, userId: 'u_1', version: 1, source: 'forged' } }, { db });
    expect(res.status).toBe(200);
    // The reply carries the new revision and nothing else — the source stayed on this side.
    expect(await res.json()).toEqual({ rev: 2 });
    const read = await rpc({ op: 'component.read', input }, { db });
    expect(ComponentReadOutput.parse(await read.json()).source).toBe('the real v1');
  });

  test('restoring a soft-deleted Component brings it back into the tier', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const input = { workspaceId: 'ws_a', canvasId, name: 'Card' };
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'v1 source' } }, { db });
    await d1RecordStore(db).softDelete({ workspaceId: 'ws_a', canvasId, name: 'Card' });
    expect(ComponentReadOutput.parse(await (await rpc({ op: 'component.read', input }, { db })).json()).source).toBeNull();

    expect((await rpc({ op: 'component.restore', input: { ...input, userId: 'u_1', version: 1 } }, { db })).status).toBe(200);

    expect(ComponentReadOutput.parse(await (await rpc({ op: 'component.read', input }, { db })).json()).source).toBe('v1 source');
    expect((await d1RecordStore(db).list({ workspaceId: 'ws_a', canvasId })).map((r) => r.name)).toEqual(['Card']);
  });

  test('the SHARED tier can be restored too, and the own tier is not what moves', async () => {
    // #359 made the shared library a Record, so its versions exist and `component.history`
    // will list them. A restore that quietly only ever touched the own tier would leave the
    // shared tier with a history and no way to act on it — and worse, would fork the one live
    // source into this canvas, which is the thing promote exists to prevent.
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const shared = { workspaceId: 'ws_a', canvasId, tier: 'shared' as const, name: 'Legend' };
    await rpc({ op: 'component.write', input: { ...shared, userId: 'u_1', source: 'shared v1' } }, { db });
    await rpc({ op: 'component.write', input: { ...shared, userId: 'u_1', source: 'shared v2' } }, { db });

    const restored = await rpc({ op: 'component.restore', input: { ...shared, userId: 'u_2', version: 1 } }, { db });
    expect(restored.status).toBe(200);
    expect(ComponentRestoreOutput.parse(await restored.json()).rev).toBe(3);

    const read = await rpc({ op: 'component.read', input: shared }, { db });
    expect(ComponentReadOutput.parse(await read.json()).source).toBe('shared v1');
    // The canvas's own library was never written into — the restore stayed in the tier it named.
    const own = await rpc({ op: 'component.read', input: { workspaceId: 'ws_a', canvasId, tier: 'own', name: 'Legend' } }, { db });
    expect(ComponentReadOutput.parse(await own.json()).source).toBeNull();
  });

  test('a shared restore still proves entitlement through the canvas it names', async () => {
    // The shared library has no canvas, so the null key is minted at the EDGE and the caller
    // names a real canvas to be checked. A canvas outside the workspace is refused, which is
    // the only thing standing between a caller and another workspace's shared library.
    const db = await freshDb();
    const victim = await registerCanvas(db, 'ws_victim');
    await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_victim', canvasId: victim, tier: 'shared', userId: 'u_1', name: 'Legend', source: 'v1' } },
      { db },
    );

    const res = await rpc(
      { op: 'component.restore', input: { workspaceId: 'ws_intruder', canvasId: victim, tier: 'shared', userId: 'u_x', name: 'Legend', version: 1 } },
      { db },
    );
    expect(res.status).toBe(403);
  });

  test('a version that does not exist is a clean 404, not a 500 and not a silent success', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const input = { workspaceId: 'ws_a', canvasId, name: 'Card' };
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'v1 source' } }, { db });

    const res = await rpc({ op: 'component.restore', input: { ...input, userId: 'u_1', version: 7 } }, { db });
    expect(res.status).toBe(404);
    // And nothing was written: a refused restore must not append a version of its own.
    const { versions } = ComponentHistoryOutput.parse(await (await rpc({ op: 'component.history', input }, { db })).json());
    expect(versions.map((v) => v.version)).toEqual([1]);
  });

  test('a version of a DIFFERENT Component cannot be restored into this one', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    await rpc(
      { op: 'component.write', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'Other', source: 'other v1' } },
      { db },
    );

    const res = await rpc(
      { op: 'component.restore', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'Card', version: 1 } },
      { db },
    );
    expect(res.status).toBe(404);
  });

  test('the edge refuses a canvas that does not belong to the named workspace', async () => {
    // A restore IS a write, so it needs at least the ownership gate a write has: without it a
    // caller could reach into another workspace's canvas and make an old revision current.
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_owner');
    const input = { workspaceId: 'ws_owner', canvasId, name: 'Card' };
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'v1 source' } }, { db });
    await rpc({ op: 'component.write', input: { ...input, userId: 'u_1', source: 'v2 source' } }, { db });

    const res = await rpc(
      { op: 'component.restore', input: { workspaceId: 'ws_intruder', canvasId, userId: 'u_x', name: 'Card', version: 1 } },
      { db },
    );
    expect(res.status).toBe(403);
    // Refused means refused: the Component the intruder aimed at is untouched.
    expect(ComponentReadOutput.parse(await (await rpc({ op: 'component.read', input }, { db })).json()).source).toBe('v2 source');
  });

  test('an unauthenticated caller cannot restore', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const res = await rpc(
      { op: 'component.restore', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'Card', version: 1 } },
      { db, token: null },
    );
    expect(res.status).toBe(401);
  });

  test('a version number that is not a version at all is a 400 at the boundary', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    for (const version of [0, -1, 1.5]) {
      const res = await rpc(
        { op: 'component.restore', input: { workspaceId: 'ws_a', canvasId, userId: 'u_1', name: 'Card', version } },
        { db },
      );
      expect(res.status).toBe(400);
    }
  });
});

// What a guest may write, at the container's door (shared/guest-author.ts, canvas ADR-0021). Two
// rules live here, because this is the one place every write from every container passes:
//  1. a guest's write over what a member wrote is not taken, whatever else it claims; the refusal
//     is an answer with its reason, not a store failure;
//  2. during a release the edge is new before each container is, and a container from before
//     0.5.5 does not mark a guest's writes, so until a container says it does, the writes a
//     guest could be behind are refused.
describe('platform RPC: what a guest may write', () => {
  const GUEST = 'guest:0123456789ab';
  const SOURCE = 'export default () => null;';
  /** One call. `aware`: the container says it marks what a guest writes (0.5.5 on). */
  const call = async (db: Awaited<ReturnType<typeof freshDb>>, body: unknown, aware = true) =>
    handlePlatformRpc(
      new Request(`https://app.cedarpad.com${PLATFORM_RPC_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await bearerFor(namedWorkspace(body))}`, ...(aware ? { [HOLDS_GUEST_WRITES_HEADER]: '1' } : {}) },
        body: JSON.stringify(body),
      }),
      { BETTER_AUTH_SECRET: SECRET } as never,
      { db },
    );
  const write = (canvasId: string, userId: string | null, extra: Record<string, unknown> = {}) => ({
    op: 'component.write' as const,
    input: { workspaceId: 'ws_a', canvasId, tier: 'own', userId, name: 'Card', source: SOURCE, ...extra },
  });
  const authorOf = async (db: Awaited<ReturnType<typeof freshDb>>, canvasId: string) =>
    (await d1RecordStore(db).head({ workspaceId: 'ws_a', canvasId, name: 'Card' }))?.updatedBy ?? null;
  const restore = (canvasId: string, userId: string | null, version: number) => ({
    op: 'component.restore' as const,
    input: { workspaceId: 'ws_a', canvasId, tier: 'own', userId, name: 'Card', version },
  });

  test("a guest's write over a member's Component is a 409 with a way forward, and writes nothing", async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    expect((await call(db, write(canvasId, 'u_1'))).status).toBe(200);

    const refused = await call(db, write(canvasId, GUEST, { source: 'export default () => "taken";' }));
    expect(refused.status).toBe(409);
    const reason = ((await refused.json()) as { error: string }).error;
    expect(reason).toContain('another name');
    expect(await authorOf(db, canvasId)).toBe('u_1');
    expect(await componentStore(d1RecordStore(db)).read({ workspaceId: 'ws_a', canvasId, name: 'Card' })).toBe(SOURCE);
  });

  test('a promote or an adopt the guest rules refuse is a 409 with the reason, like a write and a restore', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const promote = (userId: string) => ({ op: 'component.promote' as const, input: { workspaceId: 'ws_a', canvasId, userId, name: 'Card' } });
    const adopt = (userId: string) => ({ op: 'component.adopt' as const, input: { workspaceId: 'ws_a', canvasId, userId, name: 'Card' } });
    // A guest's own Component, promoted by a member before any member has changed it.
    expect((await call(db, write(canvasId, GUEST))).status).toBe(200);
    const byMember = await call(db, promote('u_1'));
    expect(byMember.status).toBe(409);
    expect(((await byMember.json()) as { error: string }).error).toContain('no member has changed it since');
    // A guest promoting at all.
    expect((await call(db, promote(GUEST))).status).toBe(409);
    // An adopt over a member's own copy, by a guest.
    const shared = componentStore(d1RecordStore(db));
    await shared.write({ workspaceId: 'ws_a', canvasId: null, name: 'Card', source: 'shared', userId: 'u_1' });
    expect((await call(db, write(canvasId, 'u_1'))).status).toBe(200);
    const adopted = await call(db, adopt(GUEST));
    expect(adopted.status).toBe(409);
    expect(await shared.read({ workspaceId: 'ws_a', canvasId, name: 'Card' })).toBe(SOURCE);
    // A refusal that is not the guest rules stays a 400.
    expect((await call(db, adopt('u_1'))).status).toBe(200);
    expect((await call(db, promote('u_1'))).status).toBe(400); // a shared Card already exists
  });

  test('the shared tier is never a guest\'s, whatever canvas the call names', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    const res = await call(db, write(canvasId, GUEST, { tier: 'shared' }));
    expect(res.status).toBe(409);
    expect(await componentStore(d1RecordStore(db)).read({ workspaceId: 'ws_a', canvasId: null, name: 'Card' })).toBeNull();
  });

  test('a guest writes what it wrote, and a member over a guest makes it the member\'s', async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    expect((await call(db, write(canvasId, GUEST))).status).toBe(200);
    expect((await call(db, write(canvasId, GUEST, { source: 'export default () => 2;' }))).status).toBe(200);
    expect((await call(db, write(canvasId, 'u_1', { source: 'export default () => 3;' }))).status).toBe(200);
    expect(await authorOf(db, canvasId)).toBe('u_1');
    // Now it is a member's, so the guest is out again.
    expect((await call(db, write(canvasId, GUEST))).status).toBe(409);
  });

  test("a guest's restore is a write: refused over a member's Component, taken over its own", async () => {
    const db = await freshDb();
    const canvasId = await registerCanvas(db, 'ws_a');
    expect((await call(db, write(canvasId, GUEST))).status).toBe(200); // v1, the guest's
    expect((await call(db, restore(canvasId, GUEST, 1))).status).toBe(200);
    expect((await call(db, write(canvasId, 'u_1'))).status).toBe(200); // v3, a member's
    const refused = await call(db, restore(canvasId, GUEST, 1));
    expect(refused.status).toBe(409);
    expect(await authorOf(db, canvasId)).toBe('u_1');
    // A member bringing back the guest's version is not taking it over: it stays the guest's.
    expect((await call(db, restore(canvasId, 'u_1', 1))).status).toBe(200);
    expect(await authorOf(db, canvasId)).toBe(GUEST);
  });

  describe('a container from before 0.5.5 (it does not say it marks what a guest writes)', () => {
    const link = (db: Awaited<ReturnType<typeof freshDb>>, canvasId: string, options: { guestChat?: boolean; guestEditSource?: boolean; guestHuddle?: boolean }) =>
      createShareLink(db, { canvasId, workspaceId: 'ws_a', createdBy: 'u_1', guestChat: false, ...options });

    test("a write that carries a guest's mark is refused: that container would not mark the next one, and the store could not tell them from a member's", async () => {
      const db = await freshDb();
      const canvasId = await registerCanvas(db, 'ws_a');
      const warned: string[] = [];
      const realWarn = console.warn;
      console.warn = (...args: unknown[]) => void warned.push(args.join(' '));
      const res = await call(db, write(canvasId, GUEST), false).finally(() => {
        console.warn = realWarn;
      });
      expect(res.status).toBe(409);
      // Whoever runs the release sees which workspace's container is behind, and nothing of
      // what was being saved.
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain('workspace ws_a');
      expect(warned[0]).not.toContain('export default');
      // The answer is true however long it lasts: it promises no time, and says who to tell.
      const reason = ((await res.json()) as { error: string }).error;
      expect(reason).toBe(GUEST_SAVE_DURING_UPDATE);
      expect(reason).toContain("if this lasts, tell the workspace's owner");
      expect(reason).not.toMatch(/minute/);
      expect(await componentStore(d1RecordStore(db)).read({ workspaceId: 'ws_a', canvasId, name: 'Card' })).toBeNull();
    });

    test.each([['guestChat'], ['guestEditSource'], ['guestHuddle']] as const)(
      'a write with no author is refused on a canvas with a live %s link: that container does not say when a guest is behind it',
      async (option) => {
        const db = await freshDb();
        const canvasId = await registerCanvas(db, 'ws_a');
        await link(db, canvasId, { [option]: true });
        expect((await call(db, write(canvasId, null), false)).status).toBe(409);
        expect(await componentStore(d1RecordStore(db)).read({ workspaceId: 'ws_a', canvasId, name: 'Card' })).toBeNull();
        // The same write from a container that marks guests is an ordinary unattributed one.
        expect((await call(db, write(canvasId, null), true)).status).toBe(200);
      },
    );

    test('a restore is a write and is refused the same way', async () => {
      const db = await freshDb();
      const canvasId = await registerCanvas(db, 'ws_a');
      expect((await call(db, write(canvasId, 'u_1'))).status).toBe(200);
      await link(db, canvasId, { guestChat: true });
      const restore = { op: 'component.restore', input: { workspaceId: 'ws_a', canvasId, tier: 'own', userId: null, name: 'Card', version: 1 } };
      expect((await call(db, restore, false)).status).toBe(409);
      expect(await componentStore(d1RecordStore(db)).history({ workspaceId: 'ws_a', canvasId, name: 'Card' })).toHaveLength(1);
    });

    test("a member's write goes through, and so does an unattributed one where no guest can author", async () => {
      const db = await freshDb();
      const canvasId = await registerCanvas(db, 'ws_a');
      const revoked = await link(db, canvasId, { guestChat: true });
      await revokeShareLink(db, revoked.id);
      await link(db, canvasId, {}); // a view-and-interact link: nothing a guest can author through
      await link(db, await registerCanvas(db, 'ws_a'), { guestChat: true }); // another canvas's link
      expect((await call(db, write(canvasId, 'u_1'), false)).status).toBe(200);
      expect((await call(db, write(canvasId, null), false)).status).toBe(200);
    });
  });
});
