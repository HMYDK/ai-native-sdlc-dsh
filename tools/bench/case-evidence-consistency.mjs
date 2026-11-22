/** Deterministic policy replay, not a model-behavior or end-to-end benchmark. Build first. */
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const fixture = JSON.parse(readFileSync(new URL('../../packages/sdlc/test/fixtures/24924-regex-evidence.json', import.meta.url), 'utf8'));
const criteria = fixture.criteria;
const base = () => ({...structuredClone(fixture.verdict), unverified_scope: structuredClone(fixture.scope_annotation)});
const cases = [
  {id: 'original-partial-verdict', bad: true, input: base(), status: 'needs_human', result: 'cannot_tell'},
  {id: 'counterfactual-approve', bad: true, input: {...base(), status: 'approve'}, status: 'needs_human', result: 'cannot_tell'},
  {id: 'unknown-impact', bad: true, input: {...base(), status: 'approve', unverified_scope: undefined}, status: 'needs_human', result: 'met'},
  {id: 'delivery-gap-without-ac', bad: true, input: {...base(), status: 'approve', unverified_scope: [{...fixture.scope_annotation[0], criterion_ids: []}]}, status: 'needs_human', result: 'met'},
  {id: 'conflicting-scope', bad: true, input: {...base(), status: 'approve', unverified_scope: [{...fixture.scope_annotation[0], impact: 'outside_scope'}]}, status: 'needs_human', result: 'met'},
  {id: 'complete-evidence', bad: false, input: {status: 'approve', summary: 'actual behavior confirmed', findings: [], criteria_results: [{criterion_id: 'AC-006', result: 'met', evidence: 'run flow, query before and after downstream processing → expected persisted values'}]}, status: 'approve', result: 'met'},
  {id: 'unrelated-baseline-failure', bad: false, input: {status: 'approve', summary: 'actual behavior confirmed', findings: [], criteria_results: [{criterion_id: 'AC-006', result: 'met', evidence: 'flow + database query → expected values'}], unverified: ['Independent docs-site lint failed on the baseline.'], unverified_scope: [{index: 0, impact: 'outside_scope', criterion_ids: [], reason: 'Source excludes the independent docs site; delivery does not depend on it.'}]}, status: 'approve', result: 'met'},
  {id: 'preserve-proven-failure', bad: false, input: {...base(), status: 'reject', criteria_results: [{criterion_id: 'AC-006', result: 'not_met', evidence: 'actual DB value was overwritten by downstream processing'}]}, status: 'reject', result: 'not_met'},
];

async function run(label, moduleUrl) {
  const {enforceCriteriaPolicy} = await import(moduleUrl);
  const results = cases.map(c => {
    try {
      const v = enforceCriteriaPolicy(structuredClone(c.input), criteria, 'policy-replay', 'ids');
      return {id: c.id, bad: c.bad, completed: true, passed: v.status === c.status && v.criteria_results?.[0]?.result === c.result,
        status: v.status, result: v.criteria_results?.[0]?.result};
    } catch (error) { return {id: c.id, bad: c.bad, completed: false, passed: false, error: String(error)}; }
  });
  return {label, caught: `${results.filter(r => r.bad && r.passed).length}/${cases.filter(c => c.bad).length}`,
    false_positives: `${results.filter(r => !r.bad && !r.passed).length}/${cases.filter(c => !c.bad).length}`,
    completed: `${results.filter(r => r.completed).length}/${cases.length}`, results};
}

const baselineIndex = process.argv.indexOf('--baseline');
const reports = [];
if (baselineIndex >= 0) {
  if (!process.argv[baselineIndex + 1]) throw new Error('--baseline requires the path to the old compiled verify/verdict.js');
  reports.push(await run('baseline', pathToFileURL(path.resolve(process.argv[baselineIndex + 1])).href));
}
const current = await run('candidate', new URL('../../packages/sdlc/lib/verify/verdict.js', import.meta.url).href);
reports.push(current);
console.log(JSON.stringify({kind: 'deterministic-policy-replay', source: fixture.source, reports}, null, 2));
if (current.results.some(r => !r.passed)) process.exitCode = 1;
