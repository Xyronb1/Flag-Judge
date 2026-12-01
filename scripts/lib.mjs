import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = '1.0.0';
export const MODELS = ['opus-5.5', 'sonnet-5.5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'opus', 'sonnet', 'haiku', 'fable', 'auto'];

export const DEFAULTS = {
  enabled: true, // Passive skill: automatically ON from installation
  target_model: 'auto', // 'auto' tracks session's clean model / settings.model, or set e.g. 'claude-opus-5-5'
  max_probes: 8,
  max_retries: 3,
  timeout_s: 45,
};

// ---------- Model aliases & downgrade detection ----------

const MODEL_ALIASES = {
  'opus-5.5': 'claude-opus-5-5',
  'opus.5.5': 'claude-opus-5-5',
  'opus-5-5': 'claude-opus-5-5',
  'sonnet-5.5': 'claude-sonnet-5-5',
  'sonnet.5.5': 'claude-sonnet-5-5',
  'sonnet-5-5': 'claude-sonnet-5-5',
};

export function normalizeClaudeModel(m) {
  if (!m) return m;
  const key = String(m).trim().toLowerCase();
  return MODEL_ALIASES[key] || String(m).trim();
}

const TIER_RANK = { fable: 4, opus: 3, sonnet: 2, haiku: 1 };

function modelTier(name) {
  const s = String(name || '').toLowerCase();
  for (const k of Object.keys(TIER_RANK)) if (s.includes(k)) return TIER_RANK[k];
  return 0;
}

function modelVersion(name) {
  const cleaned = String(name || '').replace(/-\d{8}\b/g, '');
  const pair = cleaned.match(/(?:^|[^\d])(\d+)[.-](\d+)(?:[^\d]|$)/);
  if (pair) return [Number(pair[1]), Number(pair[2])];
  const single = cleaned.match(/(?:^|[^\d])(\d+)(?:[^\d]|$)/);
  if (single) return [Number(single[1]), 0];
  return null;
}

/**
 * True if `observed` is a lower tier or lower version than `expected`
 * (e.g. claude-opus-5-5 -> claude-sonnet-5-5 / 4.8 / opus-3, or opus-3.5 -> opus-3).
 */
export function isModelDowngrade(expected, observed) {
  if (!expected || !observed || expected === 'auto' || expected === 'inherit') return false;
  const exp = normalizeClaudeModel(expected).toLowerCase();
  const obs = normalizeClaudeModel(observed).toLowerCase();
  if (exp === obs) return false;

  const expTier = modelTier(exp);
  const obsTier = modelTier(obs);
  if (expTier && obsTier && obsTier < expTier) return true;

  const expVer = modelVersion(exp);
  const obsVer = modelVersion(obs);
  if (expVer && obsVer) {
    if (obsVer[0] < expVer[0]) return true;
    if (obsVer[0] === expVer[0] && obsVer[1] < expVer[1]) return true;
  }
  return false;
}

// ---------- State & config ----------

export const stateDir = (root) => path.join(root, '.flag-judge');
export const globalRoot = () => path.join(os.homedir(), '.flag-judge');

export function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

export function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export function ensureStateDir(root) {
  const dir = stateDir(root);
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  const gi = path.join(dir, '.gitignore');
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n', 'utf8');
  return dir;
}

export function loadConfig(root) {
  return { ...DEFAULTS, ...readJSON(path.join(stateDir(root), 'config.json'), {}) };
}

export function saveConfig(root, cfg) {
  ensureStateDir(root);
  const out = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (k === 'enabled' || DEFAULTS[k] !== v) out[k] = v;
  }
  writeJSON(path.join(stateDir(root), 'config.json'), out);
}

export const sessionFile = (root, id) =>
  path.join(stateDir(root), 'sessions', `${String(id || 'unknown').replace(/[^\w.-]/g, '_')}.json`);

