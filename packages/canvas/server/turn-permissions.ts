// What a chat turn may do without asking, decided by what the turn has read.
//
// A turn runs the member's agent as the member, with every tool allowed (`bypassPermissions`).
// On a canvas a guest can write to, that agent reads text the guest put there (a shape's text, a
// component's `data`, a note) and can be steered by it into doing what the member never asked:
// write a skill every later turn loads, put code into the shared library, send what it has read
// to a web address, or use a connected outside server. A turn that has read such text is
// TAINTED, and a tainted turn does not bypass: its permission decision is `canUseTool`, which
// lets through only the tools named below as safe and for every other one asks the member who
// started the turn (a `confirm` card in the chat, `server/confirm-broker.ts`).
//
// Tainted is a property of the conversation and it sticks (`ChatMeta.tainted`): the session a
// turn resumes carries what an earlier turn read, so it is the chat that is tainted, not one turn.
// Whether a turn is tainted is decided once, by `taintChat` in `server/bridge.ts`; this module
// only says what a tainted turn does.

import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import type { ConfirmDecision } from '../shared/chat-wire.ts';

/** One ask: which tool, a line for the card, what the tool would be given, and the turn's abort
 *  signal (a stopped turn drops its card). Answered with how it ended; only `allow` lets it run. */
export type ConfirmRequest = { tool: string; summary: string; detail?: string; signal: AbortSignal };
export type ConfirmTool = (req: ConfirmRequest) => Promise<ConfirmDecision>;

/**
 * What a turn is given to decide with. `tainted` decides bypass or ask; `confirm` is how the
 * member who started the turn is asked (absent with `tainted` set: nobody can be asked, and
 * everything that needs asking is refused); `resolve` names addresses without a network (tests).
 * `guestDenied` is present exactly for a guest's own turn: the canvas tools it names are refused,
 * and every other in-process canvas tool is allowed, because what a guest's agent writes is
 * bounded by the store (it writes no shared Component and nothing over a member's, canvas
 * ADR-0021) and runs in a sandbox rather than being asked about (nobody could be asked: no member
 * started that turn).
 * `sharedData` says whether a data file is one of the shared library's (`write_data` asks for those).
 */
export type TurnPermissionInput = {
  tainted: boolean;
  confirm?: ConfirmTool;
  resolve?: ResolveHost;
  guestDenied?: ReadonlySet<string>;
  sharedData?: (name: string) => boolean;
};

/** The in-process server the canvas tools are registered under (`createCanvasMcpServer`). */
const CANVAS_SERVER = 'canvas';

/**
 * The canvas tools a tainted turn runs without asking: reading, drawing and moving shapes, and
 * the component and data tools that change what is placed on the canvas or data a component
 * reads, none of which put code or anything else in front of another member. ANY OTHER tool
 * (one the SDK or this server gains later, and every tool of an outside server) is asked about
 * by default, so a new tool is safe until someone reads it and adds it here.
 * `server/turn-permissions.test.ts` fails for a canvas tool in neither this set nor ASKED_CANVAS_TOOLS.
 */
export const SAFE_CANVAS_TOOLS: ReadonlySet<string> = new Set([
  'read_canvas', 'read_connected', 'read_image', 'view_canvas', 'select_page',
  'create_shapes', 'update_shapes', 'align_shapes',
  'list_components', 'read_component', 'component_history',
  'adopt_shared_component', 'place_component', 'set_component_data', 'call_component',
  'send_message',
]);

/** The canvas tools a tainted turn asks about, with what the card says. Each writes something a
 *  member's page or later turns load (a skill, a component, the shared library), or removes
 *  what others made (shapes). Listed so the test can tell a classified tool from a forgotten one. */
export const ASKED_CANVAS_TOOLS: ReadonlySet<string> = new Set([
  'write_skill', 'promote_component', 'write_component', 'edit_component', 'restore_component', 'clear_canvas', 'delete_shapes',
]);

/** The canvas tools that are safe or asked about by what they are given: `write_data` lands in
 *  the canvas's own folder (safe) or, when the name is a file of the shared library, in the
 *  library every canvas imports from (asked). */
export const CONDITIONAL_CANVAS_TOOLS: ReadonlySet<string> = new Set(['write_data']);

/** The built-in tools a tainted turn runs without asking (`CHAT_TOOLS` is Skill, WebSearch,
 *  WebFetch, TodoWrite): the two that send nothing anywhere. */
const SAFE_BUILTINS = new Set(['Skill', 'TodoWrite']);

const DETAIL_MAX = 2000;

