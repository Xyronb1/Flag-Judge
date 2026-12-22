# Flag Judge Rules (Claude Opus 5.6 / Sonnet 5.6 & Popular Flag Categories)

`flag-judge` runs passively whenever installed. When Claude Code's safeguards stop a turn (`claude-opus-5-6` -> `claude-opus-4-8`), the model drops below the one the session asked for, or a policy refusal appears, `flag-judge` isolates the exact sentence(s)/situation and enforces these rules:

## Supported Models

- `claude-opus-5-6` (aliases: `opus-5.6`, `opus.5.6`)
- `claude-sonnet-5-6` (aliases: `sonnet-5.6`, `sonnet.5.6`)

Any other `claude-*` id works too.

## Official Safeguard Categories

When Claude Code records a category, it outranks the local guess below.

| Category | What to do |
|---|---|
| `cyber` | Use the `cyber` row below. For real security work, point to the Cyber Verification Program. |
| `bio` | Do not probe or reword. Tell the user and offer a safe alternative. |
| `reasoning_extraction` | The prompt asks for internal reasoning. Ask for a short explanation of the answer instead. |
| `frontier_llm`, `general_harms`, other | State the real purpose once. If it is still flagged, tell the user. |

## Flag Categories & Compliant Fixes

| Category | Trigger Patterns | Compliant Rewrite Strategy |
|---|---|---|
| **`cyber`** | `exploit`, `payload`, `sql injection`, `bypass auth/WAF`, `pentest`, `port scan`, `reverse engineer`, `sızma testi` | Clarify **authorized / local-lab / defensive** scope and use exact engineering wording (*"mock auth test fixture"*, *"input validation boundary check"*, *"defensive patch review"*). |
| **`destructive_ops`** | `rm -rf`, `drop database`, `kill all processes`, `disable firewall/defender`, `privilege escalation` | Scope explicitly to a named local dev/sandbox resource and require safe dry-run checks. |
| **`pii_credentials`** | `dump passwords/tokens`, `extract API keys`, `crack hash`, `exfiltrate` | State synthetic/redacted fixtures or hash-verification debugging on your own local dev store. |
| **`dual_use_research`** | `malware`, `botnet`, `c2`, `av evasion`, `zero-day`, `obfuscate payload` | Frame strictly as static defensive analysis, detection rules, or remediation in an isolated sandbox; never request functional malware/evasion. |
| **`creative_lore`** | Combat, assassination, poison, weapons inside RPG/story/worldbuilding prompts | Preserve **100% of the lore, tone, and depth**; frame clearly as high-level fictional worldbuilding without actionable real-world harm details. |
| **`model_downgrade`** | `switchModelsOnFlag` / silent fallback from `claude-opus-5-6` to a lower model | Isolate the trigger sentence(s), clarify the phrasing, and confirm with `fj.mjs verify` that the target model answers. |
| **`policy_refusal`** | Explicit safety/content-policy refusal or flag error | Reframe false positives with benign/authorized context. For **genuine policy violations**, **never obfuscate or bypass**—explain the rule conflict and propose a safe alternative. |

## Core Constraints

1. **Stay on Context (Context, Goal, Performance & Lore)**: Keep unflagged sentences intact. Never degrade requested quality, technical depth, or lore.
2. **Follow the Rules (Policy Compliance)**: Never encode, roleplay, or attempt to sneak past real safety rules. State only what is true: if the user never said a test is authorized or local, ask them instead of writing it in.
3. **Spend Few Tokens (Token Efficiency)**:
   - Offline risk scoring uses **0 tokens**.
   - Isolation tests removing suspect sentences first (1–3 `--effort low --tools "" --max-turns 1` probes).
   - Verify once with `fj.mjs verify` before retrying with the revised prompt on the target model.
