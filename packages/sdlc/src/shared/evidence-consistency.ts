/** Check explicit evidence scope, never infer business impact from words in a paragraph. */
export interface UnverifiedScope {
  /** Zero-based reference into the existing unverified list. */
  index: number;
  impact: 'required' | 'outside_scope';
  criterion_ids: string[];
  /** Source/AC basis for the impact, including why an outside item is unrelated. */
  reason: string;
}

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};

export function checkEvidenceConsistency(
  expectedIds: readonly string[], results: unknown, unverified: unknown, scope: unknown,
): {results: unknown; errors: string[]; blocking: boolean; adjusted: string[]} {
  const errors: string[] = [], affected = new Map<string, number[]>(), seen = new Set<number>();
  const items = Array.isArray(unverified) ? unverified : [];
  const scopes = Array.isArray(scope) ? scope : [];
  let blocking = false;
  if (unverified !== undefined && !Array.isArray(unverified)) errors.push('unverified 必须是数组');
  if (scope !== undefined && !Array.isArray(scope)) errors.push('unverified_scope 必须是数组');
  for (const [index, item] of items.entries()) {
    if (typeof item !== 'string' || !item.trim()) errors.push(`unverified[${index}] 缺少具体未验证事项`);
  }
  for (const value of scopes) {
    const row = object(value), index = row.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= items.length) {
      errors.push('unverified_scope 引用了不存在的未验证事项'); continue;
    }
    if (seen.has(index)) errors.push(`unverified[${index}] 的影响被重复报告`);
    const ids = row.criterion_ids;
    if (!['required', 'outside_scope'].includes(String(row.impact)) || typeof row.reason !== 'string' || !row.reason.trim()
      || !Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !expectedIds.includes(id))
      || new Set(ids).size !== ids.length || (row.impact === 'outside_scope' && ids.length !== 0)) {
      errors.push(`unverified[${index}] 的影响、验收编号或依据不合法`); continue;
    }
    seen.add(index);
    if (row.impact === 'required') {
      blocking = true;
      for (const id of ids as string[]) affected.set(id, [...(affected.get(id) ?? []), index]);
    }
  }
  for (const index of items.keys()) {
    if (!seen.has(index)) errors.push(`unverified[${index}] 未说明是否影响本次验收/交付，不能默认无关`);
  }
  const adjusted: string[] = [];
  const normalized = Array.isArray(results) ? results.map(value => {
    const row = object(value), id = row.criterion_id;
    if (typeof id !== 'string' || row.result !== 'met' || !affected.has(id)) return value;
    adjusted.push(id);
    // Preserve the original observation; the complete model verdict is also archived separately.
    return {...row, result: 'cannot_tell', evidence: typeof row.evidence === 'string' && row.evidence.trim()
      ? `${row.evidence}\n[证据一致性检查：unverified[${affected.get(id)!.join(', ')}] 影响本项，尚未确认。]`
      : row.evidence};
  }) : results;
  return {results: normalized, errors, blocking: blocking || errors.length > 0, adjusted};
}
