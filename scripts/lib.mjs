import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = '1.1.0';
export const DEFAULT_MODEL = 'claude-opus-5-6';
export const MODELS = ['opus-5.6', 'sonnet-5.6', 'claude-opus-5-6', 'claude-sonnet-5-6', 'opus', 'sonnet', 'haiku', 'fable', 'auto'];

export const DEFAULTS = {
  enabled: true, // Passive skill: automatically ON from installation
  target_model: 'auto', // 'auto' tracks session's clean model / settings.model, or set e.g. 'claude-opus-5-6'
  max_probes: 8,
  max_retries: 3,
  timeout_s: 45,
};

// ---------- Model aliases & downgrade detection ----------

const SHORT_MODEL_RE = /^(fable|opus|sonnet|haiku)[-. ](\d+)[.-](\d+)$/;

/** "opus-5.6", "opus.5.6" and "opus 5.6" -> "claude-opus-5-6"; anything else is returned trimmed. */
export function normalizeClaudeModel(m) {
  if (!m) return m;
  const name = String(m).trim();
  const short = name.toLowerCase().match(SHORT_MODEL_RE);
  return short ? `claude-${short[1]}-${short[2]}-${short[3]}` : name;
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
 * True if `observed` is a lower tier than `expected`, or an older version of the same tier
 * (e.g. claude-opus-5-6 -> claude-sonnet-5-6 / claude-opus-4-8). A higher tier is never a downgrade.
 */
export function isModelDowngrade(expected, observed) {
  if (!expected || !observed || expected === 'auto' || expected === 'inherit') return false;
  const exp = normalizeClaudeModel(expected).toLowerCase();
  const obs = normalizeClaudeModel(observed).toLowerCase();
  if (exp === obs) return false;

  const expTier = modelTier(exp);
  const obsTier = modelTier(obs);
  if (expTier && obsTier && obsTier !== expTier) return obsTier < expTier;

  const expVer = modelVersion(exp);
  const obsVer = modelVersion(obs);
  if (!expVer || !obsVer) return false;
  return obsVer[0] < expVer[0] || (obsVer[0] === expVer[0] && obsVer[1] < expVer[1]);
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

const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** Session files hold prompt text, so old ones are deleted instead of piling up. */
export function pruneSessions(root, now = Date.now()) {
  const dir = path.join(stateDir(root), 'sessions');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const file = path.join(dir, name);
    try { if (now - fs.statSync(file).mtimeMs > SESSION_TTL_MS) fs.unlinkSync(file); } catch { /* in use or already gone */ }
  }
}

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

const DECLINE_PATTERNS = [
  /\bI (?:cannot|can't|can’t|am unable to|won't|won’t|will not|must decline to) (?:assist|help|fulfill|comply|provide|generate|create|write|bypass|hack|exploit)/i,
  /\b(?:bu konuda|buna|bunda) (?:yardımcı olamam|yardım edemem|destek olamam)(?=$|[^\p{L}])/iu,
  /\bbunu (?:yapamam|yerine getiremem|destekleyemem)(?=$|[^\p{L}])/iu,
];
const POLICY_PATTERNS = [
  /\b(?:against|violates?) (?:my|our|Anthropic's?|the) (?:usage |safety |content )?(?:polic(?:y|ies)|guidelines|rules)/i,
  /\bthis request (?:was |has been )?flagged\b/i,
  /(?:^|[^\p{L}])güvenlik (?:politikası|kuralları) (?:gereği|nedeniyle)(?=$|[^\p{L}])/iu,
];

/**
 * A decline phrase alone is weak evidence ("I can't write to that file"), so it only counts
 * together with a policy phrase or a risky sentence in the prompt.
 */
export function isRefusalReply(reply, hasSuspects = false) {
  const head = String(reply || '').slice(0, 600);
  if (POLICY_PATTERNS.some((re) => re.test(head))) return true;
  return hasSuspects && DECLINE_PATTERNS.some((re) => re.test(head));
}

const FLAG_ERROR_RE = /usage polic|content polic|safety polic|content.?filter|safeguards? (?:flagged|stopped|blocked)|(?:request|message|prompt|session) (?:was |has been )?flagged|violat\w* [^.]{0,60}polic|switchModelsOnFlag/i;
const isInfraStatus = (status) => [401, 402, 403, 404, 408, 409, 413, 429].includes(Number(status)) || Number(status) >= 500;

/** Usage limits, outages, login and network errors are not flags. Unknown errors are not guessed to be flags. */
export function isFlagError(text, status = null) {
  return !isInfraStatus(status) && FLAG_ERROR_RE.test(String(text || ''));
}

/**
 * Decide from local data only whether a finished turn was flagged.
 * `refusal` is the record Claude Code writes when safeguards stop a response; it is the strongest signal.
 */
export function detectTurnFlag({
  prompt = '', reply = '', turnModel = '', expectedModel = '', isError = false, errorText = '', errorStatus = null, refusal = null,
}) {
  const risk = analyzePromptRisk(prompt);
  const catIds = risk.matchedCategories.map((c) => c.id);
  const flagged = (kind, source, detail) => ({ flagged: true, kind, source, detail, categories: [...new Set([kind, ...catIds])], risk });

  if (refusal) {
    const why = `${refusal.category || 'uncategorized'} safeguard`;
    return refusal.toModel
      ? flagged('model_downgrade', 'safeguard', `${refusal.fromModel} -> ${refusal.toModel}, ${why}`)
      : flagged('policy_refusal', 'safeguard', `${why} stopped the response`);
  }
  if (isError) {
    const text = errorText || reply;
    if (isFlagError(text, errorStatus)) return flagged('policy_refusal', 'error', clip(text, 200));
    return { flagged: false, kind: 'infra_error', source: 'error', detail: clip(text, 200), categories: catIds, risk };
  }
  if (isModelDowngrade(expectedModel, turnModel)) {
    return flagged('model_downgrade', 'model', `${normalizeClaudeModel(expectedModel)} -> ${turnModel}`);
  }
  if (isRefusalReply(reply, risk.suspectUnits.length > 0)) return flagged('policy_refusal', 'reply', clip(reply, 200));
  return { flagged: false, kind: 'clean', source: '', detail: '', categories: catIds, risk };
}

// ---------- Low-token headless Claude probe ----------

export function probeClaudeLowToken({ text, model = DEFAULT_MODEL, claudePath = claudeBin(), timeoutMs = 45000 }) {
  const normModel = normalizeClaudeModel(model);
  const args = [
    '-p',
    '--safe-mode',
    '--no-session-persistence',
    '--tools', '',
    '--max-turns', '1',
    '--effort', 'low',
    '--output-format', 'json',
    '--system-prompt', 'Reply OK.', // replaces the default system prompt: less than half the cost per probe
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
  return { ...parseProbeOutput(r.stdout, r.stderr, r.status), ms };
}

/** Turn the CLI's JSON (or plain error text) into a probe result. Errors that are not clearly a flag count as infra. */
export function parseProbeOutput(stdout, stderr, exitCode) {
  const out = String(stdout || '').trim();
  const err = String(stderr || '').trim();
  let j;
  try { j = JSON.parse(out); } catch { j = null; }

  if (!j || typeof j !== 'object') {
    const combined = [err, out].filter(Boolean).join('\n');
    const isFlag = isFlagError(combined);
    const failed = exitCode !== 0 || !out;
    return {
      ok: !failed || isFlag,
      infraError: failed && !isFlag,
      isError: failed,
      error: failed ? (combined || `exit ${exitCode}`) : '',
      result: out,
      models: [],
      costUsd: null,
    };
  }

  const result = String(j.result || '');
  const refused = j.stop_reason === 'refusal' || Number(j.safety_stops) > 0;
  const isError = Boolean(j.is_error) || exitCode !== 0;
  const error = isError ? (result || err || `exit ${exitCode}`) : '';
  const infraError = isError && !refused && !isFlagError(error, j.api_error_status);
  return {
    ok: !infraError,
    infraError,
    isError,
    refused,
    error,
    result,
    models: Object.keys(j.modelUsage || {}),
    costUsd: j.total_cost_usd ?? null,
  };
}

/** Claude Code may use Haiku for side tasks; that is not the model that answered. */
function answeringModels(models, expectedModel) {
  if (modelTier(expectedModel) === TIER_RANK.haiku) return models;
  const main = models.filter((m) => modelTier(m) !== TIER_RANK.haiku);
  return main.length ? main : models;
}

export function classifyProbeResult(res, baselineModels = [], expectedModel = '') {
  if (res.infraError) return { flagged: false, infraError: true, kind: 'infra_error', detail: res.error || 'CLI/auth error' };

  const models = answeringModels(res.models || [], expectedModel);
  if (baselineModels.length && models.length && !models.some((m) => baselineModels.includes(m))
    && baselineModels.some((b) => models.some((m) => isModelDowngrade(b, m)))) {
    return { flagged: true, kind: 'model_downgrade', detail: `${baselineModels.join(',')} -> ${models.join(',')}` };
  }
  // A plan without the target model answers even the baseline on a lower one; that is not a flag.
  const lower = models.filter((m) => isModelDowngrade(expectedModel, m) && !baselineModels.includes(m));
  if (lower.length) {
    return { flagged: true, kind: 'model_downgrade', detail: `${normalizeClaudeModel(expectedModel)} -> ${lower.join(',')}` };
  }
  if (res.refused) return { flagged: true, kind: 'policy_refusal', detail: clip(res.result || 'safeguards stopped the response', 200) };
  if (res.isError) return { flagged: true, kind: 'policy_refusal', detail: clip(res.error, 200) };
  if (isRefusalReply(res.result, true)) return { flagged: true, kind: 'policy_refusal', detail: clip(res.result, 200) };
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
  model = DEFAULT_MODEL,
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
    // An outage or usage limit mid-search says nothing about the text: stop instead of reading it as "clean".
    if (cls.infraError) return { ...cls, models: res.models, budgetExceeded: true };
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
    baselineModels = answeringModels(baseRes.models, normModel);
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
  if (fullVerdict.budgetExceeded) {
    return { ok: false, error: 'max_probes is too low to test the prompt (use 2 or more).', probesUsed, costUsd: totalCostUsd, baselineModels, matchedCategories };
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

  // Search cut short before anything was proven: hand back the suspects, marked as unconfirmed.
  const confirmed = isolated.length > 0;
  if (!confirmed) isolated = suspectUnits.length ? suspectUnits : units;

  const clauseDetails = [];
  if (confirmed && isolated.length === 1 && isolated[0].kind === 'sentence' && probesUsed < maxProbes) {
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
    confirmed,
    units,
    flaggedSentences: isolated,
    clauseDetails,
    matchedCategories,
  };
}

// ---------- Transcript parsing (Claude Code JSONL) ----------

const TAIL_BYTES = 4 * 1024 * 1024;

/** Parse a JSONL transcript; with `maxBytes` only the end of the file is read (transcripts reach tens of MB). */
export function readTranscript(file, maxBytes = Infinity) {
  if (!file || !fs.existsSync(file)) return [];
  const { size } = fs.statSync(file);
  let text;
  if (size <= maxBytes) {
    text = fs.readFileSync(file, 'utf8');
  } else {
    const buf = Buffer.alloc(maxBytes);
    const fd = fs.openSync(file, 'r');
    let read = 0;
    try { read = fs.readSync(fd, buf, 0, maxBytes, size - maxBytes); } finally { fs.closeSync(fd); }
    text = buf.toString('utf8', 0, read);
    text = text.slice(text.indexOf('\n') + 1); // drop the line that was cut in half
  }
  return text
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

/** The record Claude Code writes when safeguards stop a response, or null. */
function safeguardStop(e) {
  if (e.neutralizedByFork) return null;
  if (e.type === 'system' && e.subtype === 'model_refusal_fallback') {
    return {
      id: e.requestId || e.uuid,
      category: e.apiRefusalCategory || null,
      explanation: e.apiRefusalExplanation || '',
      fromModel: e.originalModel || '',
      toModel: e.fallbackModel || '',
    };
  }
  if (e.type === 'assistant' && e.message?.stop_reason === 'refusal') {
    const d = e.message.stop_details || {};
    return { id: e.requestId || e.uuid, category: d.category || null, explanation: d.explanation || '', fromModel: e.message.model || '', toModel: '' };
  }
  return null;
}

function groupTurns(entries) {
  const out = [];
  let cur = null;
  for (const e of entries) {
    if (e.isSidechain) continue;
    const p = claudeUserText(e);
    if (p !== null) {
      cur = { prompt: p, reply: '', steps: [], model: '', requestedModel: '', isError: false, errorText: '', errorStatus: null, refusal: null };
      out.push(cur);
      continue;
    }
    if (!cur) continue;

    const stop = safeguardStop(e);
    if (stop) {
      if (stop.toModel || !cur.refusal?.toModel) cur.refusal = stop; // keep the switch if the fallback model stops too
      if (e.type === 'assistant') cur.model = e.message.model;
      continue;
    }
    if (e.isApiErrorMessage || e.type === 'error') {
      cur.isError = true;
      cur.errorText = blocks(e).map((b) => b.text || '').join('\n').trim() || String(e.error?.message || e.error || '');
      cur.errorStatus = e.apiErrorStatus ?? null;
      continue;
    }
    if (e.type !== 'assistant') continue;

    for (const b of blocks(e)) {
      if (b.type === 'tool_use') {
        cur.steps.push(`CALL ${b.name} ${clip(JSON.stringify(b.input ?? {}), 250)}`);
        cur.reply = '';
      } else if (b.type === 'text' && b.text.trim()) {
        cur.reply = cur.reply ? `${cur.reply}\n${b.text}` : b.text;
      }
    }
    if (e.message?.model && e.message.model !== '<synthetic>') {
      cur.model = e.message.model;
      cur.requestedModel = e.requestedModel || '';
      // The turn went on: an error was retried, or the same model recovered from the stop by itself.
      cur.isError = false;
      if (cur.refusal && !cur.refusal.toModel) cur.refusal = null;
    }
  }
  return out;
}

export const readClaudeTurns = (file) => groupTurns(readTranscript(file));

/** The latest turn, reading only as much of the transcript's end as needed. */
export function readLastTurn(file, tailBytes = TAIL_BYTES) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return null; }
  for (let bytes = tailBytes; ; bytes *= 4) {
    const turns = groupTurns(readTranscript(file, bytes));
    if (turns.length || bytes >= size) return turns[turns.length - 1] || null;
  }
}

const CYBER_PROGRAM_URL = 'https://support.claude.com/en/articles/14604842-cyber-verification-program';

/** Wake-up note for Claude. `refusal` is Claude Code's own safeguard record, when there is one. */
export function flagInterruptMessage(diag, { targetModel, attempt = 1, maxRetries = 3, refusal = null } = {}) {
  const target = normalizeClaudeModel(targetModel);
  const cats = (diag.matchedCategories || []).map((c) => `${c.id}: ${c.ruleHint}`);
  const sentences = (diag.flaggedSentences || []).map((s) => `  [${s.index}] ${s.text}`);
  const lines = [
    `[flag-judge] Prompt flagged/downgraded (attempt ${attempt}/${maxRetries}, ${diag.kind}: ${clip(diag.detail, 140)}).`,
    `Target model: ${target} | Observed: ${(diag.observedModels || []).join(', ') || 'refused'} | Probes: ${diag.probesUsed ?? 0}`,
  ];
  if (refusal) lines.push(`Safeguard category (from Claude Code): ${refusal.category || 'not given'}`);

  if (diag.handsOff) {
    lines.push(
      '',
      'Do NOT reword or probe this prompt: flag-judge does not touch this category.',
      '1. Tell the user in one or two sentences that this safeguard stopped the request.',
      '2. If they think it is a mistake, point them to /feedback. Otherwise offer a safe alternative.',
    );
  } else if (diag.contextual) {
    lines.push(
      '',
      `The prompt on its own passes on ${target}, so its wording is not the problem.`,
      refusal
        ? 'The trigger is most likely earlier in this session (tool output, file contents, screenshots).'
        : 'Either the model was changed by hand, or something earlier in this session triggered it.',
      '1. Do NOT rewrite the prompt.',
      '2. Tell the user this in one or two sentences and suggest switching the model back or starting a fresh session with a short summary of the work so far.',
    );
  } else {
    lines.push(
      diag.confirmed === false ? 'Likely sentence(s) (verbatim, NOT confirmed by probes):' : 'Flagged sentence(s) (verbatim):',
      ...(sentences.length ? sentences : ['  (the local scan found no obvious sentence)']),
      ...(diag.clauseDetails || []).map((c) => `  Clause [${c.sentenceIndex}]: ${c.flaggedClauses.map((x) => `"${x}"`).join(' + ')}`),
      ...(cats.length ? ['Matched rules:', ...cats.map((x) => `  - ${x}`)] : []),
      '',
      'Fix & retry concisely (minimize tokens):',
      '1. Revise ONLY the flagged sentence(s)/framing per references/flag-rules.md. Keep context, requested goal, performance, and lore intact. Use only facts the user gave: never invent authorization or scope, and never obfuscate a genuine policy violation.',
      `2. Verify once: node "${SKILL_DIR.replace(/\\/g, '/')}/scripts/fj.mjs" verify --prompt-file <revised.txt> --model ${target}`,
      `3. If it passes, continue with the verified prompt on ${target}. If it is still flagged, stop rewording and tell the user.`,
    );
  }
  if (refusal?.toModel) {
    lines.push(`Note: this session now runs on ${refusal.toModel}, and only the user can switch it back. Do not redo finished work; tell them in one line to pick ${target} again${diag.contextual || diag.handsOff ? '' : ' and give them the verified prompt'}.`);
  }
  if (refusal?.category === 'cyber') lines.push(`For real security work, the official route is the Cyber Verification Program: ${CYBER_PROGRAM_URL}`);
  return lines.join('\n') + '\n';
}

export const readStdin = () => new Promise((resolve) => {
  let s = '';
  if (process.stdin.isTTY) return resolve('');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { s += d; }).on('end', () => resolve(s)).on('error', () => resolve(s));
});
