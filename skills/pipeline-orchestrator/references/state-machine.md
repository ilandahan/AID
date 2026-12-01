# Pipeline State Machine

Visual state diagram and transition rules for the automated development pipeline.

---

## Full State Diagram

Exact order (gate.mjs `ORDER`): DEVELOP → CODE_REVIEW → AR_DESIGN → TDD → AR_FUNCTION → VISUAL_QA → TEST_REVIEW → PHASE_GATE → AR_ACCEPTANCE → API_TESTS → E2E_TESTS → CERTIFICATION. Only VISUAL_QA and E2E_TESTS may be skipped, with `--reason`.

```
                            PHASE 4: DEVELOPMENT
  ┌──────────────────────────────────────────────────────────────────────────────┐
  │  DEVELOP -> CODE_REVIEW -> AR_DESIGN -> TDD -> AR_FUNCTION -> VISUAL_QA      │
  │          -> TEST_REVIEW -> PHASE_GATE   (AR_DESIGN / AR_FUNCTION: DONE, or   │
  │                                          ESCALATE when the run halted)       │
  │                 CODE_REVIEW            TDD          VISUAL_QA    TEST_REVIEW │
  │                        │              │             │               │        │
  │       ^                │              │             │               │        │
  │       │            [<9.5]          [FAIL]        [<7.0]          [<9.5]      │
  │       │                │              │             │               │        │
  │       │           ┌────┴────┐   ┌────┴─────┐ ┌────┴──────┐ ┌─────┴──────┐ │
  │       │           │FIX_CODE │   │FIX_TESTS │ │FIX_VISUAL │ │FIX_TEST_   │ │
  │       │           └────┬────┘   └────┬─────┘ └────┬──────┘ │   CODE     │ │
  │       │                │              │            │        └─────┬──────┘ │
  │       │                v              v            v              v        │
  │       │          CODE_REVIEW        TDD       VISUAL_QA    TEST_REVIEW    │
  │       │         (until ≥9.5)      (max 5)    (until ≥7.0)  (until ≥9.5)   │
  │       │                                                                   │
  │       │         ┌────────────┐                                            │
  │       +─[FAIL]──│ PHASE_GATE │                                            │
  │                 └─────┬──────┘                                            │
  │                     [PASS]                                                │
  └───────────────────────┼──────────────────────────────────────────────────┘
                          │
                    AR_ACCEPTANCE   (GAP -> back to DEVELOP)
                          │
                          v
                            PHASE 5: QA & SHIP
  ┌───────────────────────────────────────────────────────────────┐
  │                                                               │
  │  ┌───────────┐    ┌───────────┐    ┌───────────────┐         │
  │  │ API_TESTS │───>│ E2E_TESTS │───>│ CERTIFICATION │──> DONE │
  │  └─────┬─────┘    └─────┬─────┘    └───────────────┘         │
  │      [FAIL]           [FAIL]                                  │
  │        │                │                                     │
  │  ┌─────┴───────┐ ┌─────┴───────┐                             │
  │  │FIX_API_TESTS│ │FIX_E2E_TESTS│                             │
  │  └─────┬───────┘ └─────┬───────┘                             │
  │        v                v                                     │
  │    API_TESTS        E2E_TESTS                                 │
  │    (max 5)          (max 5)                                   │
  │                                                               │
  └───────────────────────────────────────────────────────────────┘
```

---

## Escalation Path

```
Any step hits max iterations
         │
         v
   ┌───────────┐
   │ ESCALATED │──> Present to user
   └───────────┘
         │
    ┌────┼────┐
    v    v    v
 resume  accept    reset
    │    │         │
    v    v         v
 [step]  [next]  DEVELOP
```

The gate writes ESCALATED. Only the user resolves it: `! node "${CLAUDE_PLUGIN_ROOT}/skills/pipeline-orchestrator/gate.mjs" --resolve "<what was decided>"` (show the line, never run it). A note starting with "accept" continues to [next]; reset means a new `gate.mjs --record DEVELOP`.

---

## State Values

### pipeline_status

| Value | Meaning |
|-------|---------|
| `idle` | Pipeline initialized but not started |
| `running` | Pipeline actively processing steps |
| `paused` | Pipeline paused (config issue, user request) |
| `escalated` | Step exceeded max iterations, waiting for user |
| `completed` | Pipeline finished successfully (CERTIFICATION passed); written only by `gate.mjs --record CERTIFICATION --result PASS` |
| `aborted` | The user stopped the run (a resolve note starting with "abort"); the next `--record DEVELOP` sets it back to `running` |

### current_step (Phase 4)

