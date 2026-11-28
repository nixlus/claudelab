const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lab = require('../src/claudelab.js');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'claudelab-test-'));
}

test('safeSessionId strips path separators and traversal', () => {
  assert.strictEqual(lab.safeSessionId('../../etc/passwd'), 'etc_passwd');
  assert.strictEqual(lab.safeSessionId('a/b\\c'), 'a_b_c');
  assert.strictEqual(lab.safeSessionId('abc-123_X'), 'abc-123_X');
  assert.strictEqual(lab.safeSessionId(''), 'unknown');
  assert.strictEqual(lab.safeSessionId(null), 'unknown');
});

test('safeSessionId output never escapes the sessions directory', () => {
  const root = tmpRoot();
  const id = lab.safeSessionId('../../outside');
  lab.appendRecord(root, id, { type: 'prompt', text: 'hi' });
  const files = fs.readdirSync(path.join(root, 'sessions'));
  assert.strictEqual(files.length, 1);
  assert.ok(!fs.existsSync(path.join(root, '..', 'outside.jsonl')));
});

test('readHookInput tolerates malformed JSON', () => {
  assert.deepStrictEqual(lab.readHookInput('{not json'), {});
  assert.deepStrictEqual(lab.readHookInput(''), {});
  assert.deepStrictEqual(lab.readHookInput('{"session_id":"s1"}'), { session_id: 's1' });
});

test('appendRecord and readRecords round trip', () => {
  const root = tmpRoot();
  lab.appendRecord(root, 's1', { type: 'prompt', text: 'one' });
  lab.appendRecord(root, 's1', { type: 'answer', text: 'two' });
  const records = lab.readRecords(root, 's1');
  assert.strictEqual(records.length, 2);
  assert.strictEqual(records[0].text, 'one');
  assert.strictEqual(records[1].type, 'answer');
});

test('readRecords on missing session returns empty array', () => {
  const root = tmpRoot();
  assert.deepStrictEqual(lab.readRecords(root, 'nope'), []);
});

test('getMemorySnapshot computes ratio and gigabytes', () => {
  const fakeOs = { totalmem: () => 32 * 1024 ** 3, freemem: () => 8 * 1024 ** 3 };
  const snap = lab.getMemorySnapshot(fakeOs);
  assert.strictEqual(snap.totalGb, 32);
  assert.ok(Math.abs(snap.usedRatio - 0.75) < 1e-9);
});

test('handleEvent records metadata once on first prompt', () => {
  const root = tmpRoot();
  const fakeOs = { totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3 };
  lab.handleEvent('user-prompt', { session_id: 's1', prompt: 'hello' }, { root, osModule: fakeOs, now: 1 });
  lab.handleEvent('user-prompt', { session_id: 's1', prompt: 'again' }, { root, osModule: fakeOs, now: 2 });
  const meta = lab.readRecords(root, 's1').filter((r) => r.type === 'meta');
  assert.strictEqual(meta.length, 1);
  assert.strictEqual(meta[0].totalGb, 32);
});

test('handleEvent stores prompt and assistant answer', () => {
  const root = tmpRoot();
  lab.handleEvent('user-prompt', { session_id: 's1', prompt: 'what is x' }, { root, now: 1 });
  lab.handleEvent('stop', { session_id: 's1', last_assistant_message: 'x is 1' }, { root, now: 2 });
  const records = lab.readRecords(root, 's1').filter((r) => r.type !== 'meta');
  assert.deepStrictEqual(records.map((r) => [r.type, r.text]), [
    ['prompt', 'what is x'],
    ['answer', 'x is 1'],
  ]);
});

test('duplicate Stop events do not duplicate the answer', () => {
  const root = tmpRoot();
  lab.handleEvent('stop', { session_id: 's1', last_assistant_message: 'same' }, { root, now: 2 });
  lab.handleEvent('stop', { session_id: 's1', last_assistant_message: 'same' }, { root, now: 3 });
  const answers = lab.readRecords(root, 's1').filter((r) => r.type === 'answer');
  assert.strictEqual(answers.length, 1);
});

test('handleEvent falls back when session_id is missing', () => {
  const root = tmpRoot();
  const result = lab.handleEvent('user-prompt', { prompt: 'hi' }, { root, now: 123 });
  assert.strictEqual(result.sessionId, 'unknown');
  assert.strictEqual(lab.readRecords(root, 'unknown').length, 2);
});

test('recall returns relevant disk records without RAM caching', () => {
  const root = tmpRoot();
  lab.handleEvent('user-prompt', { session_id: 's1', prompt: 'deploy the kubernetes cluster' }, { root, now: 1 });
  lab.handleEvent('user-prompt', { session_id: 's2', prompt: 'bake sourdough bread' }, { root, now: 2 });
  const hits = lab.recall(root, 'kubernetes deploy', 4);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].id, 's1');
  assert.ok(hits[0].score > 0);
});

