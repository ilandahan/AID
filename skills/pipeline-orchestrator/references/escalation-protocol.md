# Escalation Protocol

What happens when a pipeline step hits its maximum iteration count.

---

## When Escalation Triggers

### Trigger 1: Max Iterations (unscored steps only)

Unscored steps (binary pass/fail from test execution) escalate on max iterations:

| Step | Counter | Default Max |
|------|---------|-------------|
| TDD (re-run) | test_fix | 5 |
| API_TESTS (re-run) | api_fix | 5 |
| E2E_TESTS (re-run) | e2e_fix | 5 |

Scored steps (CODE_REVIEW, VISUAL_QA, TEST_REVIEW) do NOT have max iterations — they iterate until the score threshold is met. Their only escalation trigger is cost (Trigger 2).

### Trigger 2: Cost Limit

The pipeline escalates when `cost.estimated_cost_usd >= config.cost_limits.max_per_run_usd`:

```
Pipeline Cost Limit Reached
Current cost: $XX.XX (limit: $YY.YY)
Step: [current_step] | Iterations used: code_review [N]/[max], test_fix [N]/[max], ...

Cost Breakdown:
  CODE_REVIEW (x2): $X.XX
  TEST_REVIEW (x1): $X.XX
  PHASE_GATE:       $X.XX

Options:
  1. ! node "${CLAUDE_PLUGIN_ROOT}/skills/pipeline-orchestrator/gate.mjs" --resolve "<what was decided>" — Continue with a new budget (the user runs it)
  2. /pipeline abort — Stop pipeline, save progress
```

A cost warning (non-blocking) is shown at `warn_at_usd`.

---

## Escalation Procedure

### Step 1: State Is Already Updated

`gate.mjs` did this when it returned ESCALATE (exit 2): `pipeline_status: "escalated"`, `current_step: "ESCALATED"`, and an open `.aid/pipeline/ESCALATION.json`. Do not write state yourself. With `enforce_order: true`, every `--step`/`--record` is refused (exit 2) until the user resolves. (A legacy project without `enforce_order` gets the ESCALATION.json and the Stop-hook block, but not the status fields or the refusal.)

### Step 2: Build Summary

Collect from `last_review_result`:
- Overall score and per-category scores
- All `action_required` items
- All issues with severity CRITICAL or MAJOR
- `biggest_gaps` and `score_justification`
- Iteration history for the failing step (scores across attempts)
- Cumulative cost from `cost.estimated_cost_usd`

### Step 3: Present to User

```
Pipeline Escalated
Step [STEP_NAME] failed after [N] iterations (max: [MAX]).
Cost so far: $X.XX / $Y.YY

Score Trend Across Attempts:
  Attempt 1: X.X/10 [security: X, quality: X, arch: X, docs: X]
  Attempt 2: X.X/10 [security: X, quality: X, arch: X, docs: X]
  Attempt 3: X.X/10 [security: X, quality: X, arch: X, docs: X]

Persistent Issues (not resolved across attempts):
[List of unresolved action_required items from last review]

Biggest Gaps: [from last review biggest_gaps]

You decide by running this line yourself (the agent never runs it):
  ! node "${CLAUDE_PLUGIN_ROOT}/skills/pipeline-orchestrator/gate.mjs" --resolve "<what was decided>"

Options (the note you pass):
  1. Resume — Try this step again
     Usage: "resume: [what changes]"
     Note: The gate logs a RESOLVED_RETRY row and resets this step's counter (a cost brake keeps it), so the step gets
     a fresh set of rounds

  2. Override — Continue past this step with documented justification
     Usage: "accept: [reason]" (the note must start with "accept")
     Note: The gate logs it in step_history as a RESOLVED_ACCEPT row with your justification

  3. Reset — Restart from a new DEVELOP (it resets the inner counters)
     Usage: "reset: [reason]"

  4. Abort — Stop the pipeline entirely
     Usage: "abort: [reason]" (the note must start with "abort")
     Note: The gate logs a RESOLVED_ABORT row and sets `pipeline_status: "aborted"`; the Stop hook
     no longer blocks on the run
```

### Step 4: Wait for User Decision

Do NOT proceed automatically. The pipeline is paused until the user responds.

---

## Handling User Responses

In every case the user's resolve closes the escalation. Never reset counters, set `pipeline_status` or `current_step`, or append to `step_history` yourself: the resolve's own gate row sets `pipeline_status` (`running` after resume, override or reset; `aborted` after abort).

### Resume

1. Return to the failing step (e.g., CODE_REVIEW) and run it through the gate again

### Override

1. The user's note starts with "accept"; the gate records a `RESOLVED_ACCEPT` row for the step
2. Advance to the NEXT step in the sequence
3. Display warning: "Step [X] overridden. Justification logged."

### Reset

1. Record a new `gate.mjs --record DEVELOP`; it resets the inner counters and restarts the chain

### Abort

1. The gate has set `pipeline_status: "aborted"` and refuses every step except a new `--record DEVELOP`, which starts a new run. Do not set `pipeline_status: "completed"`: only `gate.mjs --record CERTIFICATION --result PASS` writes it
2. Archive to `history.json` with abort flag

---

## Anti-Patterns

| Don't | Why |
|-------|-----|
| Auto-resume after escalation | Defeats the purpose of human oversight |
| Skip security CRITICAL issues | Never override security — fix them |
| Reset without reviewing issues | Same issues will recur |
| Abort without documenting why | Lose learning opportunity |

---

## Escalation Metrics

Track in `history.json` for improvement:
- Which steps escalate most frequently
- Average iterations before escalation
- Most common persistent issues
- Whether overrides correlate with production bugs
- Average cost per pipeline run
- Score trends: which categories consistently score lowest
- Cost per iteration (are later iterations cheaper as issues narrow?)
