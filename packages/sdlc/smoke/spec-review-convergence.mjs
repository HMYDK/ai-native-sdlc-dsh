/** Real tools + filesystem with controlled responses. SDLC_TEST_LIB can point at the advisory baseline. */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {installNativeExecutor, executeTool} from './helpers/executor.mjs';

const app = process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app';
const require = createRequire(path.join(app, 'Contents/Resources/app.asar/dsh/node_modules/noop.js'));
const {Context} = require('@deepseek-ai/cordis');
const {ToolRuntime, assertSupportedJsonSchema} = require('@deepseek-ai/dsh-tools');
const {LocalFileSystem} = require('@deepseek-ai/dsh-fs-local');
const {load, JSON_SCHEMA} = require('js-yaml');
const lib = path.resolve(process.env.SDLC_TEST_LIB ?? path.join(import.meta.dirname, '../lib'));
const [task, artifact, verify, {registerAcceptance}] = await Promise.all([
  'task/index.js', 'artifact/index.js', 'verify/index.js', 'shared/acceptance.js',
].map(file => import(pathToFileURL(path.join(lib, file)))));
const ctx = new Context();
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sdlc-spec-convergence-'));
const tasksDir = process.env.SDLC_SPEC_TASKS_DIR ?? '.ai/tasks';
const agent = {id: 'author', session: {id: 'author', header: {cwd: root}}};
const primary = 'SPEC-1';
const dir = id => path.join(root, tasksDir, id);
const read = (id, file) => fs.readFile(path.join(dir(id), file), 'utf8');
const write = (id, file, body) => fs.writeFile(path.join(dir(id), file), body);
const state = id => read(id, 'state.yaml').then(body => load(body, {schema: JSON_SCHEMA}));
const setState = (id, state) => write(id, 'state.yaml', JSON.stringify(state));
const hash = body => createHash('sha256').update(body).digest('hex');
let seq = 0, checks = 0, starts = 0, releases = 0, disposes = 0, leases = 0, during, providerError = false;
let stopReason = 'completed';
const empty = () => ({summary: 'Controlled review response.', findings: [], follow_up: [], limitations: []});
const finding = {kind: 'omission', source_id: 'S1', source_quotes: ['Export every order.'], blocking: true, blocking_reason: 'Missing orders violates the required export.', basis: 'requirement', basis_evidence: 'Original source requires every order.', spec_reference: 'AC-001',
  problem: 'Headers allow missing rows.', counterexample: 'Only export the first page.', suggestion: 'Compare all source IDs.'};
const adviceFinding = {...finding, kind: 'weak_oracle', blocking: false, blocking_reason: '',
  problem: 'The examples could enumerate additional row-count combinations.',
  counterexample: 'Examples cover one and two orders but omit three; the complete ID oracle still detects any missing order.',
  suggestion: 'Add additional table-driven examples during implementation.'};
