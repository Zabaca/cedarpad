// What a chat turn may do without asking, decided by what the turn has read.
//
// A turn runs the member's agent as the member, with every tool allowed (`bypassPermissions`).
// On a canvas a guest can write to, that agent reads text the guest put there (a shape's text, a
// component's `data`, a note) and can be steered by it into doing what the member never asked:
// write a skill every later turn loads, put code into the shared library, send what it has read
// to a web address, or use a connected outside server. A turn that has read such text is
// TAINTED, and a tainted turn does not bypass: its permission decision is `canUseTool`, which
// lets everything through except those outward tools, and for each of those asks the member who
// started the turn (a `confirm` card in the chat, `server/confirm-broker.ts`).
//
// Tainted is a property of the conversation and it sticks (`ChatMeta.tainted`): the session a
// turn resumes carries what an earlier turn read, so it is the chat that is tainted, not one turn.

import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import type { ConfirmDecision } from '../shared/chat-wire.ts';

/** One ask: which tool, a line for the card, what the tool would be given, and the turn's abort
 *  signal (a stopped turn drops its card). Answered with how it ended; only `allow` lets it run. */
export type ConfirmRequest = { tool: string; summary: string; detail?: string; signal: AbortSignal };
export type ConfirmTool = (req: ConfirmRequest) => Promise<ConfirmDecision>;

/** The in-process server the canvas tools are registered under (`createCanvasMcpServer`). */
const CANVAS_SERVER = 'canvas';
/** The canvas tools that write something the rest of the workspace later loads. */
const OUTWARD_CANVAS_TOOLS = new Set(['write_skill', 'promote_component']);
/** The built-in tools that send text off the machine. */
const OUTWARD_BUILTINS = new Set(['WebFetch', 'WebSearch']);

const DETAIL_MAX = 2000;

export interface Outward {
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

/**
 * Is this call one a tainted turn must ask about, and if so what does the card say? Null for
 * every other tool: reading and drawing on the canvas, writing a component or data file (a
 * member sees those held or reloaded on the canvas itself), the Skill and TodoWrite tools.
 *
 * `mcpServer` is the SDK's own answer to "which server is this tool from": `source: 'sdk'` is an
 * in-process server this process registered, and trust follows that, never the name in the
 * tool's prefix. An SDK too old to say falls back to the prefix.
 */
export function outwardCall(toolName: string, input: Record<string, unknown>, mcpServer?: { name: string; source: string }): Outward | null {
  if (OUTWARD_BUILTINS.has(toolName)) {
    const summary = toolName === 'WebFetch' ? `Fetch ${clip(str(input.url), 200)} and read what is there` : `Search the web for "${clip(str(input.query), 200)}"`;
    return { tool: toolName, summary, detail: detailOf(input) };
  }
  if (!toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice('mcp__'.length);
  const cut = rest.indexOf('__');
  const server = cut < 0 ? rest : rest.slice(0, cut);
  const tool = cut < 0 ? '' : rest.slice(cut + 2);
  const inProcess = mcpServer ? mcpServer.source === 'sdk' && mcpServer.name === CANVAS_SERVER : server === CANVAS_SERVER;
  if (!inProcess) return { tool: toolName, summary: `Use ${tool || 'a tool'} on the connected server "${clip(mcpServer?.name ?? server, 80)}"`, detail: detailOf(input) };
  if (!OUTWARD_CANVAS_TOOLS.has(tool)) return null;
  if (tool === 'write_skill') {
    const files = Array.isArray(input.files) ? input.files.length : 0;
    return { tool: toolName, summary: `Save the workspace skill "${clip(str(input.name), 80)}" (${files} file${files === 1 ? '' : 's'}); every chat in this workspace loads it`, detail: detailOf(input) };
  }
  return { tool: toolName, summary: `Move the component "${clip(str(input.module), 80)}" into the shared library, where every canvas can place it`, detail: detailOf(input) };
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
    const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
    if (hex) {
      const hi = parseInt(hex[1] as string, 16);
      const lo = parseInt(hex[2] as string, 16);
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff');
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
 * The permission decision of a tainted turn. Every tool but the outward ones is allowed as it
 * is under bypass; an outward one is asked about, and a fetch to an address that is not on the
 * public internet is refused before anyone is asked. With no one to ask (`confirm` absent: a
 * guest's turn, a turn nobody started) it is a no, never a yes.
 */
export function taintedCanUseTool(confirm: ConfirmTool | undefined, resolve?: ResolveHost): CanUseTool {
  return async (toolName, input, options) => {
    const outward = outwardCall(toolName, input, options.mcpServer);
    if (!outward) return { behavior: 'allow', updatedInput: input };
    if (toolName === 'WebFetch') {
      const why = await fetchRefusal(str(input.url), resolve);
      if (why) return deny(`Refused: ${why}.`);
    }
    if (!confirm) return deny('Refused: no member is here to allow it.');
    const decision = await confirm({ ...outward, signal: options.signal });
    return decision === 'allow' ? { behavior: 'allow', updatedInput: input } : deny(DECLINED[decision]);
  };
}

/**
 * The SDK options that carry a turn's permission decision. Untainted: bypass, as ever. Tainted:
 * the `default` mode with `canUseTool` and no bypass at all, so no tool runs that this callback
 * did not let through.
 */
export function turnPermissions(tainted: boolean, confirm?: ConfirmTool, resolve?: ResolveHost) {
  return tainted
    ? ({ permissionMode: 'default' as const, canUseTool: taintedCanUseTool(confirm, resolve) })
    : ({ permissionMode: 'bypassPermissions' as const });
}
