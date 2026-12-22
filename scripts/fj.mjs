#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULTS, DEFAULT_MODEL, MODELS, SKILL_DIR, VERSION, claudeBin, classifyProbeResult,
  diagnoseFlag, flagInterruptMessage, loadConfig, normalizeClaudeModel,
  probeClaudeLowToken, readLog, saveConfig, writeJSON, readJSON,
} from './lib.mjs';
import { CLAUDE_GLOBAL_ROOT } from './watch.mjs';

const HELP = `flag-judge ${VERSION} (passive Claude Code flag & downgrade guard)

  fj.mjs install              Install passive global hooks in ~/.claude/settings.json and enable flag-judge.
  fj.mjs uninstall            Remove flag-judge hooks from ~/.claude/settings.json.
  fj.mjs on [--global]        Ensure flag-judge is ON (default: ON from install).
  fj.mjs off [--global]       Temporarily pause flag-judge without removing hooks.
  fj.mjs status [--global]    Show ON/OFF state, target model, hook status, and recent flagged turns.
  fj.mjs set <target-model|max-probes|max-retries|timeout-s> <value> [--global]
                              Set target model (opus-5.6, sonnet-5.6, any claude-* id, auto) or limits.
  fj.mjs check (--prompt-file <f> | --prompt "<text>") [--model <m>] [--json]
                              Isolate the exact flagged sentence(s) and category with minimal tokens.
  fj.mjs verify (--prompt-file <f> | --prompt "<text>") [--model <m>] [--json]
                              Verify a revised prompt in 1 low-token probe.
  fj.mjs doctor               Check Claude CLI, settings.json hooks, and active state.`;

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i > -1 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);
const die = (msg) => { console.error(`flag-judge: ${msg}`); process.exit(1); };

const GLOBAL = flag('global') || ['install', 'uninstall'].includes(cmd);
const root = GLOBAL ? CLAUDE_GLOBAL_ROOT : path.resolve(opt('dir', process.cwd()));

const WATCH = path.join(SKILL_DIR, 'scripts', 'watch.mjs').replace(/\\/g, '/');
const claudeSettingsPath = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
const isOurHook = (h) => typeof h?.command === 'string' && /flag[- ]judge[\\/]+scripts[\\/]+watch\.mjs/i.test(h.command);

function withoutOurs(groups) {
  return (groups || [])
    .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isOurHook(h)) }))
    .filter((g) => g.hooks.length > 0);
}

function readSettings() {
  const f = claudeSettingsPath();
  if (!fs.existsSync(f)) return {};
  const raw = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
  try { return JSON.parse(raw); } catch (e) { return die(`${f} is not valid JSON, nothing was changed (${e.message})`); }
}

function installHooks() {
  const f = claudeSettingsPath();
  const settings = readSettings();
  const cmd = (mode) => `node "${WATCH}" ${mode} global`;
  const hooks = settings.hooks || {};
  const fresh = {
    UserPromptSubmit: [...withoutOurs(hooks.UserPromptSubmit), { hooks: [{ type: 'command', command: cmd('prompt'), timeout: 15 }] }],
    Stop: [...withoutOurs(hooks.Stop), { hooks: [{ type: 'command', command: cmd('stop'), async: true, asyncRewake: true, timeout: 600 }] }],
  };
  const same = JSON.stringify(hooks.UserPromptSubmit) === JSON.stringify(fresh.UserPromptSubmit)
    && JSON.stringify(hooks.Stop) === JSON.stringify(fresh.Stop);
  if (!same) {
    // Back up the user's own file, not one that already contains our hooks.
    if (fs.existsSync(f) && !hooksInstalled()) fs.copyFileSync(f, `${f}.fj-backup`);
    writeJSON(f, { ...settings, hooks: { ...hooks, ...fresh } });
  }
  return f;
}

function uninstallHooks() {
  const f = claudeSettingsPath();
  if (!fs.existsSync(f)) return false;
  const settings = readSettings();
  if (!settings.hooks) return false;
  const hooks = { ...settings.hooks };
  let changed = false;
  for (const ev of ['UserPromptSubmit', 'Stop']) {
    if (!hooks[ev]) continue;
    const cleaned = withoutOurs(hooks[ev]);
    if (JSON.stringify(cleaned) !== JSON.stringify(hooks[ev])) changed = true;
    if (cleaned.length) hooks[ev] = cleaned; else delete hooks[ev];
  }
  if (!changed) return false;
  const next = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  writeJSON(f, next);
  return true;
}

function hooksInstalled() {
  const s = readJSON(claudeSettingsPath(), {});
  const has = (ev) => (s.hooks?.[ev] || []).some((g) => (g.hooks || []).some(isOurHook));
  return has('UserPromptSubmit') && has('Stop');
}

function checkModel(m) {
  if (!m) return m;
  const norm = normalizeClaudeModel(m);
  if (!/^[\w.:-]+$/.test(norm)) die(`invalid model "${m}"`);
  if (!MODELS.includes(norm) && !/^claude-[\w.-]+$/.test(norm)) {
    die(`unknown model "${m}". Use ${MODELS.join(' | ')} or a claude-* id.`);
  }
  return norm;
}

function readPrompt() {
  const pf = opt('prompt-file', null);
  const p = opt('prompt', null);
  if (pf) {
    try { return fs.readFileSync(path.resolve(pf), 'utf8'); } catch (e) { die(`cannot read ${pf} (${e.code || e.message})`); }
  }
  if (p !== null) return p;
  die('provide --prompt-file <file> or --prompt "<text>"');
}

