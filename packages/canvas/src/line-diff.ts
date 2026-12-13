// A line diff small enough to read in one sitting: what the approval card shows a member for
// "what changed since the version that last ran for you" (src/held-component.tsx). Pure, and
// it only ever produces text for the page to show as text.

export interface DiffLine {
  /** ' ' kept, '+' only in the new text, '-' only in the old one. */
  op: ' ' | '+' | '-';
  text: string;
}

/** Above this many cell comparisons the two texts are not compared: the card shows the whole
 *  new text and says so, instead of holding a member's page up. */
export const DIFF_BUDGET = 4_000_000;

/**
 * The lines of `after` against `before`, in order, or null when comparing them would cost
 * more than `budget`. The shared start and end are set aside first (most edits touch a few
 * lines), and the middle is a longest-common-subsequence table.
 */
export function lineDiff(before: string, after: string, budget: number = DIFF_BUDGET): DiffLine[] | null {
  const a = before.split('\n');
  const b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const n = midA.length;
  const m = midB.length;
  if (n * m > budget) return null;

  // lcs[i * w + j]: the longest common subsequence of midA[i..] and midB[j..].
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = midA[i] === midB[j] ? (lcs[(i + 1) * w + j + 1] as number) + 1 : Math.max(lcs[(i + 1) * w + j] as number, lcs[i * w + j + 1] as number);
    }
  }
  const out: DiffLine[] = a.slice(0, head).map((text) => ({ op: ' ', text }));
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      out.push({ op: ' ', text: midA[i] as string });
      i++;
      j++;
    } else if ((lcs[(i + 1) * w + j] as number) >= (lcs[i * w + j + 1] as number)) {
      out.push({ op: '-', text: midA[i++] as string });
    } else {
      out.push({ op: '+', text: midB[j++] as string });
    }
  }
  while (i < n) out.push({ op: '-', text: midA[i++] as string });
  while (j < m) out.push({ op: '+', text: midB[j++] as string });
  for (const text of a.slice(a.length - tail)) out.push({ op: ' ', text });
  return out;
}
