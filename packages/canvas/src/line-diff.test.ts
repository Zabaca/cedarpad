import { describe, expect, test } from 'bun:test';

import { type DiffLine, lineDiff } from './line-diff';

const show = (d: DiffLine[] | null) => d?.map((l) => `${l.op}${l.text}`);
/** The two texts a diff stands for, read back out of it. */
const sides = (d: DiffLine[]) => ({
  before: d.filter((l) => l.op !== '+').map((l) => l.text).join('\n'),
  after: d.filter((l) => l.op !== '-').map((l) => l.text).join('\n'),
});

describe('lineDiff', () => {
  test('the same text is all kept lines', () => {
    expect(show(lineDiff('a\nb', 'a\nb'))).toEqual([' a', ' b']);
  });

  test('a changed line in the middle is one removal and one addition, with the rest kept', () => {
    expect(show(lineDiff('a\nb\nc', 'a\nB\nc'))).toEqual([' a', '-b', '+B', ' c']);
  });

  test('added and removed lines at the ends', () => {
    expect(show(lineDiff('b\nc', 'a\nb\nc\nd'))).toEqual(['+a', ' b', ' c', '+d']);
    expect(show(lineDiff('a\nb\nc\nd', 'b\nc'))).toEqual(['-a', ' b', ' c', '-d']);
  });

  test('every diff reads back as exactly the two texts it was made from', () => {
    const cases: Array<[string, string]> = [
      ['', ''],
      ['', 'x\ny'],
      ['x\ny', ''],
      ['a\nb\nc\nd\ne', 'a\nc\nx\ne\nf'],
      ['one\ntwo\nthree\ntwo\none', 'two\none\ntwo\nthree'],
      ['same\nsame\nsame', 'same\nsame'],
    ];
    for (const [before, after] of cases) expect(sides(lineDiff(before, after) as DiffLine[])).toEqual({ before, after });
  });

  test('past the budget it does not compare, and says so with null', () => {
    const before = Array.from({ length: 50 }, (_, i) => `old ${i}`).join('\n');
    const after = Array.from({ length: 50 }, (_, i) => `new ${i}`).join('\n');
    expect(lineDiff(before, after, 100)).toBeNull();
    expect(lineDiff(before, after)).toHaveLength(100);
    // A shared start and end cost nothing, so a small edit in a long text is always compared.
    const long = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
    const edited = [...long];
    edited[2500] = 'changed';
    expect(lineDiff(long.join('\n'), edited.join('\n'), 100)?.filter((l) => l.op !== ' ')).toEqual([
      { op: '-', text: 'line 2500' },
      { op: '+', text: 'changed' },
    ]);
  });
});
