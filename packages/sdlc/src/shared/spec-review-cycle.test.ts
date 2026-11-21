import assert from 'node:assert/strict';
import {test} from 'node:test';
import {load as parseYaml, JSON_SCHEMA} from 'js-yaml';
import {finishReviewCycle, newReviewCycle, reserveReviewAttempt} from './spec-review-cycle.js';
import {parseTaskState, serializeTaskState} from '../task/state.js';

const id = '00000000-0000-0000-0000-000000000001';
const finish = (cycle: ReturnType<typeof newReviewCycle>, closed = 0, blocking = 1) =>
  finishReviewCycle(cycle, {complete: true, previousBlocking: 1, closed, blocking, maxStalled: 2});

test('two stalled follow-ups stop before a larger dispatch budget is consumed', () => {
  let cycle = newReviewCycle(10);
  cycle = finish(reserveReviewAttempt(cycle, id));
  cycle = finish(reserveReviewAttempt(cycle, id));
  assert.equal(cycle.used, 2);
  assert.equal(cycle.status, 'needs_decision');
  assert.match(cycle.reason!, /连续复审/);
  assert.throws(() => reserveReviewAttempt(cycle, id));
});

test('closing a blocker resets stalling, and a successful last dispatch may still progress', () => {
  let cycle = finish(reserveReviewAttempt(newReviewCycle(3), id));
  cycle = finish(reserveReviewAttempt(cycle, id), 1);
  assert.equal(cycle.stalled, 0);
  cycle = finish(reserveReviewAttempt(cycle, id), 1, 0);
  assert.equal(cycle.status, 'ready');
  assert.equal(cycle.used, 3);
  assert.throws(() => reserveReviewAttempt(cycle, id), /预算/);
});

test('state round trips preserve the charge and orphaned running marker; corrupt budgets are refused', () => {
  const state = parseTaskState('ROUND-1', {task: 'ROUND-1', title: 'Round trip', status: 'SPEC',
    created: '2026-11-22T00:00:00Z', updated: '2026-11-22T00:00:00Z', artifacts: {}, history: [],
    spec_review_cycle: reserveReviewAttempt(newReviewCycle(3), id)});
  assert.deepEqual(parseTaskState('ROUND-1', parseYaml(serializeTaskState(state), {schema: JSON_SCHEMA})).spec_review_cycle, state.spec_review_cycle);
  assert.throws(() => reserveReviewAttempt(state.spec_review_cycle!, id), /正在运行/);
  for (const patch of [{used: -1}, {used: 4}, {status: 'ignored'}, {active_review: null}, {decisions: [{}]}]) {
    assert.throws(() => parseTaskState('ROUND-1', {...state, spec_review_cycle: {...state.spec_review_cycle, ...patch}}), /预算/);
  }
});
