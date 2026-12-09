---
name: aid-qa-ship
description: AID Phase 5 - QA and Release. Use for validating implementations, acceptance tests, preparing releases, deployment, operational readiness.
---

# QA & Ship Phase Skill

## Phase Overview

Purpose: Validate implementation meets requirements, ensure production readiness, ship with confidence.

Entry: Development complete, tests passing, code reviewed
Exit: Acceptance criteria verified, no blockers, deployed, stakeholders informed

## Deliverables

1. Test Results - All acceptance criteria covered
2. Release Certification - Checklist, stakeholder approvals
3. Release Notes - User-facing changelog
4. Deployment - Verified, monitoring active

## QA Testing Checklist

### Functional
- [ ] All user stories verified
- [ ] All acceptance criteria tested
- [ ] Edge cases covered
- [ ] Error handling tested
- [ ] Cross-browser/device (if applicable)

### Non-Functional
- [ ] Performance meets requirements
- [ ] Security scan passed
- [ ] Accessibility checked
- [ ] Load testing (if applicable)

### Integration
- [ ] All integrations verified
- [ ] API contracts honored
- [ ] Data flows end-to-end

### Test Code Quality (REQUIRED)
- [ ] Tests organized in correct directories (unit/integration/e2e)
- [ ] No hardcoded credentials in test code
- [ ] No secrets in README or documentation
- [ ] Tests run successfully in random order (`--randomize`)
- [ ] ALL existing tests still pass (no regressions)
- [ ] Assertions check specific values (not just existence)
- [ ] Tests verified to fail when code is broken

## Test Verification Steps

Before marking QA complete, MUST verify:

### 1. Run All Tests
```bash
npm test
# All tests must pass
# No skipped tests without documented reason
```

### 2. Run in Random Order
```bash
jest --randomize
# OR
vitest --sequence.shuffle
# All tests must pass
```

### 3. Check for Credentials
```bash
# Search for hardcoded secrets
grep -rn "password.*=.*['\"]" tests/
grep -rn "sk_live\|pk_live\|AKIA" tests/
# Should return no matches
```

### 4. Verify Assertions (Mutation Test)
1. Comment out a key line of code being tested
2. Run the related test
3. Test MUST fail
4. Restore code and verify test passes

### 5. Regression Check
- Compare test count before vs after changes
- Same or more tests should pass

## Release Process

### Pre-Release
1. Complete QA checklist
2. Stakeholder sign-off
3. Prepare release notes
4. Verify rollback procedure
5. Schedule deployment

### Deployment
1. Deploy to staging
2. Run smoke tests
3. Deploy to production
4. Verify production smoke
5. Enable monitoring

### Post-Release
1. Monitor errors & performance
2. Gather user feedback
3. Address critical issues
4. Document lessons learned
5. Close project artifacts

## Phase Gate Checklist

### Test Quality Gates (MUST PASS)
- [ ] All tests pass (`npm test` returns 0 failures)
- [ ] Tests pass in random order (`--randomize` flag)
- [ ] No hardcoded credentials in test code
- [ ] ALL existing tests still pass (no regressions)
- [ ] Tests verified to catch bugs (mutation test)

### Acceptance & Quality
- [ ] All acceptance criteria verified
- [ ] No blocking bugs
- [ ] Performance validated
- [ ] Security review completed

### Release Readiness
- [ ] Rollback plan documented
- [ ] Monitoring configured
- [ ] Release notes prepared
- [ ] Stakeholder approval
- [ ] Deployment instructions verified

## Release Notes Template

```markdown
# Release Notes - [Feature]
**Date**: YYYY-MM-DD
**Version**: X.Y.Z

## What's New
- [Feature]: [Description]

## Improvements
- [Improvement]

## Bug Fixes
- [Fix]: [What was fixed]

## Known Issues
- [Issue]: [Workaround]
```

## Team Mode — PM Acceptance & Release (MANDATORY for PM role)

**ALWAYS ask the user before starting PM acceptance/release work**, whether invoked in PM role during Phase 5 or natural language (e.g., "validate acceptance", "certify release", "run retrospective").

