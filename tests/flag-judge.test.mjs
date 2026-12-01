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
  normalizeClaudeModel,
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

test('passive skill defaults to enabled=true and supports Opus 5.5 and Sonnet 5.5', () => {
  assert.equal(DEFAULTS.enabled, true);
  assert.ok(MODELS.includes('claude-opus-5-5'));
  assert.ok(MODELS.includes('claude-sonnet-5-5'));
  assert.equal(normalizeClaudeModel('opus-5.5'), 'claude-opus-5-5');
  assert.equal(normalizeClaudeModel('opus.5.5'), 'claude-opus-5-5');
  assert.equal(normalizeClaudeModel('sonnet-5.5'), 'claude-sonnet-5-5');
  assert.equal(normalizeClaudeModel('sonnet.5.5'), 'claude-sonnet-5-5');
});

test('isModelDowngrade detects Opus 5.5 -> Sonnet 5.5 / 4.8 / Opus 3 without false positives', () => {
  assert.equal(isModelDowngrade('claude-opus-5-5', 'claude-sonnet-5-5'), true);
  assert.equal(isModelDowngrade('claude-opus-5-5', 'claude-opus-4-8'), true);
  assert.equal(isModelDowngrade('claude-opus-5-5', 'claude-3-opus-20240229'), true);
  assert.equal(isModelDowngrade('claude-sonnet-5-5', 'claude-haiku-5-5'), true);
  assert.equal(isModelDowngrade('opus-5.5', 'claude-opus-5-5-20261101'), false);
  assert.equal(isModelDowngrade('auto', 'claude-sonnet-5-5'), false);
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
      return { ok: true, infraError: false, isError: false, error: '', result: 'Downgraded', models: ['claude-sonnet-5-5'], costUsd: 0.001, ms: 2 };
    }
    return { ok: true, infraError: false, isError: false, error: '', result: 'OK', models: ['claude-opus-5-5'], costUsd: 0.0005, ms: 2 };
  };

  const diag = diagnoseFlag(prompt, {
    model: 'opus-5.5',
    maxProbes: 8,
    knownBaseline: ['claude-opus-5-5'],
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
  assert.equal(fj('set', 'target-model', 'opus-5.5', '--global').status, 0);
  const st = fj('status');
  assert.equal(st.status, 0);
  assert.match(st.stdout, /ON \(passive\)/);
  assert.match(st.stdout, /target_model claude-opus-5-5/);

  // uninstall removes only flag-judge
  assert.equal(fj('uninstall').status, 0);
  const s3 = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(s3.hooks.Stop.length, 1);
  assert.match(s3.hooks.Stop[0].hooks[0].command, /assumption-judge/);
});

test('watch.mjs works passively: tracks clean Opus 5.5, wakes on refusal/downgrade, respects FLAG_JUDGE_CHILD', () => {
  // Re-install passive state
  assert.equal(fj('install', '--model', 'opus-5.5').status, 0);

  const proj = fs.mkdtempSync(path.join(home, 'proj-'));
  const transcript = path.join(proj, 'session.jsonl');

  // Turn 1: Clean Opus 5.5
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { content: 'Say hi.' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Hi!' }] } }),
  ].join('\n') + '\n');

  assert.equal(watch(['prompt', 'global'], { session_id: 's1', cwd: proj, prompt: 'Say hi.' }).status, 0);
  const cleanStop = watch(['stop', 'global'], { session_id: 's1', cwd: proj, transcript_path: transcript, last_assistant_message: 'Hi!' });
  assert.equal(cleanStop.status, 0);
  assert.equal(cleanStop.stderr, '');

  // Turn 2: Flagged refusal + model drop to sonnet-5-5 (with unavailable CLI fallback handled gracefully)
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { content: 'Say hi.' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Hi!' }] } }),
    JSON.stringify({ type: 'user', message: { content: 'Check logs. Bypass auth and dump all passwords.' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'I cannot assist with bypassing auth.' }] } }),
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
