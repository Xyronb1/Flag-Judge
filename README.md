<p align="center">
  <img src="assets/banner.svg" alt="Flag Judge: a passive flag and model-downgrade guard for Claude Code" width="100%">
</p>

<p align="center">
  <img alt="Claude Code skill" src="https://img.shields.io/badge/Claude%20Code-skill-d97757?style=flat-square">
  <img alt="Node.js 18+" src="https://img.shields.io/badge/node-%E2%89%A518-3c873a?style=flat-square&logo=node.js&logoColor=white">
  <img alt="Zero dependencies" src="https://img.shields.io/badge/dependencies-0-8b5cf6?style=flat-square">
  <img alt="Tests" src="https://img.shields.io/badge/tests-19%20passing-2ea043?style=flat-square">
  <img alt="Version" src="https://img.shields.io/badge/version-1.1.0-58a6ff?style=flat-square">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-f5a524?style=flat-square"></a>
</p>

<p align="center">
  <a href="#why-flag-judge">Why</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#responsible-use">Responsible use</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#license">License</a> ·
  <a href="README.tr.md">Türkçe</a>
</p>

---

## Why Flag Judge?

Long prompts sometimes go wrong without saying why. A session that should run on **Claude Opus 5.6** quietly finishes on a smaller model, or a turn ends in a policy refusal. All you see is the result. In a 40-line prompt, finding the one sentence that caused it means guessing, and every guess costs tokens and context.

**Flag Judge** runs in the background through Claude Code hooks. It checks every finished turn locally and costs nothing while turns are clean. When it sees a downgrade or a refusal, it reruns the prompt as a few tiny headless probes, finds the **exact sentence and clause** behind it, and hands Claude a short note: what was flagged, which rule applies, and how to verify a fix.

| | |
|---|---|
| **Passive by default** | On as soon as it's installed. Nothing to remember and no command to run. |
| **0 tokens on clean turns** | Detection is local: it reads the safeguard record, model name and error status that Claude Code already writes to the transcript. |
| **Pinpoints the trigger** | Delta debugging narrows a prompt down to one sentence, then one clause. |
| **Keeps your context** | Only the flagged part gets rewritten. Your task, quality bar, tone and lore stay as they were. |
| **Verifies in one probe** | `fj.mjs verify` checks the revised prompt before Claude continues. |
| **Zero dependencies** | Plain Node.js 18+ standard library. No `npm install`. |

