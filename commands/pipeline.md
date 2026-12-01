---
description: "Start or resume the automated development pipeline for the current task"
---

# /pipeline — Start Automated Development Pipeline

Initialize and start the automated development pipeline for the current task. The pipeline enforces a deterministic sequence: DEVELOP > CODE_REVIEW > AR_DESIGN > TDD > AR_FUNCTION > VISUAL_QA > TEST_REVIEW > PHASE_GATE > AR_ACCEPTANCE > API_TESTS > E2E_TESTS > CERTIFICATION. Only VISUAL_QA and E2E_TESTS may be skipped (`--reason` required).

## Prerequisites

- Current phase must be 4 (Development) or 5 (QA & Ship)
- A task must be active in `.aid/context.json`

## Behavior

1. **Check prerequisites** — verify phase and task context
2. **Load config** — read `.aid/pipeline/config.json` (create with defaults if missing)
3. **Check existing state** — if pipeline already running, offer resume/restart
4. **Initialize state** — start the task with `gate.mjs --record DEVELOP --task <task_id>`, before any code is written. Pass `--session` only with the id the plan-execution hook gives; otherwise omit it (a wrong id makes the Stop hook treat the run as another session's, which, with `enforce_order: true`, skips the order check until this session writes source outside `.aid/`; without `enforce_order` another session's run is always exempt). `--record DEVELOP --task <id>` without `--session` clears the stored id, so a resumed task is then checked only once a session writes source outside `.aid/` (a read-only session is not blocked, unless its writes cannot be read: no Python, an unreadable transcript, or no session id in the Stop payload; see the skill's Known limits 14-15). The gate sets `current_task_id`, `session_id`, `pipeline_status: "running"` and fresh counters (also for a second task). From then on `gate.mjs` writes every field
5. **Start pipeline** — begin executing the state machine

## Sub-Commands

| Command | Action |
|---------|--------|
| `/pipeline` | Start or resume pipeline |
| `/pipeline resume` | Resume after the user resolves the escalation (`! node ".../gate.mjs" --resolve "..."`, shown to the user, never run by the agent) |
| `/pipeline override [reason]` | Continue past the escalated step: the user runs the `! node ".../gate.mjs" --resolve "accept: <reason>"` line (shown to the user, never run by the agent) |
| `/pipeline reset` | Restart from DEVELOP: `gate.mjs --record DEVELOP` resets code_review, test_fix, test_review and ar_design; api_fix, e2e_fix, phase_gate_reexamine and visual_qa are kept |
| `/pipeline abort` | Stop pipeline entirely: the user resolves with a note starting with "abort" (status becomes `aborted`) |

## What Happens

The pipeline drives automated code review and test validation through sub-agents:

- **code-review-agent** reviews changed code for security, quality, docs, architecture
- **test-review-agent** reviews tests for assertion strength, coverage, independence
- **qa-validator-agent** validates acceptance criteria from `.aid/qa/` files

Each gate has max retry iterations. If exceeded, the pipeline escalates to you for a decision.

## Configuration

Edit `.aid/pipeline/config.json` to customize:
- Max iterations per step
- Test commands (unit, integration, e2e, cucumber)
- Quality thresholds (review pass score, coverage %)

## Load Skills

Load the pipeline-orchestrator skill from `skills/pipeline-orchestrator/SKILL.md`.