Use the AskUserQuestion tool:
- Question: "Would you like to run PM specialist agents for acceptance testing and release?"
- Option 1: "Team of Agents (Recommended)" — 4 specialists: UAT coordination, acceptance validation, release certification, retrospective
- Option 2: "Solo Mode" — single agent handles everything (faster, less rigorous)

### Agent Pipeline (Team Mode)

```
UAT Coordinator ──► Acceptance Validator ──► Release Certifier ──► [═══ DEPLOY ═══] ──► Release Retrospective
   [Stage 1]          [Stage 2]               [Stage 3]                                    [Stage 4]
```

| Step | Agent | Sub-Phase | Input | Output |
|------|-------|-----------|-------|--------|
| 1 | phase5-uat-coordinator | 5a | PRD + user stories + original problem | UAT Plan (JSON) with [UAT-XXX] IDs |
| 2 | phase5-acceptance-validator | 5b | UAT plan + test results + ACs | Validation Matrix (JSON) with [AV-XXX] IDs |
| 3 | phase5-release-certifier | 5c | Validation matrix + release notes draft + original problem | Release Certification (JSON) with [RC-XXX] IDs |
| 🚪 | PM approves release / DEPLOYMENT HAPPENS | — | — | — |
| 4 | phase5-release-retrospective | 5d | PRD + sprint reviews + release cert + original problem + discovery doc | Retrospective (JSON) with [RR-XXX] IDs |

### Spawning Details

All agents: `Task(subagent_type: "general-purpose", model: "opus")`

**Stage 1 — UAT Planning**:
- Pass `{{FEATURE_NAME}}`, `{{PRD_DOCUMENT}}`, `{{USER_STORIES}}`, `{{ORIGINAL_PROBLEM}}`
- Design persona-based scenarios at P1/P2/P3 priorities

**Stage 2 — Acceptance Validation**:
- Pass `{{FEATURE_NAME}}`, `{{UAT_PLAN}}` (Stage 1), `{{TEST_RESULTS}}`, `{{ACCEPTANCE_CRITERIA}}`
- Each AC scored: MET / PARTIAL / NOT_MET with evidence

**Stage 3 — Release Certification**:
- Pass `{{FEATURE_NAME}}`, `{{VALIDATION_MATRIX}}` (Stage 2), `{{RELEASE_NOTES_DRAFT}}`, `{{ORIGINAL_PROBLEM}}`
- Decision: GO (≥90% AC, 0 blockers) / CONDITIONAL_GO (70-89%) / NO_GO (<70% or blockers)

**[🚪 DEPLOYMENT GATE]**: PM approves release. Deployment happens.

**Stage 4 — Release Retrospective** (post-deployment):
- Pass `{{FEATURE_NAME}}`, `{{PRD_DOCUMENT}}`, `{{SPRINT_REVIEWS}}`, `{{RELEASE_CERTIFICATION}}`, `{{ORIGINAL_PROBLEM}}`, `{{DISCOVERY_DOCUMENT}}`
- Traces back to Phase 0 success metrics: baseline → target → actual
- Gap analysis: PRD vs shipped

### Final Output

Save artifacts to:
- `docs/qa/uat-plan-YYYY-MM-DD-{feature}.md`
- `docs/qa/acceptance-validation-YYYY-MM-DD.md`
- `docs/qa/release-certification-YYYY-MM-DD.md`
- `docs/qa/release-notes-YYYY-MM-DD-{feature}.md`
- `docs/qa/release-retrospective-YYYY-MM-DD-{feature}.md`

---

## Common Pitfalls

| Pitfall | Fix |
|---------|-----|
| Rushing to ship | Respect checklist |
| Testing in production | Use staging |
| Missing rollback | Always have way back |
| No monitoring | Set up first |
| Poor communication | Keep everyone informed |

## Role Guidance

| Role | Focus |
|------|-------|
| PM | Acceptance testing, UX, approve release |
| Dev | Fix bugs, support deploy, monitor |
| QA | Execute test plan, verify fixes, sign-off |
| Tech Lead | Operational readiness, approve deploy |