| Value | Entry Condition |
|-------|----------------|
| `DEVELOP` | Pipeline start OR PHASE_GATE fail OR AR_ACCEPTANCE gap |
| `CODE_REVIEW` | DEVELOP complete OR FIX_CODE complete |
| `FIX_CODE` | CODE_REVIEW fail |
| `AR_DESIGN` | CODE_REVIEW pass |
| `TDD` | AR_DESIGN done OR FIX_TESTS complete |
| `FIX_TESTS` | TDD fail (tests fail) |
| `AR_FUNCTION` | TDD pass (tests pass) |
| `VISUAL_QA` | AR_FUNCTION done OR FIX_VISUAL complete |
| `FIX_VISUAL` | VISUAL_QA fail |
| `TEST_REVIEW` | VISUAL_QA pass (or skipped) OR FIX_TEST_CODE complete |
| `FIX_TEST_CODE` | TEST_REVIEW fail |
| `PHASE_GATE` | TEST_REVIEW pass |

### current_step (Phase 5)

| Value | Entry Condition |
|-------|----------------|
| `AR_ACCEPTANCE` | PHASE_GATE pass |
| `API_TESTS` | AR_ACCEPTANCE pass OR FIX_API_TESTS complete |
| `FIX_API_TESTS` | API_TESTS fail |
| `E2E_TESTS` | API_TESTS pass OR FIX_E2E_TESTS complete |
| `FIX_E2E_TESTS` | E2E_TESTS fail |
| `CERTIFICATION` | E2E_TESTS pass (or skipped) and `gate.mjs --check-complete --before CERTIFICATION` clean |
| `ESCALATED` | Any step hits max iterations |

---

## Iteration Tracking

### Score-Driven Steps (iteration cap plus the cost limit)

| Step | Gate | Threshold | Escalation |
|------|------|-----------|------------|
| CODE_REVIEW | `scores.overall` | `config.thresholds.code_review_pass` (9.5) | `max_iterations.code_review`, or the cost limit |
| VISUAL_QA | `scores.overall` | `config.thresholds.visual_qa_pass` (7.0) | `max_iterations.visual_qa`, or the cost limit |
| TEST_REVIEW | `scores.overall` | `config.thresholds.test_review_pass` (9.5) | `max_iterations.test_review`, or the cost limit |

These steps iterate until the score threshold is met. `gate.mjs` escalates when the step's iteration cap is spent or the cost limit (`max_per_run_usd`) is hit.

### Counter-Driven Steps (max iterations — no score to converge toward)

| Counter | Incremented At | Max (Default) |
|---------|---------------|---------------|
| `test_fix` | Each `gate.mjs --record TDD --result FAIL` | 5 |
| `api_fix` | Each `gate.mjs --record API_TESTS --result FAIL` | 5 |
| `e2e_fix` | Each `gate.mjs --record E2E_TESTS --result FAIL` | 5 |

These steps have binary pass/fail (test execution), no numeric scores. Max iterations prevent infinite loops.

---

## Sub-Agent Mapping

| Step | Agent | What It Evaluates | Returns Scores | Uses Tools |
|------|-------|-------------------|---------------|------------|
| CODE_REVIEW | code-review-agent | Security, quality, docs, architecture | Yes (1-10 per category + overall) | No (text only) |
| VISUAL_QA | visual-qa-agent | Design quality, originality, craft, functionality | Yes (1-10 per category + overall + lighthouse) | Yes (Chrome DevTools MCP) |
| TEST_REVIEW | test-review-agent | Test quality, coverage, independence, mocks | Yes (1-10 per category + overall) | No (text only) |
| PHASE_GATE | qa-validator-agent | Business acceptance criteria (.aid/qa/*.yaml) | No (PASS/FAIL only) | No (text only) |

---

## State Schema (v2)

The `state.json` file tracks:

| Field | Purpose |
|-------|---------|
| `pipeline_status` | Current status (idle, running, paused, escalated, completed, aborted) |
| `current_phase` | 4 or 5 |
| `current_step` | Current step in the sequence |
| `current_task_id` | Task being worked on |
| `iterations` | Retry counters per step type |
| `cost` | Token counts and USD estimates per step and cumulative; written by `gate.mjs --step` (`--usage`, else the estimate marked `estimated`) |
| `step_summaries` | Compressed context summaries per completed step |
| `last_review_result` | `{step, result, overall, threshold, round, timestamp}` of the last scored review; written by `gate.mjs --step` |
| `step_history` | Ordered log of all step transitions with scores and timestamps; only rows stamped `recorded_by: "gate.mjs"` count, never append one by hand |

---

## References

| File | Purpose |
|------|---------|
| `escalation-protocol.md` | What happens when limits are hit |
| `load-bearing-assumptions.md` | What each step assumes about model capabilities |