test('recall respects the limit', () => {
  const root = tmpRoot();
  for (let i = 0; i < 6; i += 1) {
    lab.handleEvent('user-prompt', { session_id: `s${i}`, prompt: 'shared topic' }, { root, now: i });
  }
  assert.strictEqual(lab.recall(root, 'shared topic', 3).length, 3);
});

test('planCacheLoad uses disk mode below 16 GB', () => {
  const snap = { totalGb: 8, usedRatio: 0.2 };
  const plan = lab.planCacheLoad(snap, 'cur', 'old');
  assert.strictEqual(plan.mode, 'disk');
  assert.deepStrictEqual(plan.keep, []);
});

test('planCacheLoad keeps at most five sessions including current', () => {
  const snap = { totalGb: 32, usedRatio: 0.3 };
  const plan = lab.planCacheLoad(snap, 'cur', 'old', ['a', 'b', 'c', 'd']);
  assert.strictEqual(plan.mode, 'ram');
  assert.ok(plan.keep.includes('cur'));
  assert.ok(plan.keep.length <= 5);
});

test('planCacheLoad evicts at exactly 80 percent usage', () => {
  const snap = { totalGb: 32, usedRatio: 0.8 };
  const plan = lab.planCacheLoad(snap, 'cur', 'old', ['a', 'b']);
  assert.strictEqual(plan.mode, 'pressure');
  assert.deepStrictEqual(plan.keep, ['cur', 'old']);
  assert.deepStrictEqual(plan.evict.sort(), ['a', 'b']);
});

test('loadCache returns only kept session records', () => {
  const root = tmpRoot();
  lab.handleEvent('user-prompt', { session_id: 'cur', prompt: 'current work' }, { root, now: 1 });
  lab.handleEvent('user-prompt', { session_id: 'old', prompt: 'old work' }, { root, now: 2 });
  lab.handleEvent('user-prompt', { session_id: 'x', prompt: 'other' }, { root, now: 3 });
  const snap = { totalGb: 32, usedRatio: 0.9 };
  const loaded = lab.loadCache(root, ['cur', 'old', 'x'], snap, 'cur', 'old');
  assert.strictEqual(loaded.mode, 'pressure');
  assert.deepStrictEqual(loaded.sessions.map((s) => s.id), ['cur', 'old']);
});

test('RAM permission defaults to unknown and stores a refusal', () => {
  const root = tmpRoot();
  assert.strictEqual(lab.getRamPermission(root, 's1'), 'unknown');
  lab.setRamPermission(root, 's1', 'refused');
  assert.strictEqual(lab.getRamPermission(root, 's1'), 'refused');
  assert.strictEqual(lab.getRamPermission(root, 's2'), 'unknown');
});

test('setRamPermission rejects invalid values', () => {
  const root = tmpRoot();
  assert.throws(() => lab.setRamPermission(root, 's1', 'maybe'), /invalid/i);
});

test('sessionStartInstructions include the RAM question and policy', () => {
  const text = lab.sessionStartInstructions({ totalGb: 32, usedRatio: 0.4 });
  assert.match(text, /Загрузить прошлые сессии в ОЗУ для более быстрого ответа\?/);
  assert.match(text, /5/);
  assert.match(text, /80/);
  assert.match(text, /16/);
});

test('readTranscriptAnswer picks the last assistant text block', () => {
  const root = tmpRoot();
  const file = path.join(root, 'transcript.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'first' }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'again' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't' }, { type: 'text', text: 'second' }] } }),
  ].join('\n'));
  assert.strictEqual(lab.readTranscriptAnswer(file), 'second');
  assert.strictEqual(lab.readTranscriptAnswer(path.join(root, 'missing.jsonl')), '');
});

test('stop event falls back to the transcript when no message is in the payload', () => {
  const root = tmpRoot();
  const file = path.join(root, 'transcript.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'from transcript' }] } }));
  lab.handleEvent('stop', { session_id: 's1', transcript_path: file }, { root, now: 5 });
  const answers = lab.readRecords(root, 's1').filter((r) => r.type === 'answer');
  assert.strictEqual(answers.length, 1);
  assert.strictEqual(answers[0].text, 'from transcript');
});

test('session-start CLI emits hookSpecificOutput additionalContext as JSON', () => {
  const root = tmpRoot();
  const out = lab.main(['node', 'claudelab.js', 'session-start'], { root, stdin: '{"session_id":"s9"}' });
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /Загрузить прошлые сессии в ОЗУ/);
});
