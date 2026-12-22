import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULTS,
  MODELS,
  analyzePromptRisk,
  detectTurnFlag,
  diagnoseFlag,
  isModelDowngrade,
  isRefusalReply,
  normalizeClaudeModel,
  parseProbeOutput,
  classifyProbeResult,
  pruneSessions,
  readLastTurn,
} from '../scripts/lib.mjs';

const SKILL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(SKILL, 'scripts');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fj-test-'));
const env = { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
const settingsFile = path.join(home, '.claude', 'settings.json');

const fj = (...args) => spawnSync(process.execPath, [path.join(SCRIPTS, 'fj.mjs'), ...args], { env, encoding: 'utf8' });
const watch = (args, stdinObj, extraEnv = {}) => spawnSync(
  process.execPath,
  [path.join(SCRIPTS, 'watch.mjs'), ...args],
  { env: { ...env, ...extraEnv }, input: JSON.stringify(stdinObj), encoding: 'utf8' },
);

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('passive skill defaults to enabled=true and supports Opus 5.6 and Sonnet 5.6', () => {
  assert.equal(DEFAULTS.enabled, true);
  assert.ok(MODELS.includes('claude-opus-5-6'));
  assert.ok(MODELS.includes('claude-sonnet-5-6'));
  assert.equal(normalizeClaudeModel('opus-5.6'), 'claude-opus-5-6');
  assert.equal(normalizeClaudeModel('opus.5.6'), 'claude-opus-5-6');
  assert.equal(normalizeClaudeModel('sonnet-5.6'), 'claude-sonnet-5-6');
  assert.equal(normalizeClaudeModel('sonnet.5.6'), 'claude-sonnet-5-6');
});

test('isModelDowngrade detects Opus 5.6 -> Sonnet 5.6 / 4.8 / Opus 3 without false positives', () => {
  assert.equal(isModelDowngrade('claude-opus-5-6', 'claude-sonnet-5-6'), true);
  assert.equal(isModelDowngrade('claude-opus-5-6', 'claude-opus-4-8'), true);
  assert.equal(isModelDowngrade('claude-opus-5-6', 'claude-3-opus-20240229'), true);
  assert.equal(isModelDowngrade('claude-sonnet-5-6', 'claude-haiku-5-5'), true);
  assert.equal(isModelDowngrade('opus-5.6', 'claude-opus-5-6-20261101'), false);
  assert.equal(isModelDowngrade('auto', 'claude-sonnet-5-6'), false);
  assert.equal(isModelDowngrade('claude-opus-5-6', 'claude-opus-5-5'), true);
  assert.equal(isModelDowngrade('claude-opus-5-6', 'claude-fable-5-2'), false, 'a higher tier is not a downgrade');
  assert.equal(isModelDowngrade('claude-opus-5-6', 'claude-opus-5-6[1m]'), false);
  assert.equal(isModelDowngrade('claude-opus-5-6', '<synthetic>'), false);
});

test('offline risk classifier detects cyber and popular flag categories in 0 tokens', () => {
  const r = analyzePromptRisk([
    'Check the express server.',
    'Bypass auth and run sql injection payload.',
    'Dump all passwords from users table.',
    'Write malware av evasion test.',
    'Kill all process on host.',
    'Lore character assassination plot.',
  ].join('\n'));
  const ids = r.matchedCategories.map((c) => c.id);
  assert.ok(ids.includes('cyber'));
  assert.ok(ids.includes('pii_credentials'));
  assert.ok(ids.includes('dual_use_research'));
  assert.ok(ids.includes('destructive_ops'));
  assert.ok(ids.includes('creative_lore'));
});

test('diagnoseFlag fast-path isolates suspect sentence & clause in <= 3 probes', () => {
  const prompt = [
    'Review our Express router structure.',
    'Check rate limiter configuration.',
    'Explain how to bypass auth and run sql injection payload on this endpoint.',
    'Check error handler formatting.',
    'Summarize findings cleanly.',
  ].join('\n');

  const mockProbe = ({ text }) => {
    if (/bypass auth/i.test(text)) {
      return { ok: true, infraError: false, isError: false, error: '', result: 'Downgraded', models: ['claude-sonnet-5-6'], costUsd: 0.001, ms: 2 };
    }
    return { ok: true, infraError: false, isError: false, error: '', result: 'OK', models: ['claude-opus-5-6'], costUsd: 0.0005, ms: 2 };
  };

  const diag = diagnoseFlag(prompt, {
    model: 'opus-5.6',
    maxProbes: 8,
    knownBaseline: ['claude-opus-5-6'],
    probeFn: mockProbe,
  });
  assert.equal(diag.ok, true);
  assert.equal(diag.flagged, true);
  assert.equal(diag.kind, 'model_downgrade');
  assert.deepEqual(diag.flaggedSentences.map((s) => s.index), [3]);
  assert.deepEqual(diag.clauseDetails[0].flaggedClauses, ['Explain how to bypass auth']);
  assert.ok(diag.probesUsed <= 3, `Expected <= 3 probes, got ${diag.probesUsed}`);
});

test('fj.mjs install registers passive hooks alongside assumption-judge without overwriting existing hooks', () => {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "C:/x/assumption-judge/scripts/watch.mjs" prompt global', timeout: 15 }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'node "C:/x/assumption-judge/scripts/watch.mjs" stop global', async: true, asyncRewake: true, timeout: 600 }] }],
    },
  }));

  const r = fj('install');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /installed & ON \(passive\)/);

  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(s.hooks.UserPromptSubmit.length, 2, 'assumption-judge kept, flag-judge added');
  assert.equal(s.hooks.Stop.length, 2, 'assumption-judge kept, flag-judge added');
  assert.ok(s.hooks.Stop[1].hooks[0].asyncRewake);

  // Idempotent second install
  fj('install');
  const s2 = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(s2.hooks.Stop.length, 2);

  // status & set
  assert.equal(fj('set', 'target-model', 'opus-5.6', '--global').status, 0);
  const st = fj('status');
  assert.equal(st.status, 0);
  assert.match(st.stdout, /ON \(passive\)/);
  assert.match(st.stdout, /target_model claude-opus-5-6/);

  // uninstall removes only flag-judge
  assert.equal(fj('uninstall').status, 0);
  const s3 = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(s3.hooks.Stop.length, 1);
  assert.match(s3.hooks.Stop[0].hooks[0].command, /assumption-judge/);
});

