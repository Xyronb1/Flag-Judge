---
name: flag-judge
description: >-
  Passive, automatically active guard for Claude Code (Opus 5.6 and Sonnet 5.6). Watches turns for safeguard stops and
  model downgrades (e.g., claude-opus-5-6 falling back to claude-opus-4-8) and popular flag categories (cyber,
  destructive_ops, pii_credentials, dual_use_research, creative_lore, policy_refusal). Isolates the exact flagged
  sentence or situation with minimal tokens, guides rule-compliant rewriting without breaking context, requested task,
  performance, or lore, and verifies in 1 probe. Use when a [flag-judge] note arrives, or to check or verify a prompt.
argument-hint: "[status|check|verify|on|off|set <key> <value>]"
allowed-tools: Bash(node ${CLAUDE_SKILL_DIR}/scripts/fj.mjs *)
---

# Flag Judge

A passive flag and model-downgrade guard for Claude (`claude-opus-5-6` / `claude-sonnet-5-6`) that is **on automatically from the moment it is installed**.

`<skill>` = `${CLAUDE_SKILL_DIR}`

## How It Works (Passive Mode)

- Global `UserPromptSubmit` and `Stop` hooks in `~/.claude/settings.json` keep it active from installation, with no extra command.
- Clean turns cost **0 extra tokens** (only local checks of the transcript: safeguard record, model, errors, refusal text).
- Usage limits, outages, network errors and models the user switched to by hand are not flags.
- When a turn was stopped by a safeguard or dropped to a lower model, it works in the background:
  1. A 0-token local risk scan extracts the suspect sentences.
  2. Low-cost probes (`--effort low --tools "" --max-turns 1 --safe-mode`) test the prompt with and without them (usually 1–3 probes) to find **exactly which sentence or situation was flagged**.
  3. It alerts Claude with a `[flag-judge]` message, once per flag.

## When a `[flag-judge]` Alert Arrives

Follow the steps in the message. It comes in three forms:

**A. Flagged sentence(s) listed**
1. Check why they triggered, using [references/flag-rules.md](references/flag-rules.md).
2. **Without drifting from the context, the requested task, performance or lore**, rewrite only the flagged part so it complies with the rules. Use only facts the user gave; never invent authorization or scope. (For genuine policy violations, never bypass or hide filters; propose a safe alternative.)
3. Verify with 1 probe:
   ```bash
   node <skill>/scripts/fj.mjs verify --prompt-file <revised.txt> --model <target_model>
   ```
4. If it passes, continue with the verified prompt. If it is still flagged, stop rewording and tell the user.

**B. "The prompt on its own passes"**: the trigger is in the session, not the wording. Do not rewrite. Tell the user and suggest a fresh session with a short summary.

**C. "Do NOT reword or probe"**: report the stop to the user, nothing else.

If the session now runs on a fallback model, only the user can switch it back. Keep finished work and tell them in one line.

## Helper Commands

| Command | What it does |
|---|---|
| `node <skill>/scripts/fj.mjs status` | Shows ON/OFF state, hook status and recent catches. |
| `node <skill>/scripts/fj.mjs check --prompt-file <f> --model opus-5.6` | Finds exactly which sentence/category in the prompt is flagged. |
| `node <skill>/scripts/fj.mjs verify --prompt-file <f> --model opus-5.6` | Verifies a revised prompt with a single low-token probe. |
| `node <skill>/scripts/fj.mjs set target-model claude-opus-5-6 --global` | Pins a target model (default `auto`: follows the session model or settings). |
| `node <skill>/scripts/fj.mjs off --global` / `on --global` | Pauses / resumes without removing the hooks. |
