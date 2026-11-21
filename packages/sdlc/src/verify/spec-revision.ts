/** Lossless old/new line changes. Current Spec is always supplied in full. */
export function specRevision(before: string, after: string) {
  const a = before.split('\n'), b = after.split('\n');
  // Bound work for unusual drafts. Fall back to the full old text, never truncate.
  if ((a.length + 1) * (b.length + 1) > 1_000_000) return {format: 'full' as const, before};
  const width = b.length + 1, table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    table[i * width + j] = a[i] === b[j] ? 1 + table[(i + 1) * width + j + 1]
      : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  }
  const hunks: {before_line: number; after_line: number; removed: string[]; added: string[]}[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {i++; j++; continue;}
    const hunk = {before_line: i + 1, after_line: j + 1, removed: [] as string[], added: [] as string[]};
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) break;
      if (i < a.length && (j === b.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
        hunk.removed.push(a[i++]);
      } else hunk.added.push(b[j++]);
    }
    hunks.push(hunk);
  }
  return {format: 'line_changes' as const, hunks};
}
