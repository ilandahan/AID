---
name: aid-development
description: AID Phase 4 - Development phase. Use for implementing features, TDD practices, code reviews, transitioning from planning to QA.
---

# Development Phase Skill

## MANDATORY: QA Gate After EVERY Task

**Iron Rule:** Task complete → Spawn QA → Wait for result → PASS? Next task : Fix

```
Task(
  subagent_type="general-purpose",
  prompt="You are a QA Validator. Read .aid/qa/{TASK-ID}.yaml and review modified files. Return JSON with verdict: PASS or FAIL.",
  description="QA validation for {TASK-ID}"
)
```

- PASS → Proceed to next task
- FAIL → Fix issues in `action_required`, spawn QA again

---

## Phase Overview

**Purpose:** Implement solution with quality built-in through TDD.

**Entry:** Tech spec completed, architecture defined
**Exit:** All features implemented, tests passing, code reviewed

## Deliverables

1. **Production Code** - Clean, documented, follows standards
2. **Test Suite** - Unit, integration, E2E, >80% coverage
3. **Documentation** - Code docs, API docs, README updates

## TDD Workflow

RED (failing test) → GREEN (make pass) → REFACTOR (clean up) → REPEAT

| Phase | Rule |
|-------|------|
| RED | Test MUST fail first |
| GREEN | Minimal code to pass |
| REFACTOR | Tests still pass |

## Common Pitfalls

| Pitfall | Fix |
|---------|-----|
| Skipping TDD | Write tests first |
| Test-specific code | No `if is_test:` in prod |
| Over-mocking | <20% mocking |
| Happy path only | Test errors & edge cases |
| Weak assertions | Assert exact values |

## Code Quality

**Required:**
- [ ] Single responsibility functions
- [ ] DRY - no copy-paste
- [ ] Type hints on public functions
- [ ] Meaningful names
- [ ] Error handling

**Forbidden:**
- [ ] No `any` types
- [ ] No TODO/FIXME
- [ ] No commented-out code
- [ ] No test-specific branching

## Documentation Standards

**File-Level:**
```typescript
/**
 * @file UserService.ts
 * @description Purpose
 * @related ./UserRepository.ts
 */
```

**Function:**
```typescript
/**
 * Creates user account.
 * @param data - User input
 * @returns Created user
 * @throws {ValidationError} If email invalid
 */
```

### Watchlist — Pair Code With Same-PR Documentation (low confidence, 1 sample)

> Hypothesis awaiting more data before promotion.

- Add inline comments explaining non-obvious **WHY** at the function/block level.
- Write task-closure notes that record concrete implementation details (key files touched, decisions made, deviations from plan) rather than restating the task title.

*(Watchlist: 1 session; needs 2+ recurrences before promotion)*

## QA Gate Enforcement

### Per-Task Flow

1. Read Task + QA Criteria (`.aid/qa/{task-id}.yaml`)
2. Implement Task (TDD)
3. Signal Complete (TodoWrite)
4. **SPAWN QA SUB-AGENT** (mandatory)
5. Process QA Report → PASS: next task, FAIL: fix & retry

### QA Criteria Location

`.aid/qa/{task-id}.yaml`:
```yaml
criteria:
  must_achieve:    # What code MUST do
  must_not:        # What code must NEVER do
  not_included:    # Scope boundaries
  best_practices:  # Quality standards
```

### QA Sub-Agent Context (Isolated)

**Sees:** Epic goal, Story value, Acceptance criteria, Changed files
**Does NOT see:** Tech Spec, Architecture, Developer notes

### QA Gate Rules

| Rule | Enforcement |
|------|-------------|
| Hard block | Cannot proceed until PASS |
| Max 3 cycles | After 3 FAILs, escalate to human |
| Check all criteria | Reports ALL failures |
| No skipping | Mandatory for all tasks |

### When QA Fails

1. Read report at `.aid/qa/{task-id}-review-{N}.json`
2. Fix each issue in `action_required`
3. Re-spawn QA
4. Repeat until PASS or max cycles

---

