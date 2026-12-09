---
name: aid-prd
description: AID Phase 1 - PRD creation. Use for user stories, acceptance criteria, scoping features, transitioning from discovery to tech spec.
---

# PRD Phase Skill

## Phase Overview

Purpose: Define what will be built with clarity for unambiguous development.

Entry: Discovery complete, problem validated, stakeholders identified
Exit: PRD complete, user stories with acceptance criteria, scope defined

## Team Mode — Ask Before Starting (MANDATORY)

**ALWAYS ask the user before starting PRD work**, whether invoked via `/prd` or natural language (e.g., "write me a PRD", "create requirements for X").

Use the AskUserQuestion tool:
- Question: "Would you like to run a team of specialist agents for this PRD?"
- Option 1: "Team of Agents (Recommended)" — 3 specialists work in pipeline: research aggregation, PRD writing, and validation
- Option 2: "Solo Mode" — single agent handles everything (faster, less rigorous)

### Agent Pipeline (Team Mode)

```
Research Aggregator ──► PRD Writer ──► PRD Validator
  (reads Phase 0)      (drafts PRD)    (validates quality)
     [optional]         [always]          [always]
```

| Step | Agent | Input | Output |
|------|-------|-------|--------|
| 1 | prd-research-aggregator | Phase 0 docs from `docs/research/` | Research Brief (JSON) |
| 2 | prd-writer | Brief + templates + user context | Draft PRD (JSON with markdown document) |
| 3 | prd-validator | Draft PRD + brief + phase gate checklist | Validation report (JSON) |

### Spawning Details

All agents: `Task(subagent_type: "general-purpose", model: "opus")`

**Step 1 — Research Aggregator** (optional):
- Check for `docs/research/` directory
- If exists and has content: spawn agent with all research document contents as `{{RESEARCH_DOCUMENTS}}`
- If empty/missing: skip this step, use the user's description as the brief instead
- Pass `{{FEATURE_NAME}}` and `{{TRACEABILITY_MATRIX}}` (from `docs/research/traceability-matrix.md` if it exists, otherwise "Not available")

**Step 2 — PRD Writer** (always):
- Pass `{{RESEARCH_BRIEF}}` — output from Step 1 (or user context if Step 1 was skipped)
- Pass all reference templates from `skills/aid-prd/references/`:
  - `{{PRD_TEMPLATE}}` — content of `prd-template-extended.md`
  - `{{USER_STORIES_GUIDE}}` — content of `user-stories-guide.md`
  - `{{ACCEPTANCE_CRITERIA_PATTERNS}}` — content of `acceptance-criteria-patterns.md`
- Pass `{{FEATURE_NAME}}` and `{{USER_CONTEXT}}` (any additional user-provided context)

**Step 3 — PRD Validator** (always):
- Pass `{{PRD_DOCUMENT}}` — the markdown document from Step 2's JSON output
- Pass `{{RESEARCH_BRIEF}}` — same brief from Step 1 (for traceability verification)
- Pass `{{PHASE_GATE_CHECKLIST}}` — the Phase Gate Checklist from this skill file (below)

### Revision Loop

If the validator returns `verdict: "NEEDS_REVISION"`:
1. Re-spawn the PRD Writer with original inputs + the validator's `revision_guidance` appended to `{{USER_CONTEXT}}`
2. Re-validate with PRD Validator (max 2 revision cycles total)
3. After 2 failures, present the PRD to the user along with the validator's remaining issues

### Final Output

Save the validated PRD to: `docs/prd/YYYY-MM-DD-[feature].md`

Display the Quality Check box with the validator's scores mapped to the standard format.

---

## Deliverables

1. PRD Document - Readable by technical and non-technical
2. User Stories - "As a [role], I want [capability] so that [benefit]"
3. Acceptance Criteria - Given-When-Then, unambiguous, testable
4. Scope Definition - In-scope and out-of-scope explicit
5. Traceability - Every requirement links to research or flagged as assumption

## User Story Format

```markdown
### US-001: [Title]
**Research Backing**: [BA-XXX] / [CR-XXX] / [PV-XXX] / [SM-XXX] / [GN-XXX] OR ASSUMPTION - [rationale]

**As a** [role]
**I want** [capability]
**So that** [benefit]

**Acceptance Criteria:**
- [ ] Given [context], when [action], then [outcome]
```

## Common Pitfalls

| Pitfall | Fix |
|---------|-----|
| Implementation in requirements | Keep focused on outcomes |
| Untestable criteria | "Should load in <2s" not "be fast" |
| Missing error cases | Define what happens when things fail |
| Scope creep | Explicit acknowledgment for additions |
| Orphan requirements | Link to research or flag assumption |

## Phase Gate Checklist

- [ ] PRD document complete
- [ ] User stories proper format
- [ ] Every story has testable acceptance criteria
- [ ] Scope explicitly defined (in AND out)
- [ ] Dependencies identified
- [ ] Every requirement has research ID OR assumption flag
- [ ] Traceability matrix updated

## PRD Template

```markdown
# [Feature] PRD

## 1. Overview
### Problem Statement
[Problem] **Research**: [ID]

### Goals
[Goals] **Research**: [ID]

### Non-Goals
[Excluded items]

## 2. User Stories
[Stories with research backing]

## 3. Scope
### In Scope
| Item | Research Backing |
|------|------------------|

### Out of Scope
| Item | Rationale |
|------|-----------|

## 4. Dependencies
## 5. Success Metrics
## 6. Assumptions Log
| ID | Assumption | Risk | Validation Plan |
## 7. Open Questions
```

## Role Guidance

| Role | Focus |
|------|-------|
| PM | Own PRD, user stories, acceptance criteria |
| Dev | Review feasibility, identify edge cases |
| QA | Review testability, identify scenarios |
| Tech Lead | Validate fit, flag non-functionals |

## Handoff to Tech Spec

- Approved PRD
- Prioritized user stories
- Complete acceptance criteria
- Dependencies identified
- Traceability matrix

Save to: `docs/prd/YYYY-MM-DD-[feature].md`
