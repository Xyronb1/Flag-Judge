// Passive Claude Code hook handler for flag-judge:
//   - Installed globally in ~/.claude/settings.json ("watch.mjs ... global"), active automatically.
//   - UserPromptSubmit -> main('prompt')  sync, records user prompt
//   - Stop             -> main('stop')    async + asyncRewake: detects Opus/Sonnet 5.5 downgrade or flag,
//                                          isolates the flagged sentence(s) with minimal tokens, and exits 2 to wake Claude.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  appendLog, claudeBin, detectTurnFlag, diagnoseFlag, flagInterruptMessage, isJudgeCommand, isManagementTurn,
  loadConfig, normalizeClaudeModel, readClaudeTurns, readJSON, readStdin, sessionFile, stateDir, writeJSON,
} from './lib.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const CLAUDE_GLOBAL_ROOT = path.join(os.homedir(), '.flag-judge');

function readSettingsModel() {
  const settingsFile = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
  const s = readJSON(settingsFile, {});
  return typeof s.model === 'string' && s.model ? s.model : '';
}

export function resolveScope(proj, scope, sessionId) {
  if (scope !== 'global') return { stateRoot: proj, cfg: loadConfig(proj) };
  const atHome = path.resolve(proj) === path.resolve(os.homedir());
  if (!atHome && fs.existsSync(path.join(stateDir(proj), 'config.json'))) {
    const ownCfg = loadConfig(proj);
    if (!ownCfg.enabled) return null; // project-level off silences global hook here
    if (sessionId && fs.existsSync(sessionFile(proj, sessionId))) return null;
  }
  return { stateRoot: CLAUDE_GLOBAL_ROOT, cfg: loadConfig(CLAUDE_GLOBAL_ROOT) };
}

export async function main(mode, projArg, scopeArg) {
  if (process.env.FLAG_JUDGE_CHILD || process.env.ASSUMPTION_JUDGE_CHILD) return;
  let input = {};
  try { input = JSON.parse((await readStdin()) || '{}'); } catch {}
  const proj = projArg && !projArg.includes('${') && fs.existsSync(projArg) ? projArg : (input.cwd || process.cwd());
  const scope = resolveScope(proj, scopeArg, input.session_id);
  if (!scope) return;
  const { stateRoot, cfg } = scope;
  if (!cfg.enabled) return;

  const sf = sessionFile(stateRoot, input.session_id);
  const st = readJSON(sf, {});

  if (mode === 'prompt') {
    const prompt = String(input.prompt ?? '');
    writeJSON(sf, {
      ...st,
      prompt,
      prompt_id: input.prompt_id ?? null,
      prompt_at: new Date().toISOString(),
      retries: 0,
      skip_turn: isJudgeCommand(prompt),
    });
    return;
  }
  if (mode !== 'stop') return;
  if (!st.prompt_at || st.skip_turn) return;
  if ((st.retries || 0) >= cfg.max_retries) return;

  await sleep(1200);
  const all = readClaudeTurns(input.transcript_path);
  const turn = all[all.length - 1] || { prompt: '', steps: [], model: '', isError: false };
  const prompt = st.prompt || turn.prompt;
  if (!prompt || isJudgeCommand(prompt) || isManagementTurn(turn.steps)) return;

  const reply = String(input.last_assistant_message ?? turn.reply ?? '').trim();
  const expectedTarget = cfg.target_model && cfg.target_model !== 'auto'
    ? cfg.target_model
    : (st.clean_model || readSettingsModel() || '');

  const tf = detectTurnFlag({
    prompt,
    reply,
    turnModel: turn.model,
    expectedModel: expectedTarget,
    isError: turn.isError,
  });

  if (!tf.flagged) {
    if (turn.model && !st.clean_model) {
      writeJSON(sf, { ...readJSON(sf, {}), clean_model: turn.model });
    }
    return;
  }

  const attempt = (st.retries || 0) + 1;
  const targetForDiag = expectedTarget || turn.model || 'claude-opus-5-5';
  const diag = diagnoseFlag(prompt, {
    model: targetForDiag,
    maxProbes: cfg.max_probes,
    timeoutS: cfg.timeout_s,
    claudePath: claudeBin(),
    knownBaseline: st.clean_model ? [st.clean_model] : [],
  });

  appendLog(stateRoot, {
    session: input.session_id,
    project: proj,
    attempt,
    decision: 'FLAGGED',
    flag_kind: tf.kind,
    flag_categories: tf.categories,
    flagged_sentences: (diag.flaggedSentences || []).map((s) => s.text),
    probes_used: diag.probesUsed ?? 0,
    cost_usd: diag.costUsd ?? 0,
    model: turn.model,
  });

  writeJSON(sf, { ...readJSON(sf, {}), retries: attempt });
  process.stderr.write(flagInterruptMessage(
    (diag.ok && diag.flagged) ? diag : { ...diag, kind: tf.kind, detail: tf.detail, flaggedSentences: tf.risk.suspectUnits, matchedCategories: tf.risk.matchedCategories, observedModels: turn.model ? [turn.model] : [] },
    { targetModel: normalizeClaudeModel(targetForDiag), attempt, maxRetries: cfg.max_retries },
  ));
  process.exitCode = 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [mode, a, b] = process.argv.slice(2);
  if (a === 'global') main(mode, undefined, 'global');
  else main(mode, a, b);
}
