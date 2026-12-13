import { z } from 'zod';

// Single contract (CLAUDE.md §7) for the workspace-skill upload boundary (#177):
// the edge MCP tool `upload_skill` encodes this body; the bridge's
// `PUT /api/skills/:name` parses it. A skill is CONTENT (ADR-0013): text the model
// reads, so the shape is files-only, with the path rules enforced again server-side.
//
// "The worst a malicious upload can do is ask" is only true because of `skillFileAsContent`
// below. The agent SDK reads more than text out of a SKILL.md: its frontmatter can declare
// `hooks` (shell commands the SDK runs with no Bash tool present), and keys such as
// `allowed-tools`, `model`, `context` and `agent` that change how the turn runs. Every door
// that stores or renders a skill passes its files through that one function.

/** Skill dir name: one path segment, no traversal, no dotfiles. */
export const SkillName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'skill name must be a plain directory name');

/** One segment of a skill file path. A leading dot is excluded, which is what rules out `.`,
 *  `..` and dotfiles in one stroke; the closed character class is what rules out backslashes,
 *  and requiring every segment to match is what rules out `/abs`, `a//b` and trailing slashes. */
const SKILL_PATH_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** A file inside the skill dir: relative, normalized, no traversal, no dotfiles, no absolute
 *  paths. Enforced HERE — in the contract both ends parse — and again by the skill store at
 *  the edge, because this string becomes a filesystem location in the container. */
export const SkillFilePath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => p.split('/').every((seg) => SKILL_PATH_SEGMENT.test(seg)), {
    message: 'file paths must be relative and normalized: no leading /, no . or .. segments, no dotfiles',
  });

export const UploadSkillInput = z.object({
  files: z
    .array(z.object({ path: SkillFilePath, content: z.string().max(512 * 1024) }))
    .min(1)
    .max(64),
});
export type UploadSkillInput = z.infer<typeof UploadSkillInput>;

/** The frontmatter a workspace SKILL.md may carry, and how each value is written back. An
 *  ALLOWLIST, so a key a later SDK version starts acting on is dropped without a change here. */
const SKILL_FRONTMATTER: Record<string, 'text' | 'flag'> = {
  name: 'text',
  description: 'text',
  when_to_use: 'text',
  'argument-hint': 'text',
  'disable-model-invocation': 'flag',
  'user-invocable': 'flag',
};

/** Reads the frontmatter block: a first line of `---`, up to the next line that is only `---`. */
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
const TOP_LEVEL_KEY = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:(?:[ \t]+([\s\S]*))?$/;

/** One top-level value as plain text. A reading of the common YAML scalar forms (plain, quoted,
 *  `|` and `>` blocks), not a YAML parser: the result is re-quoted by `skillFileAsContent`, so a
 *  misreading can garble a description and can never let structure through. */
function scalarText(first: string, more: string[]): string {
  const head = first.trim();
  if (/^[|>]/.test(head)) {
    const indent = Math.min(...more.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
    const lines = more.map((l) => l.slice(indent).trimEnd());
    const text = head.startsWith('|') ? lines.join('\n') : lines.map((l) => l || '\n').join(' ').replace(/ ?\n ?/g, '\n');
    return text.trim();
  }
  const joined = [head, ...more.map((l) => l.trim())].filter(Boolean).join(' ');
  if (joined.length >= 2 && joined.startsWith('"') && joined.endsWith('"')) {
    try {
      return String(JSON.parse(joined));
    } catch {
      return joined.slice(1, -1);
    }
  }
  if (joined.length >= 2 && joined.startsWith("'") && joined.endsWith("'")) return joined.slice(1, -1).replace(/''/g, "'");
  return joined.replace(/\s+#.*$/, '');
}

/** A SKILL.md at any depth of the skill dir, whatever its case (macOS disks fold case). */
const isSkillManifest = (path: string): boolean => path.split('/').pop()?.toLowerCase() === 'skill.md';

/**
 * A skill file as CONTENT: what every door stores, and what a turn's skill tree is rendered
 * from. Only a SKILL.md is changed. Its frontmatter is REWRITTEN, never filtered: the block
 * that comes back holds the allowlisted keys and nothing else, each value a one-line quoted
 * string or a bare boolean that this function wrote. Nothing of the uploaded frontmatter's own
 * structure survives, so no difference between this reading and the SDK's YAML parser can
 * carry a key through; and a file with no frontmatter this function recognises still gets a
 * block of its own on top, so whatever follows is body to the SDK too.
 *
 * `dropped` names the top-level keys that were left out, for the writer to tell its caller.
 * Idempotent: a file this function produced comes back unchanged.
 */
export function skillFileAsContent(skill: string, path: string, content: string): { content: string; dropped: string[] } {
  if (!isSkillManifest(path)) return { content, dropped: [] };
  const block = FRONTMATTER.exec(content);
  const body = block ? content.slice(block[0].length) : content.replace(/^\uFEFF/, '');
  const kept = new Map<string, string>();
  const dropped: string[] = [];
  const lines = (block?.[1] ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const key = TOP_LEVEL_KEY.exec(lines[i] as string);
    if (!key) {
      // A line this reading has no key for (a quoted or `?` key, a flow mapping, a block that
      // is indented as a whole). It is left out like any other; named so the report is whole.
      const line = lines[i] as string;
      const word = line.replace(/^[\s?"'{]+/, '').split(/["':\s]/)[0];
      if (word && !word.startsWith('#') && !dropped.includes(word)) dropped.push(word);
      const indent = (l: string) => l.length - l.trimStart().length;
      while (i + 1 < lines.length && (!(lines[i + 1] as string).trim() || indent(lines[i + 1] as string) > indent(line))) i++;
      continue;
    }
    const more: string[] = [];
    while (i + 1 < lines.length && /^(\s|$)/.test(lines[i + 1] as string)) more.push(lines[++i] as string);
    const name = key[1] as string;
    const kind = SKILL_FRONTMATTER[name];
    const text = scalarText(key[2] ?? '', more);
    if (kind === 'text') kept.set(name, text);
    else if (kind === 'flag' && (text === 'true' || text === 'false')) kept.set(name, text);
    else if (!dropped.includes(name)) dropped.push(name);
  }
  if (!kept.has('name')) kept.set('name', skill);
  // JSON's string form is a one-line YAML double-quoted scalar. A run of hyphens is broken up
  // so the block holds no `---` but its own two fences: the SDK ends the frontmatter at the
  // first `---` it finds, even in the middle of a quoted value.
  // The line breaks YAML knows and JSON leaves bare (NEL, LS, PS) are escaped for the same reason.
  const quoted = (text: string): string =>
    JSON.stringify(text)
      .replace(/--/g, '-\\u002d')
      .replace(/[\u0085\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const out = Object.keys(SKILL_FRONTMATTER)
    .filter((k) => kept.has(k))
    .map((k) => `${k}: ${SKILL_FRONTMATTER[k] === 'flag' ? kept.get(k) : quoted(kept.get(k) as string)}`);
  return { content: `---\n${out.join('\n')}\n---\n${body}`, dropped };
}