const completeSpec = '# Spec\n\n## Acceptance Criteria\n- AC-001: Export all source orders as CSV; compare the full exported ID set and amounts to the source, including multiple pages. Excel support is excluded.\n';
let structured = empty(), queued = [], prompts = [], selectedAnswer = [], questions = 0;
const check = (value, label) => { assert.ok(value, label); checks++; console.log('  ✓ ' + label); };
const call = (name, args, signal = new AbortController().signal) => executeTool(ctx, {
  callId: `spec-gate-${++seq}`, name, arguments: args, agent, signal,
});
const success = async (name, args) => {
  const result = await call(name, args);
  assert.ok(!result.isError, JSON.stringify(result));
  return result.value;
};
const review = (id = primary, extra = {}) => success('sdlc_spec_review', {task_id: id, ...extra});
const advance = (id, to, extra = {}) => call('sdlc_task_advance', {task_id: id, to, reason: 'Controlled stage transition', ...extra});
const rejectAdvance = async (id, to, reason, extra) => {
  const before = await read(id, 'state.yaml');
  const result = await advance(id, to, extra);
  check(result.isError && reason.test(result.error.message), `${id} → ${to} rejected: ${result.error?.message ?? 'unexpected success'}`);
  check(await read(id, 'state.yaml') === before, 'failure leaves state, history and acceptance bytes unchanged');
};
const passAdvance = async (id, to, extra) => {
  const result = await advance(id, to, extra);
  check(!result.isError && result.value.to === to, `${id} → ${to}: ${result.error?.message ?? 'allowed'}`);
};
const source = 'Export every order. Excel support is excluded.\n';
const spec = '# Spec\n\n## Acceptance Criteria\n- AC-001: CSV header is id,amount.\n';
const historyRecord = args => fs.readFile(path.join(root, args.review_file), 'utf8').then(JSON.parse);
async function create(id, {registered = true, stage = 'SPEC', manifest = false} = {}) {
  await success('sdlc_task_create', {task_id: id, title: 'Controlled draft review'});
  const artifacts = {intent: 'intent.md', spec: 'spec.md', plan: 'plan.md', review: 'review.json'};
  if (registered) artifacts.source = 'source.md';
  for (const [file, body] of Object.entries({'intent.md': '# Intent\n', 'spec.md': spec, 'plan.md': '# Plan\n', 'review.json': '{}\n', 'source.md': source})) {
    await write(id, file, body);
  }
  if (manifest) {
    await write(id, 'clarification.md', 'Archived orders are included.\n');
    const base = `${tasksDir}/${id}`;
    await write(id, 'sources.json', JSON.stringify([
      {path: `${base}/source.md`, origin: 'fixture original', kind: 'original'},
      {path: `${base}/clarification.md`, origin: 'fixture confirmed clarification', kind: 'clarification'},
    ]));
    artifacts.spec_sources = 'sources.json';
  }
  if (stage === 'SPEC') await passAdvance(id, 'SPEC', {artifacts});
  return artifacts;
}
const followUp = (id, result) => ({...empty(), follow_up: [{finding_id: id, result, evidence: 'Controlled reread of current material.'}]});
const response = id => [{finding_id: id, response: 'Inspect current Spec and Source.'}];
const finalVerify = id => call('sdlc_verify', {task_id: id, intent_of_change: 'Controlled delivery verification'});

