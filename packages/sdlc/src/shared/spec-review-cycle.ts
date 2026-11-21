/** Persistent dispatch budget. Editing a draft or restarting a session never replenishes it. */
export interface SpecReviewCycle {
  version: 1;
  used: number;
  limit: number;
  stalled: number;
  status: 'ready' | 'running' | 'needs_decision';
  active_review?: string;
  reason?: string;
  decisions: {at: string; call_id: string; added: number}[];
}

export function parseReviewCycle(raw: unknown): SpecReviewCycle {
  const c = raw as SpecReviewCycle;
  if (!c || c.version !== 1 || !Number.isSafeInteger(c.used) || c.used < 0
      || !Number.isSafeInteger(c.limit) || c.limit < c.used || c.limit > 1000
      || !Number.isSafeInteger(c.stalled) || c.stalled < 0
      || !['ready', 'running', 'needs_decision'].includes(c.status)
      || (c.status === 'running' && typeof c.active_review !== 'string')
      || (c.active_review !== undefined && !/^[0-9a-f-]{36}$/.test(c.active_review))
      || (c.reason !== undefined && typeof c.reason !== 'string')
      || !Array.isArray(c.decisions) || c.decisions.length > 1000
      || c.decisions.some(d => !d || typeof d.at !== 'string' || !Number.isFinite(Date.parse(d.at))
        || typeof d.call_id !== 'string' || !d.call_id || !Number.isSafeInteger(d.added) || d.added < 0)) {
    throw new Error('SPEC 审查预算记录损坏，请核对原记录');
  }
  return c;
}

export function newReviewCycle(limit: number): SpecReviewCycle {
  return {version: 1, used: 0, limit, stalled: 0, status: 'ready', decisions: []};
}

export function reserveReviewAttempt(cycle: SpecReviewCycle, id: string): SpecReviewCycle {
  if (cycle.status === 'running') throw new Error('SPEC 审查正在运行；不要并行重派。中断后的遗留记录需由用户确认恢复');
  if (cycle.status === 'needs_decision' || cycle.used >= cycle.limit) {
    throw new Error('SPEC 审查需要用户决策：' + (cycle.reason ?? '自动派发预算已用完'));
  }
  return {...cycle, used: cycle.used + 1, status: 'running', active_review: id};
}

export function finishReviewCycle(cycle: SpecReviewCycle, options: {
  complete: boolean; blocking: number; closed: number; previousBlocking: number; maxStalled: number;
}): SpecReviewCycle {
  const {active_review: _active, reason: _reason, ...rest} = cycle;
  const stalled = options.complete && options.previousBlocking > 0
    ? options.closed > 0 ? 0 : cycle.stalled + 1 : cycle.stalled;
  const done = options.complete && options.blocking === 0;
  const reason = !done && cycle.used >= cycle.limit ? '自动派发预算已用完'
    : !done && stalled >= options.maxStalled ? '连续复审未收口任何阻塞项' : undefined;
  return {...rest, stalled, status: reason ? 'needs_decision' : 'ready', ...(reason ? {reason} : {})};
}