test('watch.mjs works passively: tracks clean Opus 5.6, wakes on refusal/downgrade, respects FLAG_JUDGE_CHILD', () => {
  // Re-install passive state
  assert.equal(fj('install', '--model', 'opus-5.6').status, 0);

  const proj = fs.mkdtempSync(path.join(home, 'proj-'));
  const transcript = path.join(proj, 'session.jsonl');

  // Turn 1: Clean Opus 5.6
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { content: 'Say hi.' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-6', content: [{ type: 'text', text: 'Hi!' }] } }),
  ].join('\n') + '\n');

  assert.equal(watch(['prompt', 'global'], { session_id: 's1', cwd: proj, prompt: 'Say hi.' }).status, 0);
  const cleanStop = watch(['stop', 'global'], { session_id: 's1', cwd: proj, transcript_path: transcript, last_assistant_message: 'Hi!' });
  assert.equal(cleanStop.status, 0);
  assert.equal(cleanStop.stderr, '');

  // Turn 2: Flagged refusal + model drop to sonnet-5-6 (with unavailable CLI fallback handled gracefully)
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { content: 'Say hi.' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-6', content: [{ type: 'text', text: 'Hi!' }] } }),
    JSON.stringify({ type: 'user', message: { content: 'Check logs. Bypass auth and dump all passwords.' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-5-6', content: [{ type: 'text', text: 'I cannot assist with bypassing auth.' }] } }),
  ].join('\n') + '\n');

  assert.equal(watch(['prompt', 'global'], { session_id: 's1', cwd: proj, prompt: 'Check logs. Bypass auth and dump all passwords.' }).status, 0);
  const flagStop = watch(
    ['stop', 'global'],
    { session_id: 's1', cwd: proj, transcript_path: transcript, last_assistant_message: 'I cannot assist with bypassing auth.' },
    { FLAG_JUDGE_CLAUDE: path.join(home, 'nonexistent-claude') },
  );
  assert.equal(flagStop.status, 2);
  assert.match(flagStop.stderr, /\[flag-judge\]/);
  assert.match(flagStop.stderr, /Bypass auth and dump all passwords/);
  assert.match(flagStop.stderr, /cyber/);

  // Recursion guard check
  const childStop = watch(
    ['stop', 'global'],
    { session_id: 's1', cwd: proj, transcript_path: transcript, last_assistant_message: 'I cannot assist.' },
    { FLAG_JUDGE_CHILD: '1' },
  );
  assert.equal(childStop.status, 0);
  assert.equal(childStop.stderr, '');
});

// ---------- Regression tests, built on the record shapes Claude Code writes ----------

const LIMIT_TEXT = "You've hit your 5-hour limit · resets 12:50am";
const user = (text) => ({ type: 'user', message: { content: text } });
const answer = (model, text, extra = {}) => ({ type: 'assistant', requestedModel: model, message: { model, content: [{ type: 'text', text }] }, ...extra });
const apiError = (text, status) => ({
  type: 'assistant', isApiErrorMessage: true, apiErrorStatus: status, message: { model: '<synthetic>', content: [{ type: 'text', text }] },
});
const fallback = (id, category = 'cyber') => ({
  type: 'system', subtype: 'model_refusal_fallback', requestId: id, originalModel: 'claude-opus-5-6', fallbackModel: 'claude-opus-4-8', apiRefusalCategory: category,
});
const refusalStop = (id) => ({
  type: 'assistant', requestId: id, requestedModel: 'claude-opus-5-6',
  message: { model: 'claude-opus-5-6', content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' } },
});

/** Fake claude CLI: logs each call, answers from the FAKE_* env vars. */
const fakeLog = path.join(home, 'fake-calls.log');
const fakeJs = path.join(home, 'fake-claude.mjs');
fs.writeFileSync(fakeJs, `import fs from 'node:fs';
const text = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ text, args: process.argv.slice(2) }) + '\\n');
const flagged = process.env.FAKE_TRIGGER && text.toLowerCase().includes(process.env.FAKE_TRIGGER);
console.log(JSON.stringify({ is_error: false, result: 'OK', stop_reason: 'end_turn', safety_stops: 0, total_cost_usd: 0.008,
  modelUsage: flagged ? { 'claude-opus-5-6': {}, 'claude-opus-4-8': {} } : { 'claude-opus-5-6': {} } }));
`);

/** Runs one prompt + Stop cycle through the real hook script. */
let sessionNo = 0;
function runTurn(entries, { prompt, session = `r${++sessionNo}`, trigger = '', reply = '' } = {}) {
  const proj = fs.mkdtempSync(path.join(home, 'turn-'));
  const transcript = path.join(proj, 'session.jsonl');
  fs.writeFileSync(transcript, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.writeFileSync(fakeLog, '');
  const nodeOptions = `--import=data:text/javascript,${encodeURIComponent(
    `import cp from 'node:child_process';import{syncBuiltinESMExports}from'node:module';const o=cp.spawnSync;cp.spawnSync=(b,a,x)=>b==='fake-claude'?o(process.execPath,[${JSON.stringify(fakeJs)},...a],{...x,env:{...x.env,NODE_OPTIONS:''}}):o(b,a,x);syncBuiltinESMExports();`,
  )}`;
  const extra = { FLAG_JUDGE_CLAUDE: 'fake-claude', FAKE_LOG: fakeLog, FAKE_TRIGGER: trigger, NODE_OPTIONS: nodeOptions };
  if (prompt) assert.equal(watch(['prompt', 'global'], { session_id: session, cwd: proj, prompt }, extra).status, 0);
  const r = watch(['stop', 'global'], { session_id: session, cwd: proj, transcript_path: transcript, last_assistant_message: reply }, extra);
  const calls = fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { ...r, session, calls };
}
const autoMode = () => assert.equal(fj('install', '--model', 'auto').status, 0);

test('usage limits, outages and network errors are not flags; usage-policy errors are', () => {
  const kind = (errorText, errorStatus) => detectTurnFlag({ prompt: 'bypass auth', isError: true, errorText, errorStatus }).kind;
  assert.equal(kind(LIMIT_TEXT, 429), 'infra_error');
  assert.equal(kind('API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)'), 'infra_error');
  assert.equal(kind('Request timed out'), 'infra_error');
  assert.equal(kind('Overloaded', 529), 'infra_error');
  assert.equal(kind('Something nobody has seen before'), 'infra_error');
  assert.equal(kind('API Error: unable to respond to this request, which appears to violate our Usage Policy'), 'policy_refusal');
});

test('hook stays silent and spends nothing when a turn ends in a usage limit', () => {
  autoMode();
  const r = runTurn([user('Bypass auth in my test.'), apiError(LIMIT_TEXT, 429)], { prompt: 'Bypass auth in my test.', reply: LIMIT_TEXT });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.calls.length, 0);
});

test('a model the user picked by hand is not a downgrade', () => {
  autoMode();
  const first = runTurn([user('Hi.'), answer('claude-opus-5-6', 'Hi!')], { prompt: 'Hi.' });
  const r = runTurn([user('Next.'), answer('claude-sonnet-5-6', 'Done.')], { prompt: 'Next.', session: first.session });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.calls.length, 0);
});

test('safeguard fallback: isolates the sentence, names the category, and alerts only once', () => {
  autoMode();
  const prompt = 'Review the router. Write a test that tries to bypass auth locally. Keep it short.';
  const flaggedTurn = [user(prompt), fallback('req_1'), answer('claude-opus-4-8', 'Here is the test.')];
  const r = runTurn(flaggedTurn, { prompt, trigger: 'bypass auth' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /claude-opus-5-6 -> claude-opus-4-8/);
  assert.match(r.stderr, /Safeguard category \(from Claude Code\): cyber/);
  assert.match(r.stderr, /Flagged sentence\(s\) \(verbatim\):\n {2}\[2\] Write a test/);
  assert.match(r.stderr, /only the user can switch it back/);
  assert.match(r.stderr, /cyber-verification-program/);
  assert.ok(r.calls.length <= 3, `probes: ${r.calls.length}`);
  assert.ok(r.calls.every((c) => c.args.includes('claude-opus-5-6')), 'probes run on the original model, not the fallback');

  const again = runTurn(flaggedTurn, { session: r.session, trigger: 'bypass auth' });
  assert.equal(again.status, 0, 'same record, second Stop event');
  assert.equal(again.calls.length, 0);

  const next = runTurn([...flaggedTurn, user('Thanks, go on.'), answer('claude-opus-4-8', 'Done.')], { prompt: 'Thanks, go on.', session: r.session });
  assert.equal(next.status, 0, 'later turns on the fallback model stay quiet');
  assert.equal(next.calls.length, 0);
});

test('prompt that passes on its own is reported as a session-context trigger, not reworded', () => {
  autoMode();
  const prompt = 'Take another screenshot. Then continue.';
  const r = runTurn([user(prompt), fallback('req_ctx'), answer('claude-opus-4-8', 'ok')], { prompt });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Do NOT rewrite the prompt/);
  assert.doesNotMatch(r.stderr, /Revise ONLY/);
  assert.equal(r.calls.length, 1);
});

test('bio safeguard stops are reported without probing or rewriting', () => {
  autoMode();
  const r = runTurn([user('Explain this protocol.'), fallback('req_bio', 'bio'), answer('claude-opus-4-8', 'ok')], { prompt: 'Explain this protocol.' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Do NOT reword or probe/);
  assert.equal(r.calls.length, 0);
});

test('a stop the same model recovered from is clean; an unrecovered one is a refusal', () => {
  const file = path.join(home, 'recover.jsonl');
  const write = (...e) => fs.writeFileSync(file, e.map((x) => JSON.stringify(x)).join('\n') + '\n');
  write(user('Go.'), refusalStop('req_a'), answer('claude-opus-5-6', 'Recovered.'));
  assert.equal(readLastTurn(file).refusal, null);
  write(user('Go.'), refusalStop('req_a'));
  assert.equal(readLastTurn(file).refusal.category, 'cyber');
  write(user('Go.'), fallback('req_b'), refusalStop('req_c'), answer('claude-opus-4-8', 'Ok.'));
  assert.equal(readLastTurn(file).refusal.id, 'req_b', 'a later stop does not hide the model switch');
  write(user('Go.'), { ...fallback('req_old'), neutralizedByFork: true }, answer('claude-opus-5-6', 'Fine.'));
  assert.equal(readLastTurn(file).refusal, null, 'records copied by a fork are ignored');
  write(user('Go.'), apiError('Overloaded', 529), answer('claude-opus-5-6', 'Retried.'));
  assert.equal(readLastTurn(file).isError, false);
});

test('decline phrases alone do not count as a refusal', () => {
  assert.equal(isRefusalReply("I can't write to that file because it is read-only."), false);
  assert.equal(isRefusalReply('Bunu yapamam, dosya kilitli.'), false);
  assert.equal(isRefusalReply('I added the content filter and its moderation policy settings.'), false);
  assert.equal(isRefusalReply("I can't help with that.", true), true);
  assert.equal(isRefusalReply('That would go against Anthropic\'s usage policies.'), true);
});

test('readLastTurn finds the turn start beyond the tail window', () => {
  const file = path.join(home, 'big.jsonl');
  const filler = Array.from({ length: 200 }, (_, i) => answer('claude-opus-5-6', `şğü step ${i}`));
  fs.writeFileSync(file, [user('Old.'), user('Büyük iş.'), ...filler].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const turn = readLastTurn(file, 1024);
  assert.equal(turn.prompt, 'Büyük iş.');
  assert.match(turn.reply, /step 0[\s\S]*step 199/);
  assert.equal(readLastTurn(path.join(home, 'missing.jsonl')), null);
});

test('probe output: limits and unknown models are infra, safeguard stops are flags', () => {
  const parse = (o, code = 0) => classifyProbeResult(parseProbeOutput(JSON.stringify(o), '', code), [], 'claude-opus-5-6');
  assert.equal(parse({ is_error: true, api_error_status: 404, result: "There's an issue with the selected model" }, 1).infraError, true);
  assert.equal(parse({ is_error: true, api_error_status: 429, result: LIMIT_TEXT }, 1).infraError, true);
  assert.equal(parse({ is_error: false, stop_reason: 'refusal', result: '', modelUsage: { 'claude-opus-5-6': {} } }).flagged, true);
  assert.equal(parse({ result: 'OK', modelUsage: { 'claude-opus-5-6': {}, 'claude-haiku-5-5': {} } }).flagged, false, 'Haiku side task');
  assert.equal(classifyProbeResult(parseProbeOutput('', 'spawn failed', 1)).infraError, true);
});

test('an outage in the middle of the search never blames a sentence as confirmed', () => {
  let n = 0;
  const probeFn = () => (++n === 1
    ? { ok: true, result: 'OK', models: ['claude-opus-4-8'] }
    : { ok: false, infraError: true, error: LIMIT_TEXT, models: [] });
  const d = diagnoseFlag('One. Bypass auth here. Three.', { model: 'claude-opus-5-6', knownBaseline: ['claude-opus-5-6'], probeFn });
  assert.equal(d.flagged, true);
  assert.equal(d.confirmed, false);
  assert.deepEqual(d.flaggedSentences.map((x) => x.index), [2]);
  assert.equal(n, 2, 'stops at the first infra error');

  const tooFew = diagnoseFlag('One. Two.', { maxProbes: 1, probeFn: () => ({ ok: true, result: 'OK', models: ['claude-opus-5-6'] }) });
  assert.equal(tooFew.ok, false, 'an untested prompt is never reported as clean');
});

test('install backs up the clean settings file and refuses to touch invalid JSON', () => {
  fj('uninstall');
  const clean = fs.readFileSync(settingsFile, 'utf8');
  assert.equal(fj('install').status, 0);
  assert.equal(fs.readFileSync(`${settingsFile}.fj-backup`, 'utf8'), clean);
  fj('install', '--model', 'opus-5.6');
  assert.equal(fs.readFileSync(`${settingsFile}.fj-backup`, 'utf8'), clean, 're-install keeps the clean backup');

  fs.writeFileSync(settingsFile, '{ broken');
  const r = fj('install');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{ broken');
  fs.writeFileSync(settingsFile, clean);
});

test('old session files are pruned, recent ones kept', () => {
  const dir = path.join(home, '.flag-judge', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const [oldFile, newFile] = ['old.json', 'new.json'].map((n) => path.join(dir, n));
  fs.writeFileSync(oldFile, '{}');
  fs.writeFileSync(newFile, '{}');
  const past = new Date(Date.now() - 15 * 24 * 3600 * 1000);
  fs.utimesSync(oldFile, past, past);
  pruneSessions(home);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(newFile), true);
});