try {
  execFileSync('git', ['init', '-q', root]);
  await fs.writeFile(path.join(root, 'fixture.txt'), 'delivery fixture\n');
  new LocalFileSystem(ctx, LocalFileSystem.Config['~standard'].validate({}).value);
  ctx.provide('sandboxPolicy', {resolve: () => ({mode: 'workspace-write', workspaceRoot: root, writableRoots: [root]})});
  ctx.provide('systemPrompt', {section: () => () => {}, tools: () => () => {}, variable: () => () => {}, context: () => () => {}, getSectionOrder: () => 0, getContextOrder: () => 0});
  new ToolRuntime(ctx, 'tools');
  installNativeExecutor(ctx, require);
  ctx.provide('agentPresets', {register: async () => { leases++; return () => { leases--; releases++; }; },
    resolve: async id => leases ? {id, name: 'fixture'} : undefined});
  ctx.provide('subagents', {startActivation: async request => {
    starts++; prompts.push(request.prompt[0].text);
    assert.equal(request.parent, agent);
    assert.equal(request.request, undefined);
    assert.equal(request.agentPreset, 'sdlc-verifier');
    assert.equal(request.delivery, 'caller');
    const isSpec = request.label === 'sdlc-spec-review';
    assert.ok(request.outputSchema.properties[isSpec ? 'follow_up' : 'status']);
    assertSupportedJsonSchema(request.outputSchema); // Actual host contract, not a permissive stub.
    if (providerError) throw new Error('controlled provider failure');
    const result = (async () => {
      if (during) await during();
      let answer = isSpec ? (queued.length ? queued.shift() : structured) : {status: 'approve', summary: 'Controlled delivery verdict', findings: [],
        criteria_results: [...request.prompt[0].text.matchAll(/^(AC-\d+): /gm)].map(([,criterion_id]) => ({criterion_id, result: 'met', evidence: 'fixture evidence'}))};
      if (isSpec && answer && !request.outputSchema.properties.findings.items.properties.source_quotes) {
        answer = {...answer, findings: answer.findings.map(({source_quotes, blocking, blocking_reason, basis, basis_evidence, ...f}) =>
          ({...f, source_quote: source_quotes.join(' … ')}))};
      }
      return {output: [{type: 'text', text: 'Untrusted free text'}], stopReason, structured: structuredClone(answer)};
    })();
    return {childId: `reviewer-${starts}`, result, dispose: async () => { disposes++; }};
  }});
  for (const plugin of [task, artifact, verify]) plugin.apply(ctx, plugin.Config['~standard'].validate(
    {tasksDir},
  ).value);

  // Use the actual App question tool and execution pipeline, with a controlled UI provider.
  ctx.provide('userQuestions', {ask: async request => {
    questions++;
    assert.equal(request.agent, agent);
    assert.equal(request.questions[0].id, 'spec-review-resume');
    return {answers: [{id: 'spec-review-resume', selected: selectedAnswer}]};
  }});
  const askUser = require('@deepseek-ai/dsh-tool-ask-user');
  askUser.apply(ctx, askUser.Config['~standard'].validate({}).value);
  const {readBoardObservations} = await import(pathToFileURL(path.join(lib, 'ui/observations.js')));
  const board = async id => (await readBoardObservations(ctx, {repoRoot: root, taskId: id, taskDir: `${tasksDir}/${id}`}, await state(id), {})).specReview;

  if (process.env.SDLC_CONVERGENCE_COMPARE) {
    // Same controlled feedback in each version's wire format. This measures
    // protocol behavior, never model judgement, recall or false-positive rate.
    await create('COMPARE-BAD');
    structured = {...empty(), findings: [finding]};
    const bad = await review('COMPARE-BAD');
    const badBlocked = (await advance('COMPARE-BAD', 'PLANNED')).isError;
    await create('COMPARE-ADVICE');
    await write('COMPARE-ADVICE', 'spec.md', completeSpec);
    structured = {...empty(), findings: [adviceFinding]};
    const advice = await review('COMPARE-ADVICE');
    const adviceBlocked = (await advance('COMPARE-ADVICE', 'PLANNED')).isError;
    await create('COMPARE-QUOTE');
    queued = [{...empty(), findings: [{...finding, source_quotes: ['Export every order. … Excel support is excluded.']}]},
      {...empty(), findings: [{...finding, source_quotes: ['Export every order.', 'Excel support is excluded.']}]}];
    const citation = await review('COMPARE-QUOTE');
    queued = [];
    let current = bad;
    const firstId = bad.active_findings[0].id;
    const beforeFollow = starts;
    structured = followUp(firstId, 'open');
    for (let i = 0; i < 3; i++) {
      const next = await review('COMPARE-BAD', {previous_review: current.review_id, responses: response(firstId)});
      if (next.review_complete) current = next;
    }
    const report = {bad_blocked: badBlocked, advice_blocked: adviceBlocked,
      completed: [bad, advice, citation].filter(r => r.review_complete).length, total: 3,
      repeated_dispatches: starts - beforeFollow + 1,
      budget_stop: (await state('COMPARE-BAD')).spec_review_cycle?.status === 'needs_decision'};
    console.log('CONVERGENCE_COMPARISON ' + JSON.stringify(report));
    assert.equal(report.bad_blocked, true);
    if (process.env.SDLC_CONVERGENCE_COMPARE === 'baseline') {
      assert.equal(report.advice_blocked, true); assert.equal(report.completed, 2); assert.equal(report.repeated_dispatches, 4);
    } else {
      assert.equal(report.advice_blocked, false); assert.equal(report.completed, 3); assert.equal(report.repeated_dispatches, 3);
      assert.equal(report.budget_stop, true);
    }
  } else {
  await create('ADVISORY');
  await write('ADVISORY', 'spec.md', completeSpec);
  structured = {...empty(), findings: [adviceFinding]};
  const advice = await review('ADVISORY');
  check(advice.review_complete && advice.active_findings.length === 1, 'nonblocking feedback remains recorded');
  const snapshot = await board('ADVISORY');
  check(snapshot.status === 'closed' && snapshot.unresolved === 0 && snapshot.advisory === 1,
    'board distinguishes retained advice from blockers');
  let count = starts;
  const files = await fs.readdir(path.join(dir('ADVISORY'), 'spec-reviews'));
  check((await review('ADVISORY')).reused && starts === count &&
    (await fs.readdir(path.join(dir('ADVISORY'), 'spec-reviews'))).length === files.length,
    'unchanged inputs reuse the review without another dispatch or attempt record');
  await passAdvance('ADVISORY', 'PLANNED');

  await create('BUDGET');
  structured = {...empty(), findings: [finding]};
  const first = await review('BUDGET');
  const fid = first.active_findings[0].id;
  structured = followUp(fid, 'open');
  const second = await review('BUDGET', {previous_review: first.review_id, responses: response(fid)});
  const third = await review('BUDGET', {previous_review: second.review_id, responses: response(fid)});
  check(third.cycle.used === 3 && third.cycle.status === 'needs_decision' && third.active_findings[0].id === fid,
    'three dispatches stop automatically while the original blocker remains');
  count = starts;
  const persisted = await read('BUDGET', 'state.yaml');
  await write('BUDGET', 'state.yaml', persisted);
  check((await review('BUDGET')).outcome === 'needs_decision' && starts === count,
    'reloading state cannot replenish the persisted budget');
  await rejectAdvance('BUDGET', 'PLANNED', /未解决发现/);
  check((await board('BUDGET')).status === 'needs_decision', 'board reports the stop instead of requesting endless reviews');
  await write('BUDGET', 'spec.md', spec + '- AC-002: Match every source ID to the exported IDs.\n');
  check((await review('BUDGET')).outcome === 'needs_decision' && starts === count, 'editing Spec does not reset the budget');
  const resumeArgs = {request_resume: true, previous_review: third.review_id, responses: response(fid)};
  check((await review('BUDGET', resumeArgs)).outcome === 'needs_decision' && starts === count && questions === 1,
    'skipping the real native question is not permission');
  check(await read('BUDGET', 'state.yaml') === persisted, 'skipped decision cannot mutate the budget or head');
  selectedAnswer = ['增加审查预算'];
  structured = followUp(fid, 'addressed');
  const fixed = await review('BUDGET', resumeArgs);
  check(fixed.review_complete && fixed.cycle.used === 4 && fixed.cycle.limit === 6 && fixed.cycle.decisions.length === 1,
    'explicit native selection extends the budget without erasing prior dispatches');
  check(fixed.active_findings.length === 0, 'only independent follow-up closes the blocker');
  await passAdvance('BUDGET', 'PLANNED');
  await passAdvance('BUDGET', 'SPEC');
  await write('BUDGET', 'intent.md', '# Intent\nClarified export wording.\n');
  structured = empty();
  const afterFix = await review('BUDGET');
  const afterDoc = await historyRecord(afterFix);
  check(afterDoc.inputs.closed_findings[0].id === fid && afterDoc.inputs.closed_findings[0].resolution === 'addressed',
    'subsequent reviews carry closed IDs and their independent evidence');
  check(afterDoc.inputs.policy.mode === 'follow_up' && prompts.at(-1).includes('增量复审'), 'follow-up scope is fixed by the tool');

  await create('CITATION');
  queued = [{...empty(), findings: [{...finding, source_quotes: ['Export every order. … Excel support is excluded.']}]},
    {...empty(), findings: [{...finding, source_quotes: ['Export every order.', 'Excel support is excluded.']}]}];
  const repaired = await review('CITATION');
  check(repaired.review_complete && repaired.cycle.used === 2 && repaired.active_findings[0].blocking,
    'one segmented citation repair consumes two dispatches and retains the blocker');
  const repairDoc = await historyRecord(repaired);
  check(repairDoc.citation_repair && repairDoc.events.filter(e => e.kind === 'attempt_session').length === 2,
    'both actual sessions and the malformed original remain auditable');
  await rejectAdvance('CITATION', 'PLANNED', /未解决发现/);

  await create('BAD-REPAIR');
  queued = [{...empty(), findings: [{...finding, source_quotes: ['fabricated']}]}, empty()];
  const badRepair = await review('BAD-REPAIR');
  check(badRepair.outcome === 'incomplete' && badRepair.cycle.used === 2 && !(await state('BAD-REPAIR')).spec_review,
    'citation repair cannot delete a finding to turn failure into success');

  await create('AFTER-CLEAR');
  structured = empty();
  for (let i = 1; i <= 3; i++) {
    await write('AFTER-CLEAR', 'intent.md', `# Intent revision ${i}\n`);
    check((await review('AFTER-CLEAR')).review_complete, 'available budget reviews the revised clear input');
  }
  count = starts;
  check((await review('AFTER-CLEAR')).reused && starts === count, 'last allowed successful review remains reusable');
  await write('AFTER-CLEAR', 'intent.md', '# Intent revision 4\n');
  check((await review('AFTER-CLEAR')).outcome === 'needs_decision'
    && (await state('AFTER-CLEAR')).spec_review_cycle.status === 'needs_decision' && starts === count,
    'new input after a successful final round persists a visible budget stop');

  await create('FAILURES');
  providerError = true;
  check((await review('FAILURES')).cycle.used === 1, 'provider rejection is charged');
  providerError = false;
  const controller = new AbortController();
  during = () => controller.abort();
  await call('sdlc_spec_review', {task_id: 'FAILURES'}, controller.signal);
  during = undefined;
  check((await state('FAILURES')).spec_review_cycle.used === 2, 'cancellation is charged and releases the running marker');
  structured = undefined;
  const exhausted = await review('FAILURES');
  check(exhausted.cycle.used === 3 && exhausted.cycle.status === 'needs_decision', 'malformed output exhausts the same budget');
  count = starts;
  check((await review('FAILURES')).outcome === 'needs_decision' && starts === count, 'failed sessions cannot create an infinite retry loop');
  await rejectAdvance('FAILURES', 'PLANNED', /SPEC 审查/);

  await create('CONCURRENT');
  structured = empty();
  let enter, release;
  const entered = new Promise(resolve => {enter = resolve;});
  const hold = new Promise(resolve => {release = resolve;});
  during = async () => {enter(); await hold;};
  const running = review('CONCURRENT');
  await entered;
  count = starts;
  const parallel = await call('sdlc_spec_review', {task_id: 'CONCURRENT'});
  check(parallel.isError && starts === count, 'concurrent calls cannot reserve or dispatch twice');
  await rejectAdvance('CONCURRENT', 'PLANNED', /仍在运行/);
  release();
  check((await running).review_complete, 'the original in-flight review completes normally');
  during = undefined;
  check(leases === 0 && disposes === starts - 1, 'all activation and preset resources are released');
  console.log(`SPEC CONVERGENCE SMOKE: ${checks} checks passed (controlled responses, real native question tool).`);
  }
} finally {
  await ctx.fiber.dispose();
  await fs.rm(root, {recursive: true, force: true});
}