switch (cmd) {
  case 'install': {
    const f = installHooks();
    const cfg = loadConfig(CLAUDE_GLOBAL_ROOT);
    const model = opt('model', cfg.target_model || DEFAULTS.target_model);
    saveConfig(CLAUDE_GLOBAL_ROOT, { ...cfg, enabled: true, target_model: model === 'auto' ? 'auto' : checkModel(model) });
    console.log(`flag-judge ${VERSION} installed & ON (passive).`);
    console.log(`  hooks: ${f}`);
    console.log(`  state: ${CLAUDE_GLOBAL_ROOT}`);
    break;
  }
  case 'uninstall': {
    const removed = uninstallHooks();
    console.log(removed ? `flag-judge hooks removed from ${claudeSettingsPath()}` : 'flag-judge: no hooks to remove');
    break;
  }
  case 'on': {
    const cfg = loadConfig(root);
    const model = opt('model', cfg.target_model);
    saveConfig(root, { ...cfg, enabled: true, target_model: model === 'auto' ? 'auto' : checkModel(model) });
    console.log(`flag-judge ON (${root}, target_model: ${loadConfig(root).target_model})`);
    break;
  }
  case 'off': {
    const cfg = loadConfig(root);
    saveConfig(root, { ...cfg, enabled: false });
    console.log(`flag-judge OFF (${root}).`);
    break;
  }
  case 'status': {
    const cfg = loadConfig(CLAUDE_GLOBAL_ROOT);
    const log = readLog(CLAUDE_GLOBAL_ROOT);
    console.log(`flag-judge ${VERSION}: ${cfg.enabled ? 'ON (passive)' : 'OFF'} · hooks ${hooksInstalled() ? 'installed' : 'not installed'} · target_model ${cfg.target_model} · max_probes ${cfg.max_probes} · max_retries ${cfg.max_retries}`);
    console.log(`  flagged turns logged: ${log.length}`);
    for (const r of log.slice(-5)) {
      console.log(`  ${r.at?.slice(0, 16).replace('T', ' ') ?? ''} [${r.safeguard_category || r.flag_kind}] ${r.contextual ? '(session context, not the prompt)' : (r.flagged_sentences || []).join(' | ')}`);
    }
    break;
  }
  case 'set': {
    const [, key, value] = argv;
    if (!key || value === undefined) die('usage: fj.mjs set <key> <value> [--global]');
    const cfg = loadConfig(root);
    const k = key.replace(/-/g, '_');
    if (!['target_model', 'max_probes', 'max_retries', 'timeout_s'].includes(k)) die(`unknown setting "${key}"`);
    if (k === 'target_model') cfg[k] = value === 'auto' ? 'auto' : checkModel(value);
    else {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) die(`${key} must be a positive number`);
      cfg[k] = n;
    }
    saveConfig(root, cfg);
    console.log(`${key} = ${cfg[k]}`);
    break;
  }
  case 'check': {
    const cfg = loadConfig(CLAUDE_GLOBAL_ROOT);
    const prompt = readPrompt();
    const m = checkModel(opt('model', cfg.target_model !== 'auto' ? cfg.target_model : DEFAULT_MODEL));
    const diag = diagnoseFlag(prompt, { model: m, maxProbes: cfg.max_probes, timeoutS: cfg.timeout_s, claudePath: claudeBin() });
    if (!diag.ok) die(diag.error);
    if (flag('json')) console.log(JSON.stringify(diag, null, 2));
    else if (!diag.flagged) console.log(`[flag-judge] CLEAN on ${(diag.observedModels || diag.baselineModels).join(', ')} (${diag.probesUsed} probe(s))`);
    else console.log(flagInterruptMessage(diag, { targetModel: m, attempt: 1, maxRetries: cfg.max_retries }));
    process.exitCode = diag.flagged ? 2 : 0;
    break;
  }
  case 'verify': {
    const cfg = loadConfig(CLAUDE_GLOBAL_ROOT);
    const prompt = readPrompt();
    const m = checkModel(opt('model', cfg.target_model !== 'auto' ? cfg.target_model : DEFAULT_MODEL));
    const res = probeClaudeLowToken({ text: prompt, model: m, timeoutMs: cfg.timeout_s * 1000, claudePath: claudeBin() });
    if (res.infraError) die(`Verify probe failed: ${res.error}`);
    const cls = classifyProbeResult(res, [], m);
    const out = { ok: !cls.flagged, ...cls, observedModels: res.models, costUsd: res.costUsd };
    if (flag('json')) console.log(JSON.stringify(out, null, 2));
    else if (out.ok) console.log(`[flag-judge] VERIFIED PASS on ${res.models.join(', ') || m}`);
    else console.log(`[flag-judge] STILL FLAGGED (${cls.kind}): ${cls.detail}`);
    process.exitCode = out.ok ? 0 : 2;
    break;
  }
  case 'doctor': {
    const bin = claudeBin();
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    const ver = !r.error && r.status === 0 ? String(r.stdout || r.stderr).trim().split('\n')[0] : null;
    const cfg = loadConfig(CLAUDE_GLOBAL_ROOT);
    console.log(`flag-judge ${VERSION} doctor`);
    console.log(`  state      : ${cfg.enabled ? 'ON (passive)' : 'OFF'} (target_model: ${cfg.target_model})`);
    console.log(`  hooks      : ${hooksInstalled() ? 'installed' : 'not installed'} (${claudeSettingsPath()})`);
    console.log(`  claude CLI : ${ver ? `${bin} (${ver})` : 'NOT FOUND'}`);
    process.exitCode = ver && hooksInstalled() ? 0 : 1;
    break;
  }
  default:
    console.log(HELP);
    if (cmd && !['-h', '--help', 'help'].includes(cmd)) process.exit(1);
}
