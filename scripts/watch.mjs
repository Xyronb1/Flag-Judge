// Passive Claude Code hook handler for flag-judge:
//   - Installed globally in ~/.claude/settings.json ("watch.mjs ... global"), active automatically.
//   - UserPromptSubmit -> main('prompt')  sync, records user prompt
//   - Stop             -> main('stop')    async + asyncRewake: detects a safeguard stop, model downgrade or refusal,
//                                          isolates the flagged sentence(s) with minimal tokens, and exits 2 to wake Claude.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_MODEL, appendLog, claudeBin, detectTurnFlag, diagnoseFlag, flagInterruptMessage, isJudgeCommand, isManagementTurn,
  isModelDowngrade, loadConfig, normalizeClaudeModel, pruneSessions, readJSON, readLastTurn, readStdin, sessionFile, stateDir, writeJSON,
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

// Safeguard categories where rewording is the wrong tool: report the stop, never probe or rewrite.
const HANDS_OFF_CATEGORIES = new Set(['bio']);

/** Stable id for flags that stay visible across several Stop events; null when max_retries alone limits repeats. */
function flagEventId(tf, turn, expectedModel) {
  if (tf.source === 'safeguard') return `safeguard:${turn.refusal.id}`;
  if (tf.source === 'model') return `model:${normalizeClaudeModel(expectedModel)}>${turn.model}`;
  return null;
}

/** Find the trigger. Probes run only when Claude Code's safeguards or a model switch are involved. */
function diagnoseTurn({ prompt, tf, turn, target, cleanModel, cfg }) {
  const local = {
    kind: tf.kind,
    detail: tf.detail,
    confirmed: false,
    flaggedSentences: tf.risk.suspectUnits,
    matchedCategories: tf.risk.matchedCategories,
    observedModels: [turn.refusal?.toModel || turn.model].filter(Boolean),
    probesUsed: 0,
  };
  if (HANDS_OFF_CATEGORIES.has(turn.refusal?.category)) return { ...local, handsOff: true, flaggedSentences: [] };
  // The model itself declined. Probes only ask for "OK", so they could not reproduce that.
  if (tf.source === 'reply') return local;

  const baseline = turn.refusal?.fromModel || cleanModel;
  const diag = diagnoseFlag(prompt, {
    model: target,
    maxProbes: cfg.max_probes,
    timeoutS: cfg.timeout_s,
    claudePath: claudeBin(),
    knownBaseline: baseline && !isModelDowngrade(target, baseline) ? [baseline] : [],
  });
  const spent = { probesUsed: diag.probesUsed ?? 0, costUsd: diag.costUsd ?? 0 };
  if (!diag.ok) return { ...local, ...spent };
  if (!diag.flagged) return { ...local, ...spent, contextual: true, flaggedSentences: [] };
  return { ...diag, detail: tf.detail, observedModels: local.observedModels };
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
  let st = readJSON(sf, {});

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
    pruneSessions(stateRoot);
    return;
  }
  if (mode !== 'stop') return;
  if (!st.prompt_at || st.skip_turn) return;
  if ((st.retries || 0) >= cfg.max_retries) return;

  await sleep(1200); // let Claude Code finish writing the transcript
  const promptAt = st.prompt_at;
  st = readJSON(sf, {});
  if (st.prompt_at !== promptAt) return; // the user already sent another prompt
  const turn = readLastTurn(input.transcript_path) || { prompt: '', steps: [], model: '', requestedModel: '', isError: false };
  const prompt = st.prompt || turn.prompt;
  if (!prompt || isJudgeCommand(prompt) || isManagementTurn(turn.steps)) return;

  const pinned = cfg.target_model && cfg.target_model !== 'auto' ? cfg.target_model : '';
  // requestedModel is what the session asked for, so a model the user picked by hand is not a downgrade.
  const expectedModel = pinned || turn.requestedModel || st.clean_model || readSettingsModel();
  const tf = detectTurnFlag({
    prompt,
    reply: String(input.last_assistant_message ?? turn.reply ?? '').trim(),
    turnModel: turn.model,
    expectedModel,
    isError: turn.isError,
    errorText: turn.errorText,
    errorStatus: turn.errorStatus,
    refusal: turn.refusal,
  });

  if (!tf.flagged) {
    if (tf.kind === 'clean' && turn.model && (turn.requestedModel || !st.clean_model) && st.clean_model !== turn.model) {
      writeJSON(sf, { ...readJSON(sf, {}), clean_model: turn.model });
    }
    return;
  }

  const eventId = flagEventId(tf, turn, expectedModel);
  const handled = st.handled || [];
  if (eventId && handled.includes(eventId)) return; // one flag, one alert

  // Saved before probing, so an overlapping Stop hook does not start a second diagnosis.
  const attempt = (st.retries || 0) + 1;
  writeJSON(sf, { ...readJSON(sf, {}), retries: attempt, handled: [...handled, eventId].filter(Boolean).slice(-20) });

  const target = normalizeClaudeModel(turn.refusal?.fromModel || expectedModel || turn.model || DEFAULT_MODEL);
  const diag = diagnoseTurn({ prompt, tf, turn, target, cleanModel: st.clean_model, cfg });

  appendLog(stateRoot, {
    session: input.session_id,
    project: proj,
    attempt,
    decision: 'FLAGGED',
    source: tf.source,
    flag_kind: tf.kind,
    safeguard_category: turn.refusal?.category ?? null,
    flag_categories: tf.categories,
    contextual: Boolean(diag.contextual),
    flagged_sentences: (diag.flaggedSentences || []).map((s) => s.text),
    probes_used: diag.probesUsed ?? 0,
    cost_usd: diag.costUsd ?? 0,
    model: turn.model,
  });

  process.stderr.write(flagInterruptMessage(diag, {
    targetModel: target, attempt, maxRetries: cfg.max_retries, refusal: turn.refusal,
  }));
  process.exitCode = 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [mode, a, b] = process.argv.slice(2);
  if (a === 'global') main(mode, undefined, 'global');
  else main(mode, a, b);
}