export interface Asked {
  tool: string;
  summary: string;
  detail?: string;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}… (${s.length} characters)` : s);

function detailOf(input: Record<string, unknown>): string | undefined {
  try {
    return clip(JSON.stringify(input, null, 2), DETAIL_MAX);
  } catch {
    return undefined; // a cyclic input is not worth failing the ask over
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The card's line for an asked canvas tool. */
function canvasSummary(tool: string, input: Record<string, unknown>): string {
  const mod = clip(str(input.module), 80);
  switch (tool) {
    case 'write_skill':
      return `Save the workspace skill "${clip(str(input.name), 80)}" (${count(Array.isArray(input.files) ? input.files.length : 0, 'file')}); every chat in this workspace loads it`;
    case 'promote_component':
      return `Move the component "${mod}" into the shared library, where every canvas can place it`;
    case 'write_component':
      return `Write the component "${mod}" (${count(str(input.source).length, 'character')} of code); it runs on the screen of everyone who opens this canvas`;
    case 'edit_component':
      return `Change the code of the component "${mod}"; it runs on the screen of everyone who opens this canvas`;
    case 'restore_component':
      return `Put the component "${mod}" back to version ${typeof input.version === 'number' ? input.version : '?'}; it runs on the screen of everyone who opens this canvas`;
    case 'write_data':
      return `Overwrite the shared data file "${clip(str(input.name), 80)}"; every canvas that imports it sees the change`;
    case 'delete_shapes':
      return `Delete ${count(Array.isArray(input.ids) ? input.ids.length : 0, 'shape')} from the canvas`;
    case 'clear_canvas':
      return 'Delete every shape on the canvas';
    default:
      return `Use "${tool}" on this canvas`;
  }
}

/**
 * Must a tainted turn ask before this call, and if so what does the card say? Null only for a tool
 * named safe: the in-process canvas tools in SAFE_CANVAS_TOOLS, and Skill and TodoWrite. Everything
 * else is asked about: WebFetch and WebSearch, every outside server's tool, the canvas tools that
 * write code or remove shapes, and any tool not yet classified.
 *
 * `mcpServer` is the SDK's own answer to "which server is this tool from": `source: 'sdk'` is an
 * in-process server this process registered, and trust follows that, never the name in the
 * tool's prefix. An SDK too old to say falls back to the prefix.
 */
export function askAbout(
  toolName: string,
  input: Record<string, unknown>,
  mcpServer?: { name: string; source: string },
  sharedData?: (name: string) => boolean,
): Asked | null {
  if (SAFE_BUILTINS.has(toolName)) return null;
  if (toolName === 'WebFetch') return { tool: toolName, summary: `Fetch ${clip(str(input.url), 200)} and read what is there`, detail: detailOf(input) };
  if (toolName === 'WebSearch') return { tool: toolName, summary: `Search the web for "${clip(str(input.query), 200)}"`, detail: detailOf(input) };
  if (!toolName.startsWith('mcp__')) return { tool: toolName, summary: `Use the tool "${clip(toolName, 80)}"`, detail: detailOf(input) };
  const tool = canvasToolOf(toolName, mcpServer);
  if (tool === null) {
    const rest = toolName.slice('mcp__'.length);
    const cut = rest.indexOf('__');
    const server = cut < 0 ? rest : rest.slice(0, cut);
    const name = cut < 0 ? '' : rest.slice(cut + 2);
    return { tool: toolName, summary: `Use ${name || 'a tool'} on the connected server "${clip(mcpServer?.name ?? server, 80)}"`, detail: detailOf(input) };
  }
  if (SAFE_CANVAS_TOOLS.has(tool)) return null;
  if (tool === 'write_data' && !isShared(sharedData, str(input.name))) return null;
  return { tool: toolName, summary: canvasSummary(tool, input), detail: detailOf(input) };
}

/** Is this data file one of the shared library's? Unknown (no way to look, or a name that is not a
 *  valid one) counts as yes: the question is asked rather than the write let through. */
function isShared(sharedData: ((name: string) => boolean) | undefined, name: string): boolean {
  try {
    return sharedData ? sharedData(name) : true;
  } catch {
    return true;
  }
}

/** The name of the in-process canvas tool a call is for (`write_component`), or null for any
 *  other tool: an outside server's, or a `mcp__canvas__` name the SDK says is not served by the
 *  in-process server. Trust follows where the SDK says a tool is served from. */
export function canvasToolOf(toolName: string, mcpServer?: { name: string; source: string }): string | null {
  if (!toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice('mcp__'.length);
  const cut = rest.indexOf('__');
  const server = cut < 0 ? rest : rest.slice(0, cut);
  const inProcess = mcpServer ? mcpServer.source === 'sdk' && mcpServer.name === CANVAS_SERVER : server === CANVAS_SERVER;
  return inProcess ? (cut < 0 ? '' : rest.slice(cut + 2)) : null;
}

// --- where a fetch may go ----------------------------------------------------------------------
//
// The bridge on this machine trusts every request it is sent (it sits behind the edge, which is
// the only gate), and so does anything else on a private network. A fetch the model is steered to
// make must never land there. On the SDK in use today WebFetch is not able to: it refuses a host
// with no dot and upgrades http to https, so the bridge's plain HTTP port is out of its reach
// (`server/tainted-turn.test.ts` pins that). That is a property of one release of a tool we do
// not own, so the address is checked here as well, before a member is even asked.

/** Is `ip` (a literal address) one that is not on the public internet? Unparseable ⇒ yes. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const [a = 0, b = 0, c = 0] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (kind === 6) {
    const lower = ip.toLowerCase();
    // An IPv4 address carried inside an IPv6 one (`::ffff:127.0.0.1`, NAT64's `64:ff9b::`).
    const embedded = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(lower)?.[1];
    if (embedded) return isPrivateAddress(embedded);
    // The same carried in hex (`::ffff:7f00:1`, `64:ff9b::7f00:1`) and the deprecated IPv4-compatible
    // form (`::7f00:1`).
    const hex = /^(?:::ffff:|64:ff9b::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
    if (hex) {
      const hi = parseInt(hex[1] as string, 16);
      const lo = parseInt(hex[2] as string, 16);
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    // `64:ff9b:1::/48` is local-use NAT64 and `fec0::/10` site-local; `fc00::/7` is unique-local,
    // `fe80::/10` link-local and `ff00::/8` multicast.
    return lower === '::' || lower === '::1' || lower.startsWith('64:ff9b:1:') || /^f[cd]/.test(lower) || /^fe[89a-f]/.test(lower) || lower.startsWith('ff');
  }
  return true;
}

/** Every address a name resolves to. Injected so a test names the addresses without a network. */
export type ResolveHost = (host: string) => Promise<string[]>;
const resolveHost: ResolveHost = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/** Why a fetch of `rawUrl` is refused, or null if it may go ahead (to be asked about). */
export async function fetchRefusal(rawUrl: string, resolve: ResolveHost = resolveHost): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return 'that is not a URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'only http and https addresses can be fetched';
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) return isPrivateAddress(host) ? 'that address is on this machine or a private network' : null;
  if (!host.includes('.') || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return 'that name is on this machine or a private network';
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return 'that name does not resolve';
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) return 'that name resolves to this machine or a private network';
  return null;
}

// --- the decision ------------------------------------------------------------------------------

const deny = (message: string): PermissionResult => ({ behavior: 'deny', message });

const DECLINED: Record<ConfirmDecision, string> = {
  allow: '',
  deny: 'The member who started this turn declined it. Do not try it again or another way: tell them what you meant to do, and why, and let them decide.',
  timeout: 'The member who started this turn did not answer in five minutes, which counts as a no. Do not try it again or another way: tell them what you meant to do, and why, and let them decide.',
};

/**
 * The permission decision of a tainted turn. A tool named safe is allowed as it is under bypass;
 * every other tool is asked about, and a fetch to an address that is not on the public internet is
 * refused before anyone is asked. With no one to ask (`confirm` absent: a turn nobody started) it
 * is a no, never a yes ("no member is here to confirm it": said plainly, not as a decline).
 *
 * The address check is best effort: the name is resolved here and fetched later by the tool, so a
 * name that answers differently the second time (DNS rebinding) or a redirect to a private address
 * gets past it. The member's yes is what stops a steered fetch; an egress policy on the container
 * that blocks private ranges is the real fix for the machine's own addresses (see the ADR on turns that read guest text).
 */
export function taintedCanUseTool({ confirm, resolve, guestDenied, sharedData }: Omit<TurnPermissionInput, 'tainted'>): CanUseTool {
  return async (toolName, input, options) => {
    // A guest's own turn: nobody can be asked, and what its agent writes is bounded by the store
    // and run in a sandbox, so the in-process canvas tools its list still offers run (and one
    // `guestDenied` removes does not).
    const canvasTool = guestDenied ? canvasToolOf(toolName, options.mcpServer) : null;
    if (canvasTool !== null) {
      return guestDenied?.has(canvasTool) ? deny('Not available in a guest conversation.') : { behavior: 'allow', updatedInput: input };
    }
    const asked = askAbout(toolName, input, options.mcpServer, sharedData);
    if (!asked) return { behavior: 'allow', updatedInput: input };
    if (toolName === 'WebFetch') {
      const why = await fetchRefusal(str(input.url), resolve);
      if (why) return deny(`Refused: ${why}.`);
    }
    if (!confirm) return deny('Refused: no member is here to confirm it.');
    const decision = await confirm({ ...asked, signal: options.signal });
    return decision === 'allow' ? { behavior: 'allow', updatedInput: input } : deny(DECLINED[decision]);
  };
}

/**
 * The SDK options that carry a turn's permission decision. Untainted: bypass, as ever. Tainted:
 * the `default` mode with `canUseTool` and no bypass at all, so no tool runs that this callback
 * did not let through.
 */
export function turnPermissions({ tainted, ...rest }: TurnPermissionInput) {
  return tainted
    ? ({ permissionMode: 'default' as const, canUseTool: taintedCanUseTool(rest) })
    : ({ permissionMode: 'bypassPermissions' as const });
}
