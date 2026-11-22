import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {acceptanceCoverage, additionalCriteria, registerAcceptance, summarizeAcceptance} from '../shared/acceptance.js';
import {enforceCriteriaPolicy, enforceIssuePolicy, type Verdict} from './verdict.js';

const fixture = JSON.parse(readFileSync(new URL('../../test/fixtures/24924-regex-evidence.json', import.meta.url), 'utf8'));
const criteria = fixture.criteria;
const sample = (): Verdict => ({...structuredClone(fixture.verdict), unverified_scope: structuredClone(fixture.scope_annotation)});
const enforce = (v: Verdict) => enforceCriteriaPolicy(v, criteria, 'test-verifier', 'ids');

test('24924-REGEX: linked missing DB evidence corrects optimistic AC-006 even when the overall verdict already needs_human', () => {
  const raw = sample(), before = structuredClone(raw), checked = enforce(raw);
  assert.equal(checked.status, 'needs_human');
  assert.equal(checked.criteria_results![0].result, 'cannot_tell');
  assert.match(checked.criteria_results![0].evidence, /未执行真实 DB 写入/);
  assert.match(checked.criteria_results![0].evidence, /unverified\[0\]/);
  assert.deepEqual(raw, before, 'do not rewrite the archived model verdict');
  assert.deepEqual(enforce(checked), checked, 'rechecking approval must not duplicate the correction');
});

test('counterfactual approve cannot hide a required evidence gap; affected issue cannot close', () => {
  const checked = enforce({...sample(), status: 'approve'});
  assert.equal(checked.status, 'needs_human');
  assert.equal(checked.raw_status, 'approve');
  assert.equal(enforce(checked).raw_status, 'approve');
  const issue = enforceIssuePolicy({...checked, issue_results: [{issue_id: 'I1', result: 'resolved', evidence: 'mock passed'}]},
    [{id: 'I1', criterion_id: 'AC-006'}]);
  assert.match(issue.issue_errors!.join(), /对应验收标准未通过/);
});

test('unclassified legacy limitations stay readable but cannot silently authorize approval', () => {
  const raw = {...sample(), status: 'approve' as const}; delete raw.unverified_scope;
  const checked = enforce(raw);
  assert.equal(checked.status, 'needs_human');
  assert.match(checked.criteria_errors!.join(), /未说明/);
  assert.equal(checked.criteria_results![0].result, 'met', 'no guessed AC mapping from prose');
});

test('required delivery gap with no matching AC blocks overall approval without inventing AC results', () => {
  const raw = sample(); raw.status = 'approve'; raw.unverified_scope![0].criterion_ids = [];
  const checked = enforce(raw);
  assert.equal(checked.status, 'needs_human');
  assert.equal(checked.criteria_results![0].result, 'met');
});

test('unrelated old lint failure with explicit scope basis does not block valid evidence', () => {
  const raw: Verdict = {status: 'approve', summary: 'observed DB result matches', findings: [],
    criteria_results: [{criterion_id: 'AC-006', result: 'met', evidence: 'run flow + SELECT → stored values unchanged after downstream step'}],
    unverified: ['Untouched documentation lint has a baseline failure.'],
    unverified_scope: [{index: 0, impact: 'outside_scope', criterion_ids: [], reason: 'Boundary excludes the independent docs site; it is not a dependency of the rule execution path.'}]};
  assert.equal(enforce(raw).status, 'approve');
  assert.equal(acceptanceCoverage(criteria, raw.criteria_results, raw).met, 1);
});

test('local function requirements can pass with unit evidence and no runtime-path gap', () => {
  const entries = [{id: 'AC-001', text: 'normalize trims surrounding whitespace'}];
  const raw: Verdict = {status: 'approve', summary: 'local behavior checked', findings: [],
    criteria_results: [{criterion_id: 'AC-001', result: 'met', evidence: 'node --test normalize.test.mjs → 3 pass; whitespace cases checked'}]};
  assert.equal(enforceCriteriaPolicy(raw, entries, undefined, 'ids').status, 'approve');
});

test('scope errors cannot be used to exempt a gap', () => {
  const valid = sample().unverified_scope![0];
  const invalid: unknown[] = [[], [valid, valid], [{...valid, index: 9}], [{...valid, index: 0.5}],
    [{...valid, criterion_ids: ['AC-UNKNOWN']}], [{...valid, criterion_ids: ['AC-006', 'AC-006']}],
    [{...valid, reason: ''}], [{...valid, impact: 'outside_scope'}], [{...valid, impact: 'unknown'}], null];
  for (const scope of invalid) {
    const raw = {...sample(), status: 'approve', unverified_scope: scope} as Verdict;
    assert.equal(enforce(raw).status, 'needs_human', JSON.stringify(scope));
    assert.ok(enforce(raw).criteria_errors?.length);
  }
});

test('reject and proven not_met are preserved despite other unresolved evidence', () => {
  const raw = sample(); raw.status = 'reject'; raw.criteria_results![0].result = 'not_met';
  const checked = enforce(raw);
  assert.equal(checked.status, 'reject');
  assert.equal(checked.criteria_results![0].result, 'not_met');
});

test('scope follows IDs across result reordering and additional criteria', () => {
  const entries = [...criteria, {id: 'EXTRA-check', text: 'extra behavior'}, {id: 'AC-007', text: 'other behavior'}];
  const raw = sample(); raw.status = 'approve';
  raw.criteria_results = [...entries].reverse().map(c => ({criterion_id: c.id, result: 'met', evidence: 'observed'}));
  raw.unverified_scope![0].criterion_ids.push('EXTRA-check');
  const checked = enforceCriteriaPolicy(raw, entries, undefined, 'ids');
  assert.deepEqual(checked.criteria_results!.map(r => [r.criterion_id, r.result]),
    [['AC-007', 'met'], ['EXTRA-check', 'cannot_tell'], ['AC-006', 'cannot_tell']]);
});

test('dashboard coverage uses the same evidence consistency rules on raw and effective verdicts', () => {
  const spec = '## Acceptance Criteria\n- AC-006: write and preserve the fields\n';
  const registration = registerAcceptance('spec.md', spec, 'r1', '2026-11-23T00:00:00Z', 'test');
  const raw = {...sample(), status: 'approve' as const};
  for (const verdict of [raw, enforce(raw)]) {
    const doc = {schema_version: 3, acceptance: registration, criteria: ['AC-006: write and preserve the fields'], verdict};
    const summary = summarizeAcceptance(registration, 'spec.md', spec, doc);
    assert.equal(summary.status, 'incomplete');
    assert.equal(summary.met, 0);
    assert.equal(summary.answered, 1);
  }
});

test('a gap covering both mandatory and extra criteria cannot inflate the dashboard met count', () => {
  const spec = '## Acceptance Criteria\n- AC-006: write and preserve the fields\n';
  const registration = registerAcceptance('spec.md', spec, 'r1', '2026-11-23T00:00:00Z', 'test');
  const extra = additionalCriteria(['extra behavior'])[0], raw = {...sample(), status: 'approve' as const};
  raw.criteria_results!.push({criterion_id: extra.id, result: 'met', evidence: 'observed'});
  raw.unverified_scope![0].criterion_ids.push(extra.id);
  const doc = {schema_version: 3, acceptance: registration, additional_criteria: ['extra behavior'],
    criteria: ['AC-006: write and preserve the fields', `${extra.id}: ${extra.text}`], verdict: raw};
  const summary = summarizeAcceptance(registration, 'spec.md', spec, doc);
  assert.equal(summary.status, 'incomplete');
  assert.equal(summary.expected, 1);
  assert.equal(summary.met, 0);
});