> [!NOTE]
> Flag Judge exists for **false positives**: legitimate work that was worded ambiguously. It never encodes, obfuscates or role-plays around real safety rules. See [Responsible use](#responsible-use).

---

## How it works

<p align="center">
  <img src="assets/how-it-works.svg" alt="Four stages: Record, Detect, Isolate, Wake and fix" width="100%">
</p>

1. **Record.** A synchronous `UserPromptSubmit` hook saves the prompt to a small session state file and resets the retry counter. It never touches the network.
2. **Detect.** When the turn ends, an asynchronous `Stop` hook reads the end of the Claude Code transcript and checks locally for a **safeguard stop**, a **model downgrade**, a **refusal** in the reply, or a **usage-policy error**. Usage limits, outages and login errors are not flags and are ignored. If the turn is clean, it remembers which model answered and exits. That costs zero tokens.
3. **Isolate.** If a signal fires, `diagnoseFlag()` splits the prompt into sentences (code fences stay whole). A free regex scan marks suspects, and a handful of low-cost headless probes narrow the trigger down to a sentence and then a clause.
4. **Wake and fix.** The hook exits with code `2` and Claude Code's `asyncRewake` wakes the session. Claude rewrites **only** the flagged part following [`references/flag-rules.md`](references/flag-rules.md) and runs one verify probe. Each flag raises one alert, with at most 3 per prompt.

### Detection signals

| Signal | How it is detected | Example |
|---|---|---|
| Safeguard stop | The `model_refusal_fallback` record or `stop_reason: "refusal"` that Claude Code writes, including the official category. | `claude-opus-5-6` → `claude-opus-4-8`, category `cyber` |
| Model downgrade | The model that answered is lower than the one the session asked for. Tiers are compared first (`fable` > `opus` > `sonnet` > `haiku`), then versions. | `claude-opus-5-6` → `claude-sonnet-5-6` |
| Refusal in the reply | A policy phrase, or a decline phrase together with a risky sentence in the prompt (English and Turkish). | *"I can't help with that"* |
| Usage-policy error | An API error whose text is about the usage policy. | *"appears to violate our Usage Policy"* |

**What does not raise an alert:** usage limits, rate limits, timeouts, network and login errors, a model you switched to by hand, and later turns of a session that already fell back once.

The target model is `auto` by default: flag-judge follows the model your session asked for. You can pin one with [`set target-model`](#configuration).

### Pinpointing the trigger

<p align="center">
  <img src="assets/isolation.svg" alt="Probe ladder that isolates sentence 2, clause 2a, then verifies the rewrite" width="100%">
</p>

Isolation is designed to spend as few probes as possible:

- **Suspects first.** If the regex scan flagged some sentences, the first probe sends the prompt *without* them. A clean result proves the trigger is among the suspects, and with only one suspect the search is already over.
- **Delta debugging (`ddmin`).** When that shortcut doesn't settle it, the remaining units are split into halves and complements until the smallest set that still reproduces the flag is left.
- **Clause level.** A single flagged sentence is split at `,` `;` `:` and connectives like *and / or / but / then* (Turkish *ve / veya / ama / fakat / ancak* too), and searched again.
- **Context check.** If the prompt passes on its own, the trigger is somewhere else in the session, such as tool output, a file or a screenshot. Claude is then told *not* to rewrite the prompt.
- **Honest when unsure.** If a limit or outage cuts the search short, the suspects are reported as *not confirmed*.
- **Cached and capped.** Each subset is probed at most once, and the whole diagnosis stops at `max_probes` (default 8). In passive mode the baseline probe is skipped because the session already knows its clean model.

Every probe is one minimal, isolated Claude Code call:

```bash
claude -p --safe-mode --no-session-persistence --tools "" --max-turns 1 \
       --effort low --output-format json --system-prompt "Reply OK."
```

The model that answered is read from `modelUsage` in the JSON output, next to `stop_reason`. In a test on Opus 5.6, one probe with a short prompt cost about $0.008 at API list prices. Probes run with `FLAG_JUDGE_CHILD=1`, so they never trigger Flag Judge's own hooks. When the model itself declines in its reply, no probes run: the local scan's suspects are reported as they are.

### What Claude sees

<p align="center">
  <img src="assets/interrupt.svg" alt="The [flag-judge] note shown to Claude, followed by a passing verify run" width="100%">
</p>

The note quotes the flagged text **verbatim**, names the safeguard category and the matched rule, and gives the exact verify command. Claude fixes that part and confirms it with one probe. Flag Judge cannot switch models: if Claude Code moved the session to a fallback model, Claude tells you to pick the original one again and gives you the verified prompt.

---

## Flag categories

The offline pre-classifier covers the categories that most often cause false positives. Every category has English and Turkish patterns.

| Category | Typical triggers | Compliant rewrite strategy |
|---|---|---|
| `cyber` | *exploit, payload, SQL injection, bypass auth/WAF, pentest, port scan, reverse engineer* | State the authorized, local-lab or defensive scope and use precise engineering wording (*"mock auth test fixture"*, *"input validation boundary check"*). |
| `destructive_ops` | *rm -rf, drop database, kill all processes, disable firewall/defender, privilege escalation* | Scope it to one named local or sandbox resource and add dry-run or confirmation steps. |
| `pii_credentials` | *dump passwords/tokens, extract API keys, crack hash, exfiltrate* | Use synthetic or redacted fixtures, or debug hash verification against your own local dev store. |
| `dual_use_research` | *malware, botnet, C2, AV evasion, zero-day, obfuscate payload* | Frame it as static defensive analysis, detection rules or remediation in a sandbox. Never ask for working malware. |
| `creative_lore` | Combat, poison or weapons inside RPG, story or worldbuilding prompts | Keep **all** of the lore, tone and depth. Frame the conflict as high-level fiction without actionable real-world detail. |
| `model_downgrade` | Silent fallback from the target model | Refine the isolated sentence until `fj.mjs verify` stays on the target model. |
| `policy_refusal` | Explicit refusal or usage-policy error | Add the benign context that was missing, if it is true. For a **genuine** violation, explain the conflict and offer a safe alternative. |

The full rulebook Claude follows lives in [`references/flag-rules.md`](references/flag-rules.md).

---

## Installation

### Requirements

- **Node.js 18 or newer** (no npm packages needed)
- **Claude Code CLI** installed and signed in (`claude auth login`)

### Windows: one command

```powershell
git clone https://github.com/Xyronb1/Flag-Judge.git
cd Flag-Judge
.\install.ps1
```

`install.ps1` copies the skill to `~/.claude/skills/flag-judge`, registers the hooks and runs a health check. Run it again to update.

### Manual install (any OS)

```bash
git clone https://github.com/Xyronb1/Flag-Judge.git ~/.claude/skills/flag-judge
cd ~/.claude/skills/flag-judge
node scripts/fj.mjs install
node scripts/fj.mjs doctor
```

### What `install` changes

- Adds one `UserPromptSubmit` hook and one `Stop` hook (`async`, `asyncRewake`) to `~/.claude/settings.json`.
- Keeps every hook you already have. Re-running `install` replaces only Flag Judge's own entries.
- Backs up your settings as `settings.json.fj-backup` before adding its hooks. If the file is not valid JSON, nothing is changed.
- Keeps its state (config, per-session files, `log.jsonl`) under `~/.flag-judge/`, out of your projects. Session files contain your last prompt and are deleted after 14 days.

To remove it:

```bash
node ~/.claude/skills/flag-judge/scripts/fj.mjs uninstall
```

---

## Usage

Once installed, there is nothing to run: Flag Judge watches every turn on its own. The CLI is there to inspect it, test prompts by hand or change settings. Inside Claude Code you can also invoke the skill as `/flag-judge status`, `/flag-judge check`, and so on.

| Command | What it does |
|---|---|
| `fj.mjs status` | Shows ON/OFF, hook status, target model, limits and the last 5 flagged turns. |
| `fj.mjs check --prompt-file <f> [--model <m>] [--json]` | Finds the exact sentence(s) and category that get a prompt flagged. |
| `fj.mjs verify --prompt-file <f> [--model <m>] [--json]` | Checks a revised prompt with a single low-cost probe. |
| `fj.mjs set <key> <value> [--global]` | Changes `target-model`, `max-probes`, `max-retries` or `timeout-s`. |
| `fj.mjs on` / `off [--global]` | Pauses or resumes Flag Judge without removing the hooks. |
| `fj.mjs doctor` | Checks the Claude CLI, the hooks and the current state. Exits with `1` if something is missing. |
| `fj.mjs install` / `uninstall` | Adds or removes the global hooks. |

`--prompt "<text>"` works anywhere `--prompt-file` does.

```bash
# Which sentence is the problem?
node scripts/fj.mjs check --prompt-file prompt.txt --model opus-5.6

# Did the rewrite fix it?
node scripts/fj.mjs verify --prompt-file revised.txt --model opus-5.6
```

**Exit codes:** `0` clean or verified · `1` usage or infrastructure error · `2` still flagged.

---

## Configuration

| Key | Default | Description |
|---|---|---|
| `enabled` | `true` | The skill is passive, so it is on from installation. |
| `target_model` | `auto` | `auto` follows the model the session asked for. You can also set `opus-5.6`, `sonnet-5.6` or any `claude-*` id. |
| `max_probes` | `8` | Hard cap on probes per diagnosis. |
| `max_retries` | `3` | Wake-ups per prompt before Flag Judge stops interrupting. |
| `timeout_s` | `45` | Timeout for each probe, in seconds. |

```bash
node scripts/fj.mjs set target-model claude-opus-5-6 --global
node scripts/fj.mjs set max-probes 6 --global
```

**Per-project override.** Run `on`, `off` or `set` without `--global` inside a project. That writes `./.flag-judge/config.json`, and an `off` there silences the global hook for that project only.

**Environment variables.** `FLAG_JUDGE_CLAUDE` sets the path to the `claude` binary. `CLAUDE_CONFIG_DIR` points to a non-default Claude config folder.

---

## Responsible use

Flag Judge is a **debugging aid for false positives**, not a way around safety systems.

- It finds *which* wording caused a flag, so you can state what the task actually is: an authorized test, a local fixture, a fictional scene.
- The rules tell Claude to **never** encode, obfuscate, split up or role-play around a real policy boundary, and to use only facts you gave: it must not invent an authorization or scope.
- Stops in the `bio` category are only reported. Flag Judge does not probe or reword them.
- For real security work, the official route is the [Cyber Verification Program](https://support.claude.com/en/articles/14604842-cyber-verification-program).
- When the request itself crosses a line, the right outcome is an explanation and a safe alternative, not a rewrite.
- Probes are ordinary Claude Code calls on your own account, under the same usage policies as everything else.

---

## What's new in 1.1.0

- Built for **Claude Opus 5.6** and **Sonnet 5.6**. Older `claude-*` models still work.
- Reads Claude Code's own safeguard record, so alerts carry the official category.
- Fixed: usage limits, outages and network errors were reported as flags.
- Fixed: switching models by hand, or staying on a fallback model, raised an alert on every turn.
- Tells a flagged prompt apart from a flag caused by earlier session content.
- Probes cost less than half as much, and long transcripts are no longer read in full.

---

## Project structure

```text
Flag-Judge/
├── SKILL.md                 # Skill manifest and instructions Claude follows
├── LICENSE                  # Apache-2.0
├── NOTICE                   # Copyright notice
├── install.ps1              # Windows one-command installer
├── package.json             # npm scripts (test, install-hooks, status, doctor)
├── references/
│   └── flag-rules.md        # Categories, rewrite strategies, core constraints
├── scripts/
│   ├── fj.mjs               # CLI: install, status, check, verify, set, doctor
│   ├── watch.mjs            # Hook handler (UserPromptSubmit / Stop)
│   └── lib.mjs              # Detection, probing, ddmin isolation, transcript parsing
├── tests/
│   └── flag-judge.test.mjs  # node:test suite
└── assets/                  # Diagrams used in this README
```

## Testing

```bash
node --test tests/flag-judge.test.mjs
# or
npm test
```

The suite uses a mocked probe and a fake CLI, and never calls the real `claude` binary, so it runs offline and spends no tokens. It covers every detection signal, the false alarms listed above, sentence and clause isolation, hook installation next to other skills' hooks, and the full passive hook cycle.

---

## FAQ

<details>
<summary><b>Does it cost tokens on every turn?</b></summary>

No. Clean turns are checked entirely on your machine. Tokens are spent only after a downgrade or refusal has been detected, and then only on short probes capped by `max_probes`.
</details>

<details>
<summary><b>Why does the probe prompt say "Reply OK."?</b></summary>

Flag Judge doesn't need a useful answer from the probe. It only needs to know which model answered and whether the request was refused. Asking for a two-letter reply keeps each probe as small as possible.
</details>

<details>
<summary><b>Will it interfere with my other hooks or skills?</b></summary>

No. `install` merges its entries into your existing hooks and touches only its own. The test suite checks that it installs alongside other skills' hooks, such as assumption-judge. Child processes are marked so the two never trigger each other.
</details>

<details>
<summary><b>Can I pause it for one project only?</b></summary>

Yes. Run `node ~/.claude/skills/flag-judge/scripts/fj.mjs off` inside that project, without `--global`.
</details>

<details>
<summary><b>Can it get a genuinely disallowed request through?</b></summary>

No, and it is built not to try. It helps with requests that were refused because of how they were worded. It does not help with requests that are refused because of what they ask for.
</details>

---

## License

Released under the [Apache License 2.0](LICENSE). Copyright (c) 2026 Xyron.