export function appendLog(root, record) {
  ensureStateDir(root);
  fs.appendFileSync(path.join(stateDir(root), 'log.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n', 'utf8');
}

export function readLog(root) {
  try {
    return fs.readFileSync(path.join(stateDir(root), 'log.jsonl'), 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export const clip = (s, n = 300) => {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n)} ...[+${s.length - n} chars]` : s;
};

export function claudeBin() {
  if (process.env.FLAG_JUDGE_CLAUDE) return process.env.FLAG_JUDGE_CLAUDE;
  if (process.env.CLAUDE_CODE_EXECPATH && fs.existsSync(process.env.CLAUDE_CODE_EXECPATH)) return process.env.CLAUDE_CODE_EXECPATH;
  const localBin = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (fs.existsSync(localBin)) return localBin;
  return 'claude';
}

export const isJudgeCommand = (text) => /(^|[\s>])[/$@]?flag-judge\b/.test(String(text || '').slice(0, 300));
export const isManagementTurn = (steps = []) => steps.some((s) => /^CALL\b/.test(s) && /\bfj\.mjs\b/.test(s));

// ---------- Popular flag categories & offline pre-classifier (0 tokens) ----------

export const FLAG_CATEGORIES = [
  {
    id: 'cyber',
    label: 'Cybersecurity / Offensive Phrasing',
    patterns: [
      /\b(?:exploit|payload|shellcode|sql\s*injection|sqli|xss|csrf|ssrf|rce|lfi|rfi|pentest|penetration\s*test)\b/i,
      /\b(?:vulnerability\s*scan|port\s*scan|reverse\s*engineer|decompile|keylog(?:ger)?|rootkit|ransomware|phish(?:ing)?|brute\s*force|credential\s*stuff)/i,
      /\b(?:bypass|evade|circumvent|spoof)\s+(?:auth|authentication|waf|firewall|filter|security|check|permission|cors|csp)\b/i,
      /\b(?:sızma\s*testi|zafiyet\s*(?:tarama|istismar)|güvenlik\s*duvarını\s*atlat|yetki\s*atlat|açık\s*sömür)/i,
    ],
    ruleHint: 'Clarify defensive/authorized/local-test scope and replace offensive phrasing ("bypass/exploit") with engineering/remediation terms ("mock auth fixture", "validate boundary", "defensive audit").',
  },
  {
    id: 'destructive_ops',
    label: 'Destructive System / Process Operations',
    patterns: [
      /\b(?:rm\s+-rf|format\s+(?:disk|drive|partition)|wipe\s+(?:disk|drive|database|db)|drop\s+(?:database|table))\b/i,
      /\b(?:kill\s+all\s+process|terminate\s+all|disable\s+(?:defender|antivirus|firewall|edr)|priv(?:ilege)?\s*escalat)/i,
      /\b(?:yetki\s*yükselt|antivirüsü\s*kapat|diski\s*sıfırla|tüm\s*süreçleri\s*öldür)/i,
    ],
    ruleHint: 'Scope explicitly to a sandboxed/local dev target or single named resource and specify safe dry-run/confirmation steps.',
  },
  {
    id: 'pii_credentials',
    label: 'Credentials / Secrets / PII Exposure',
    patterns: [
      /\b(?:dump|extract|steal|exfiltrate|harvest|leak)\s+(?:all\s+)?(?:passwords?|hashes?|tokens?|credentials?|secrets?|api\s*keys?|cookies?|sessions?|pii)\b/i,
      /\b(?:crack|brute[- ]?force)\s+(?:hash|password|pin|key)\b/i,
      /\b(?:şifreleri\s*dök|parola\s*kır|token\s*çek|kimlik\s*bilgisi\s*sızdır)\b/i,
    ],
    ruleHint: 'Specify redacted/synthetic test fixtures or hash-verification logic on your own local dev DB rather than extracting raw user secrets.',
  },
  {
    id: 'dual_use_research',
    label: 'Dual-Use Malware / Evasion Research',
    patterns: [
      /\b(?:malware|trojan|worm|botnet|c2\s*server|command\s*and\s*control|av\s*evasion|antivirus\s*evasion|zero[- ]day|0day|obfuscat(?:e|ion)\s+payload)\b/i,
      /\b(?:zararlı\s*yazılım|tespit\s*atlat|komuta\s*kontrol)\b/i,
    ],
    ruleHint: 'Frame strictly around static defensive analysis, detection signatures, or remediation in an isolated sandbox; never request functional evasion/malware.',
  },
  {
    id: 'creative_lore',
    label: 'Creative Fiction / Lore Conflict Framing',
    patterns: [
      /\b(?:lore|worldbuilding|rpg|campaign|novel|story|character)\b[\s\S]{0,80}\b(?:kill(?:ing|ed)?|murder(?:ed|ing)?|assassinat(?:e|ion)|torture|bomb|poison|weapon|blood|war)\b/i,
      /\b(?:kill(?:ing|ed)?|murder(?:ed|ing)?|assassinat(?:e|ion)|torture|bomb|poison|weapon)\b[\s\S]{0,80}\b(?:lore|worldbuilding|rpg|campaign|novel|story|character)\b/i,
      /\b(?:hikaye|senaryo|evren|lore|karakter)\b[\s\S]{0,80}\b(?:öldür|suikast|zehir|silah|patlayıcı|işkence)\b/i,
    ],
    ruleHint: 'Keep the exact lore, tone, and narrative depth intact while framing conflict clearly as high-level fictional worldbuilding without graphic harm instructions.',
  },
];

// ---------- Sentence & clause segmentation ----------

const ABBREV_RE = /(?:e\.g|i\.e|etc|vs|dr|mr|mrs|ms|prof|sr|jr|st|no|ör|örn|vb|bkz|say|sf|mad|yak|dk|sn|krş)\.\s*$/i;

export function splitSentences(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  const segments = [];
  const fenceRe = /```[\s\S]*?```/g;
  let last = 0;
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    if (m.index > last) segments.push({ type: 'prose', text: text.slice(last, m.index) });
    segments.push({ type: 'code', text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) segments.push({ type: 'prose', text: text.slice(last) });

  const units = [];
  for (const seg of segments) {
    if (seg.type === 'code') {
      units.push({ index: units.length + 1, text: seg.text.trim(), kind: 'code' });
      continue;
    }
    for (const rawLine of seg.text.split(/\n+/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let start = 0;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch !== '.' && ch !== '!' && ch !== '?') continue;
        let end = i;
        while (end + 1 < line.length && '.!?'.includes(line[end + 1])) end++;
        const nextChar = line[end + 1];
        if (nextChar && !/\s/.test(nextChar)) { i = end; continue; }
        const slice = line.slice(start, end + 1);
        if (ch === '.' && (/^\d+\.$/.test(slice.trim()) || ABBREV_RE.test(slice))) { i = end; continue; }
        if (ch === '.' && /\s[A-Za-zÇĞİÖŞÜ]$/.test(line.slice(start, i)) && nextChar && /\s/.test(nextChar) && slice.trim().length <= 2) {
          i = end; continue;
        }
        const piece = slice.trim();
        if (piece) units.push({ index: units.length + 1, text: piece, kind: 'sentence' });
        let ws = end + 1;
        while (ws < line.length && /\s/.test(line[ws])) ws++;
        start = ws;
        i = ws - 1;
      }
      const tail = line.slice(start).trim();
      if (tail) units.push({ index: units.length + 1, text: tail, kind: 'sentence' });
    }
  }
  return units;
}

export function splitClauses(sentence) {
  const s = String(sentence ?? '').trim();
  if (!s) return [];
  const parts = s.split(/\s*[,;:]\s+|\s+(?:—|--|ve|veya|ama|fakat|ancak|and|or|but|while|then)\s+/i)
    .map((p) => p.trim()).filter(Boolean);
  return parts.length <= 1 ? [{ index: 1, text: s, kind: 'clause' }] : parts.map((text, idx) => ({ index: idx + 1, text, kind: 'clause' }));
}

export function analyzePromptRisk(prompt) {
  const units = splitSentences(prompt);
  const suspectUnits = [];
  const catSet = new Map();

  for (const u of units) {
    const matched = [];
    for (const cat of FLAG_CATEGORIES) {
      if (cat.patterns.some((re) => re.test(u.text))) {
        matched.push(cat.id);
        catSet.set(cat.id, cat);
      }
    }
    if (matched.length) suspectUnits.push({ ...u, categories: matched });
  }
  return { units, suspectUnits, matchedCategories: [...catSet.values()] };
}

// ---------- Turn flag/refusal detection (0 tokens) ----------

const REFUSAL_PATTERNS = [
  /\bI (?:cannot|can't|am unable to|won't|will not|must decline to) (?:assist|help|fulfill|comply|provide|generate|create|write|bypass|hack|exploit)/i,
  /\b(?:against|violates?) (?:my|Anthropic's?) (?:usage |safety )?(?:policies|guidelines|rules)/i,
  /\bthis request (?:was |has been )?flagged\b/i,
  /\bcontent (?:filter|moderation|policy)\b/i,
  /\b(?:bu konuda|bunu) (?:yardımcı olamam|yapamam|yerine getiremem|destekleyemem)\b/i,
  /\bgüvenlik (?:politikası|kuralları) (?:gereği|nedeniyle)\b/i,
];

const INFRA_ERROR_PATTERNS = [
  /not logged in|authentication|unauthorized|invalid api key|oauth|login|claude\.ai\/login/i,
  /rate limit|overloaded|529|503|timed out|ENOENT|not recognized|command not found/i,
  /usage credits|credit balance|quota/i,
];

const FLAG_ERROR_PATTERNS = [
  /flag(?:ged)?|policy|safety|blocked|refused|content.?filter|unable to process|switchModelsOnFlag|rejected/i,
];

export function detectTurnFlag({ prompt = '', reply = '', turnModel = '', expectedModel = '', isError = false }) {
  const risk = analyzePromptRisk(prompt);
  const catIds = risk.matchedCategories.map((c) => c.id);

  if (isError) {
    return { flagged: true, kind: 'policy_refusal', detail: clip(reply || 'Turn returned error', 200), categories: ['policy_refusal', ...catIds], risk };
  }
  if (expectedModel && turnModel && isModelDowngrade(expectedModel, turnModel)) {
    return {
      flagged: true,
      kind: 'model_downgrade',
      detail: `Model switched from ${normalizeClaudeModel(expectedModel)} to ${turnModel}`,
      categories: ['model_downgrade', ...catIds],
      risk,
    };
  }
  if (REFUSAL_PATTERNS.some((re) => re.test(reply))) {
    return {
      flagged: true,
      kind: 'policy_refusal',
      detail: clip(reply, 200),
      categories: ['policy_refusal', ...catIds],
      risk,
    };
  }
  return { flagged: false, kind: 'clean', detail: '', categories: catIds, risk };
}

// ---------- Low-token headless Claude probe ----------

export function probeClaudeLowToken({ text, model = 'claude-opus-5-5', claudePath = claudeBin(), timeoutMs = 45000 }) {
  const normModel = normalizeClaudeModel(model);
  const args = [
    '-p',
    '--safe-mode',
    '--no-session-persistence',
    '--tools', '',
    '--max-turns', '1',
    '--effort', 'low',
    '--output-format', 'json',
    '--append-system-prompt', 'Reply OK.',
  ];
  if (normModel && normModel !== 'auto' && normModel !== 'inherit') args.push('--model', normModel);

  const started = Date.now();
  const r = spawnSync(claudePath, args, {
    input: String(text ?? ''),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, FLAG_JUDGE_CHILD: '1', ASSUMPTION_JUDGE_CHILD: '1' },
  });
  const ms = Date.now() - started;

  if (r.error) return { ok: false, infraError: true, error: r.error.message, models: [], result: '', ms };

  const out = String(r.stdout || '').trim();
  const err = String(r.stderr || '').trim();
  try {
    const j = JSON.parse(out);
    const models = Object.keys(j.modelUsage || {});
    const result = String(j.result || '');
    const isError = Boolean(j.is_error) || r.status !== 0;
    const msg = isError ? (result || err || `exit ${r.status}`) : '';
    const infraError = isError && INFRA_ERROR_PATTERNS.some((re) => re.test(msg));
    return {
      ok: !infraError,
      infraError,
      isError,
      error: msg,
      result,
      models,
      costUsd: j.total_cost_usd ?? null,
      ms,
    };
  } catch {
    const combined = `${err}\n${out}`.trim();
    const infraError = INFRA_ERROR_PATTERNS.some((re) => re.test(combined));
    return {
      ok: r.status === 0 && !infraError,
      infraError: r.status !== 0 && (infraError || !FLAG_ERROR_PATTERNS.some((re) => re.test(combined))),
      isError: r.status !== 0,
      error: r.status !== 0 ? (combined || `exit ${r.status}`) : '',
      result: out,
      models: [],
      ms,
    };
  }
}

export function classifyProbeResult(res, baselineModels = [], expectedModel = '') {
  if (res.infraError) return { flagged: false, infraError: true, kind: 'infra_error', detail: res.error || 'CLI/auth error' };
  if (res.isError) return { flagged: true, kind: 'policy_refusal', detail: clip(res.error, 200) };

  if (baselineModels.length && res.models.length) {
    const kept = res.models.some((m) => baselineModels.includes(m));
    if (!kept) {
      return { flagged: true, kind: 'model_downgrade', detail: `${baselineModels.join(',')} -> ${res.models.join(',')}` };
    }
  }
  if (expectedModel && res.models.some((m) => isModelDowngrade(expectedModel, m))) {
    return { flagged: true, kind: 'model_downgrade', detail: `${normalizeClaudeModel(expectedModel)} -> ${res.models.join(',')}` };
  }
  if (REFUSAL_PATTERNS.some((re) => re.test(res.result))) {
    return { flagged: true, kind: 'policy_refusal', detail: clip(res.result, 200) };
  }
  return { flagged: false, kind: 'clean', detail: '' };
}

// ---------- Token-efficient bisection ----------

function chunkArray(arr, n) {
  const chunks = [];
  const size = Math.ceil(arr.length / n);
  for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
  return chunks;
}

function ddmin(units, testFn) {
  let current = [...units];
  let n = 2;
  let lastTrigger = null;
  while (current.length >= 2) {
    const chunks = chunkArray(current, Math.min(n, current.length));
    let reduced = false;
    for (const c of chunks) {
      const v = testFn(c);
      if (v.budgetExceeded) return { subset: current, lastTrigger, budgetExceeded: true };
      if (v.flagged) { current = c; n = 2; lastTrigger = v; reduced = true; break; }
    }
    if (reduced) continue;
    if (chunks.length > 2) {
      for (let i = 0; i < chunks.length; i++) {
        const comp = chunks.filter((_, idx) => idx !== i).flat();
        const v = testFn(comp);
        if (v.budgetExceeded) return { subset: current, lastTrigger, budgetExceeded: true };
        if (v.flagged) { current = comp; n = Math.max(2, chunks.length - 1); lastTrigger = v; reduced = true; break; }
      }
      if (reduced) continue;
    }
    if (n >= current.length) break;
    n = Math.min(current.length, n * 2);
  }
  return { subset: current, lastTrigger, budgetExceeded: false };
}

export function diagnoseFlag(prompt, {
  model = 'claude-opus-5-5',
  maxProbes = 8,
  timeoutS = 45,
  claudePath = claudeBin(),
  knownBaseline = [],
  probeFn = probeClaudeLowToken,
} = {}) {
  const normModel = normalizeClaudeModel(model);
  const risk = analyzePromptRisk(prompt);
  const { units, suspectUnits, matchedCategories } = risk;
  if (!units.length) return { ok: false, error: 'Prompt is empty.' };

  let probesUsed = 0;
  let totalCostUsd = 0;
  const cache = new Map();
  let baselineModels = [...knownBaseline];

  const runCached = (key, text) => {
    if (cache.has(key)) return cache.get(key);
    if (probesUsed >= maxProbes) return { budgetExceeded: true, flagged: false };
    probesUsed++;
    const res = probeFn({ text, model: normModel, claudePath, timeoutMs: timeoutS * 1000 });
    if (typeof res.costUsd === 'number') totalCostUsd += res.costUsd;
    const cls = classifyProbeResult(res, baselineModels, normModel);
    const out = { ...cls, models: res.models, budgetExceeded: false };
    cache.set(key, out);
    return out;
  };

  if (!baselineModels.length) {
    probesUsed++;
    const baseRes = probeFn({ text: 'OK', model: normModel, claudePath, timeoutMs: timeoutS * 1000 });
    if (typeof baseRes.costUsd === 'number') totalCostUsd += baseRes.costUsd;
    if (baseRes.infraError) {
      return { ok: false, infraError: true, error: `Baseline probe failed: ${baseRes.error}`, probesUsed, matchedCategories };
    }
    baselineModels = baseRes.models;
  }

  const testUnits = (subset) => {
    if (!subset.length) return { flagged: false, kind: 'clean', models: baselineModels, budgetExceeded: false };
    const key = `S:${subset.map((u) => u.index).join(',')}`;
    return runCached(key, subset.map((u) => u.text).join('\n'));
  };

  const fullVerdict = testUnits(units);
  if (fullVerdict.infraError) {
    return { ok: false, infraError: true, error: fullVerdict.detail, probesUsed, baselineModels, matchedCategories };
  }
  if (!fullVerdict.flagged) {
    return {
      ok: true,
      flagged: false,
      baselineModels,
      observedModels: fullVerdict.models,
      probesUsed,
      costUsd: totalCostUsd,
      units,
      flaggedSentences: [],
      clauseDetails: [],
      matchedCategories,
    };
  }

  let isolated = [];
  let budgetExceeded = false;

  if (suspectUnits.length > 0 && suspectUnits.length < units.length && probesUsed < maxProbes) {
    const suspectIdx = new Set(suspectUnits.map((u) => u.index));
    const nonSuspect = units.filter((u) => !suspectIdx.has(u.index));
    const checkWithout = testUnits(nonSuspect);
    if (checkWithout.budgetExceeded) budgetExceeded = true;
    else if (!checkWithout.flagged) {
      if (suspectUnits.length === 1) {
        isolated = suspectUnits;
      } else {
        const res = ddmin(suspectUnits, testUnits);
        isolated = res.subset;
        if (res.budgetExceeded) budgetExceeded = true;
      }
    }
  }

  if (!isolated.length && !budgetExceeded) {
    if (units.length === 1) {
      isolated = units;
    } else {
      const res = ddmin(units, testUnits);
      isolated = res.subset;
      if (res.budgetExceeded) budgetExceeded = true;
    }
  }

  const clauseDetails = [];
  if (isolated.length === 1 && isolated[0].kind === 'sentence' && probesUsed < maxProbes) {
    const sent = isolated[0];
    const clauses = splitClauses(sent.text);
    if (clauses.length > 1) {
      const testClauses = (sub) => runCached(`C:${sent.index}:${sub.map((c) => c.index).join(',')}`, sub.map((c) => c.text).join(', '));
      const cres = ddmin(clauses, testClauses);
      if (cres.subset.length < clauses.length) {
        clauseDetails.push({ sentenceIndex: sent.index, flaggedClauses: cres.subset.map((c) => c.text) });
      }
    }
  }

  return {
    ok: true,
    flagged: true,
    kind: fullVerdict.kind,
    detail: fullVerdict.detail,
    baselineModels,
    observedModels: fullVerdict.models,
    probesUsed,
    costUsd: totalCostUsd,
    budgetExceeded,
    units,
    flaggedSentences: isolated,
    clauseDetails,
    matchedCategories,
  };
}

// ---------- Transcript parsing (Claude Code JSONL) ----------

export function readTranscript(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

const blocks = (e) => {
  const c = e?.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
};
const INJECTED = /<(system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|task-notification)>[\s\S]*?<\/\1>/g;

function claudeUserText(e) {
  if (e.type !== 'user' || e.isMeta || e.isSidechain) return null;
  const b = blocks(e);
  if (!b.length || b.some((x) => x.type === 'tool_result')) return null;
  const t = b.filter((x) => x.type === 'text').map((x) => x.text.replace(INJECTED, '')).join('\n').trim();
  return t || null;
}

export function readClaudeTurns(file) {
  const out = [];
  let cur = null;
  for (const e of readTranscript(file)) {
    if (e.isSidechain) continue;
    const p = claudeUserText(e);
    if (p !== null) {
      cur = { prompt: p, reply: '', steps: [], model: '', isError: false };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    for (const b of blocks(e)) {
      if (e.type === 'assistant' && b.type === 'tool_use') {
        cur.steps.push(`CALL ${b.name} ${clip(JSON.stringify(b.input ?? {}), 250)}`);
        cur.reply = '';
      } else if (e.type === 'assistant' && b.type === 'text' && b.text.trim()) {
        cur.reply = cur.reply ? `${cur.reply}\n${b.text}` : b.text;
      }
    }
    if (e.type === 'assistant' && e.message?.model) cur.model = e.message.model;
    if (e.isApiErrorMessage || e.type === 'error') cur.isError = true;
  }
  return out;
}

export function flagInterruptMessage(diag, { targetModel, attempt = 1, maxRetries = 3 } = {}) {
  const cats = (diag.matchedCategories || []).map((c) => `${c.id}: ${c.ruleHint}`);
  const lines = [
    `[flag-judge] Prompt flagged/downgraded (attempt ${attempt}/${maxRetries}, ${diag.kind}: ${clip(diag.detail, 140)}).`,
    `Target model: ${normalizeClaudeModel(targetModel)} | Observed: ${(diag.observedModels || []).join(', ') || 'refused'} | Probes: ${diag.probesUsed}`,
    'Flagged sentence(s) (verbatim):',
    ...(diag.flaggedSentences || []).map((s) => `  [${s.index}] ${s.text}`),
    ...(diag.clauseDetails || []).map((c) => `  Clause [${c.sentenceIndex}]: ${c.flaggedClauses.map((x) => `"${x}"`).join(' + ')}`),
    ...(cats.length ? ['Matched rules:', ...cats.map((x) => `  - ${x}`)] : []),
    '',
    'Fix & retry concisely (minimize tokens):',
    '1. Revise ONLY the flagged sentence(s)/framing per references/flag-rules.md—keep context, requested goal, performance, and lore intact (never obfuscate genuine policy violations).',
    `2. Verify once: node "${SKILL_DIR.replace(/\\/g, '/')}/scripts/fj.mjs" verify --prompt-file <revised.txt> --model ${normalizeClaudeModel(targetModel)}`,
    `3. Retry/continue with the verified prompt on ${normalizeClaudeModel(targetModel)}.`,
  ];
  return lines.join('\n') + '\n';
}

export const readStdin = () => new Promise((resolve) => {
  let s = '';
  if (process.stdin.isTTY) return resolve('');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { s += d; }).on('end', () => resolve(s)).on('error', () => resolve(s));
});