## Team Mode — PM Sprint Management (MANDATORY for PM role)

**ALWAYS ask the user before starting PM sprint management**, whether invoked in PM role during Phase 4 or natural language (e.g., "plan the sprint", "review sprint outcomes").

Use the AskUserQuestion tool:
- Question: "Would you like to run PM specialist agents for sprint management?"
- Option 1: "Team of Agents (Recommended)" — 4 specialists: sprint planning, intent validation, scope guarding, sprint review
- Option 2: "Solo Mode" — single agent handles everything (faster, less rigorous)

### Agent Pipeline (Team Mode)

```
Sprint Planner ──► [🚪 PM APPROVES PLAN] ──► Intent Validator ──┐
                                              Scope Guardian   ───┤──► (debate) ──► Sprint Reviewer
                                                [Stage 2: parallel]                   [Stage 3]
```

| Step | Agent | Sub-Phase | When Triggered | Output |
|------|-------|-----------|----------------|--------|
| 1 | phase4-sprint-planner | 4a | Sprint start | Sprint Plan (JSON) with [SP-XXX] IDs |
| 🚪 | PM approves sprint plan | — | — | — |
| 2a | phase4-intent-validator | 4b | Per completed task | Intent Report (JSON) with [IV-XXX] IDs |
| 2b | phase4-scope-guardian | 4b | Per completed task | Scope Report (JSON) with [SG-XXX] IDs |
| 3 | phase4-sprint-reviewer | 4c | Sprint end | Sprint Review (JSON) with [SR-XXX] IDs |

### Spawning Details

All agents: `Task(subagent_type: "general-purpose", model: "opus")`

**Stage 1 — Sprint Planning** (at sprint start):
- Pass `{{TASK_BREAKDOWN}}`, `{{PRD_PRIORITIES}}`, `{{SPRINT_CAPACITY}}`, `{{PREVIOUS_SPRINT_OUTCOMES}}`
- Accounts for TDD overhead (~30%), review/QA (~20%), ceremonies (~10%)

**[🚪 HUMAN GATE]**: PM approves sprint plan before development begins.

**Stage 2 — Per-Task Validation** (after each task completes, run in parallel):
- Intent Validator: `{{PRD_EXCERPT}}`, `{{TASK_DESCRIPTION}}`, `{{MODIFIED_FILES}}`, `{{SPRINT_GOALS}}`, `{{ACCEPTANCE_CRITERIA}}`
- Scope Guardian: `{{PRD_EXCERPT}}`, `{{TASK_DESCRIPTION}}`, `{{MODIFIED_FILES}}`, `{{SPRINT_GOALS}}`, `{{SCOPE_IN}}`, `{{SCOPE_OUT}}`
- **Debate**: Cross-reference — "missing feature" (intent) vs "intentionally out-of-scope" (scope)

**Stage 3 — Sprint Review** (at sprint end):
- Pass `{{SPRINT_PLAN}}`, `{{COMPLETED_TASKS}}`, `{{REMAINING_TASKS}}`, `{{BLOCKERS}}`
- Sprint Reviewer output feeds next sprint's `{{PREVIOUS_SPRINT_OUTCOMES}}`

### Integration with Existing QA Gate

PM agents complement the existing per-task QA gate:
1. Developer completes task → existing QA validator checks quality
2. Intent Validator checks business intent alignment (new)
3. Scope Guardian checks scope boundaries (new)
4. All three must pass for task to be considered complete

---

## Phase Gate Checklist

- [ ] All features per spec
- [ ] All tests passing
- [ ] Edge cases tested
- [ ] Code reviewed
- [ ] No test-specific logic in prod
- [ ] Documentation updated
- [ ] **All tasks passed QA gate**

## Role Guidance

| Role | Focus |
|------|-------|
| PM | Clarifications, validate intent |
| Dev | TDD, implement to pass tests |
| QA | Review coverage, test scenarios |
| Tech Lead | Code review, standards |

## Handoff to QA

- Complete, tested code
- Test results + coverage
- Known issues (if any)
- Deployment instructions
