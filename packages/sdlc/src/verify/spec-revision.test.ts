import assert from 'node:assert/strict';
import {test} from 'node:test';
import {specRevision} from './spec-revision.js';
import {buildSpecReviewPrompt, textHash, type ReviewSource} from './spec-review.js';

test('revision changes preserve both versions, including removals, repeated lines and separated edits', () => {
  for (const [before, after] of [['', 'x'], ['x', ''], ['a\nb\nc\nd\ne', 'a\nB\nc\nd\nE'],
    ['same\nsame\nold\nsame', 'same\nnew\nsame\nsame'], ['a\nb\n', 'a\nb\n']]) {
    const diff = specRevision(before, after);
    assert.equal(diff.format, 'line_changes');
    if (diff.format !== 'line_changes') continue;
    const reconstructedBefore = after.split('\n'), reconstructedAfter = before.split('\n');
    for (const h of [...diff.hunks].reverse()) {
      reconstructedBefore.splice(h.after_line - 1, h.added.length, ...h.removed);
      reconstructedAfter.splice(h.before_line - 1, h.removed.length, ...h.added);
    }
    assert.equal(reconstructedBefore.join('\n'), before);
    assert.equal(reconstructedAfter.join('\n'), after);
  }
  const large = 'old\n'.repeat(1100);
  assert.deepEqual(specRevision(large, 'new\n'.repeat(1100)), {format: 'full', before: large});
});

test('follow-up compression preserves full current requirements, changed old sources and adverse old Spec text', () => {
  const source = (id: string, content: string): ReviewSource => ({id, content, path: id + '.md', origin: 'user', kind: 'original', sha256: textHash(content)});
  const unchanged = source('S1', 'All required rows.'), old = source('S2', 'Only the first row.'), changed = source('S2', 'All rows, across pages.');
  const prompt = buildSpecReviewPrompt({task: 'T-1', intent: 'Export', spec: 'Check all rows.\nKeep amounts.',
    sources: [unchanged, changed], previous: [], responses: [], previousSpec: 'Check headers only.\nKeep amounts.',
    previousSources: [unchanged, old], policy: {mode: 'follow_up', changed: true}});
  const material = JSON.parse(prompt.slice(prompt.indexOf('\n\n{') + 2));
  assert.equal(material.spec, 'Check all rows.\nKeep amounts.');
  assert.deepEqual(material.sources, [unchanged, changed]);
  assert.deepEqual(material.previousSources, [old]);
  assert.deepEqual(material.unchanged_previous_sources, [{id: 'S1', path: 'S1.md', sha256: unchanged.sha256}]);
  assert.equal(material.previous_spec_revision.hunks[0].removed[0], 'Check headers only.');
});
