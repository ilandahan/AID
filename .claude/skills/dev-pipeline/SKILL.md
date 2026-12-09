---
name: dev-pipeline
description: Automated development pipeline. Self-driving loop of develop → review → fix → test → fix → review until clean, then auto-advance to QA. Activated automatically in Phase 4-5.
---

# Dev Pipeline Skill

## Overview

Automated quality loop that runs after task implementation. When a task is complete, the pipeline takes over: code review → fix → test → test review → fix → repeat until everything passes, then advances to QA.

**No manual invocation needed.** The pipeline activates automatically in Phase 4 and Phase 5.

## Iron Rule: Fix Everything

**On every PASS or FAIL, fix ALL issues — critical, major, AND minor. Apply every suggestion.** A PASS means no blocking issues, but minor issues still get fixed before advancing. Nothing gets skipped. Nothing gets deferred.

## Activation

When in Phase 4 (Development) or Phase 5 (QA & Ship):

1. Read `.aid/pipeline/state.json` — resume from `current_step` if running
2. Read `.aid/pipeline/config.json` — iteration limits and test commands
3. Follow the pipeline loop automatically
4. On escalation (max iterations hit), stop and present the issue to the human

## Pipeline State

State lives in `.aid/pipeline/state.json` (project-local, created by pipeline init):

```json
{
  "pipeline_status": "idle | running | escalated | certified",
  "current_step": "DEVELOP | CODE_REVIEW | FIX_CODE | TDD | FIX_TESTS | TEST_REVIEW | FIX_TEST_CODE | PHASE_GATE | API_TESTS | FIX_API_TESTS | E2E_TESTS | FIX_E2E_TESTS | CERTIFICATION | ESCALATED",
  "phase": 4 | 5,
  "iterations": { "code_review": 0, "test_fix": 0, "test_review": 0, "api_fix": 0, "e2e_fix": 0 },
  "last_review_result": null,
  "started_at": null,
  "last_updated": null
}
```

### State Rules

- After **every step**, update `state.json` with current step, counters, timestamp
- On session restart, if `pipeline_status` is `"running"`, resume from `current_step`
- Never restart the pipeline — always resume

## Config

`.aid/pipeline/config.json` (project-local):

```json
{
  "max_iterations": {
    "code_review": 3,
    "test_fix": 5,
    "test_review": 3,
    "api_fix": 5,
    "e2e_fix": 5
  },
  "test_commands": {
    "unit": "npm test",
    "integration": "npm test -- --testPathPattern=integration",
    "e2e": "npx playwright test",
    "coverage": "npm test -- --coverage"
  },
  "auto_advance_phase": true
}
```

Projects can override these values. The pipeline reads config at the start of each run.

---

## Phase 4 Pipeline: Development Loop

```
DEVELOP ──→ CODE_REVIEW ──→ [PASS?] ──→ TDD ──→ [PASS?] ──→ TEST_REVIEW ──→ [PASS?] ──→ PHASE_GATE
                │                         │                       │
              [FAIL]                    [FAIL]                  [FAIL]
                │                         │                       │
            FIX_CODE                 FIX_TESTS              FIX_TEST_CODE
                │                         │                       │
           ↩ CODE_REVIEW            ↩ TDD                   ↩ TEST_REVIEW
           (max 3)                  (max 5)                 (max 3)
```

### DEVELOP

Implement the feature/task per `.aid/context.json`. Write production code only — no tests yet.

→ Set `current_step: "CODE_REVIEW"`

### CODE_REVIEW

Spawn a **pipeline-review-agent** sub-agent for objective code review.

1. Run `git diff` to get changes
2. Read prompt template: `.claude/agents/pipeline-review-agent/prompts/code-review.md`
3. Fill `{{DIFF}}`, `{{TASK_CONTEXT}}`, `{{FILE_LIST}}` placeholders
4. Spawn: `subagent_type: "general-purpose"`, include filled prompt
5. Parse JSON response: `{ "verdict": "PASS"|"FAIL", "issues": [...] }`
6. Store result in `state.json` → `last_review_result`

**PASS** → Fix ALL minor issues and apply ALL suggestions from the review first, then `current_step: "TDD"`
**FAIL** → `current_step: "FIX_CODE"`

### FIX_CODE

Fix ALL issues from `last_review_result.issues` — critical, major, AND minor. Apply every suggestion. Increment `iterations.code_review`.

**Max reached** → ESCALATE
**Otherwise** → `current_step: "CODE_REVIEW"` (loop back)

### TDD

