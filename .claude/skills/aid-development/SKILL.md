---
name: aid-development
description: AID Phase 4 - Development phase. Use for implementing features, TDD practices, code reviews, transitioning from planning to QA.
---

# Development Phase Skill

## MANDATORY: Automated Pipeline After EVERY Task

**Iron Rule:** Task complete → Pipeline takes over → Loop until clean → Auto-advance to QA

When you finish implementing a task, the **dev-pipeline** activates automatically:

```
DEVELOP → CODE_REVIEW → [fix loop] → TDD → [fix loop] → TEST_REVIEW → [fix loop] → PHASE_GATE
```

### Pipeline Activation

1. Check if `.aid/pipeline/` exists — if not, init from `.claude/templates/pipeline/`
2. Set `pipeline_status: "running"`, `current_step: "CODE_REVIEW"`, `phase: 4`
3. Follow `.claude/skills/dev-pipeline/SKILL.md` for the full loop
4. Code reviews use an isolated **pipeline-review-agent** sub-agent (no session context)
5. On PASS through all steps → auto-advance to Phase 5

### Escalation

If any step hits max iterations, pipeline stops and escalates to the human. Don't try to force past it.

See: `.claude/skills/dev-pipeline/SKILL.md` for full pipeline spec.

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