Write tests using Red-Green-Refactor:
1. **RED**: Write tests that should fail → run, confirm they fail
2. **GREEN**: Implementation makes them pass → run `npm test`
3. **REFACTOR**: Clean up, re-run

**All pass** → `current_step: "TEST_REVIEW"`
**Failures** → `current_step: "FIX_TESTS"`

### FIX_TESTS

Fix failing tests. Re-run. Increment `iterations.test_fix`.

**Max reached** → ESCALATE
**Pass** → `current_step: "TEST_REVIEW"`
**Fail** → stay at FIX_TESTS

### TEST_REVIEW

Spawn sub-agent to review tests AND implementation together.

1. Read prompt: `.claude/agents/pipeline-review-agent/prompts/test-review.md`
2. Fill `{{DIFF}}`, `{{TASK_CONTEXT}}`, `{{TEST_OUTPUT}}`
3. Spawn and parse verdict

**PASS** → Fix ALL minor issues and apply ALL suggestions first, then `current_step: "PHASE_GATE"`
**FAIL** → `current_step: "FIX_TEST_CODE"`, increment `iterations.test_review`

### FIX_TEST_CODE

Fix ALL issues from test review — critical, major, AND minor. Apply every suggestion. Re-run `npm test`.

**Max reached** → ESCALATE
**Otherwise** → `current_step: "TEST_REVIEW"` (loop back)

### PHASE_GATE

Phase 4 complete. If `config.auto_advance_phase` is true:
1. Update `.aid/state.json`: `current_phase: 5`, `phase_name: "QA & Ship"`
2. Update pipeline state: `phase: 5`, `current_step: "API_TESTS"`, reset Phase 5 counters
3. Log to `.aid/pipeline/logs/`

---

## Phase 5 Pipeline: QA Loop

```
API_TESTS ──→ [PASS?] ──→ E2E_TESTS ──→ [PASS?] ──→ CERTIFICATION
     │                         │
   [FAIL]                    [FAIL]
     │                         │
 FIX_API_TESTS           FIX_E2E_TESTS
     │                         │
 ↩ API_TESTS             ↩ E2E_TESTS
 (max 5)                 (max 5)
```

### API_TESTS

Run integration tests from config. If none exist, spawn sub-agent with `.claude/agents/pipeline-review-agent/prompts/api-test.md` to determine what's needed, write them, then run.

**PASS** → Fix ALL minor issues and apply ALL suggestions first, then `current_step: "E2E_TESTS"`
**FAIL** → `current_step: "FIX_API_TESTS"`

### FIX_API_TESTS

Fix ALL failures and apply every suggestion. Increment `iterations.api_fix`.

**Max** → ESCALATE | **Pass** → `current_step: "API_TESTS"` | **Fail** → loop

### E2E_TESTS

Run `npx playwright test`. If no E2E tests exist, spawn sub-agent with `.claude/agents/pipeline-review-agent/prompts/e2e-test.md` to plan and write them.

**PASS** → Fix ALL minor issues and apply ALL suggestions first, then `current_step: "CERTIFICATION"`
**FAIL** → `current_step: "FIX_E2E_TESTS"`

### FIX_E2E_TESTS

Fix ALL failures and apply every suggestion. Increment `iterations.e2e_fix`.

**Max** → ESCALATE | **Pass** → `current_step: "E2E_TESTS"` | **Fail** → loop

### CERTIFICATION

Final run — all tests (unit + integration + E2E), random order, with coverage.

1. Run all test commands from config
2. Generate report in `.aid/pipeline/logs/certification-YYYY-MM-DD.md`
3. If ALL pass: set `pipeline_status: "certified"`, report success
4. If any fail: route back to relevant fix step

---

## Escalation

When any step hits max iterations:

1. Set `pipeline_status: "escalated"`, `current_step: "ESCALATED"`
2. Write escalation log to `.aid/pipeline/logs/`
3. **Stop the pipeline**
4. Present to human: summary of failures, iteration count, options to `resume`, `override`, or `reset`
5. Wait for human decision

---

## Pipeline Init

If `.aid/pipeline/` doesn't exist in the project, create it on first Phase 4 entry:

```
.aid/pipeline/
├── state.json    # Copy from template
├── config.json   # Copy from template, project can customize
└── logs/         # Empty
```

Templates live at `.claude/templates/pipeline/`.

---

## Logging

Write to `.aid/pipeline/logs/`:
- `review-{step}-{timestamp}.md` — sub-agent results
- `escalation-{date}.md` — escalation reports
- `certification-{date}.md` — final reports

Logs are append-only during a run.
