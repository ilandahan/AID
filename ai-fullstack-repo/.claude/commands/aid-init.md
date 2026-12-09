# /aid-init

Initialize a new project with AID phase-gated methodology.

## What It Does

1. Creates `.aid/` directory structure
2. Creates initial `state.json` at Phase 1
3. Shows Phase 1 instructions

## Actions

```bash
mkdir -p .aid/approvals
mkdir -p docs
```

Create `.aid/state.json`:
```json
{
  "current_phase": 1,
  "phase_name": "PRD",
  "started_at": "[timestamp]",
  "phases": {
    "1": { "status": "in_progress", "started_at": "[timestamp]" },
    "2": { "status": "locked" },
    "3": { "status": "locked" },
    "4": { "status": "locked" },
    "5": { "status": "locked" }
  },
  "artifacts": {}
}
```

## Output

```
═══════════════════════════════════════════════════════
           🚀 AID METHODOLOGY INITIALIZED
═══════════════════════════════════════════════════════

Created:
  📁 .aid/
  ├── state.json
  └── approvals/
  📁 docs/

═══════════════════════════════════════════════════════
           NOW IN PHASE 1: PRD
═══════════════════════════════════════════════════════

Your task: Create Product Requirements Document

Input needed:
  - Raw requirements (notes, ideas, emails)
  - Stakeholder expectations  
  - Success criteria

Output: docs/PRD.md with:
  • Problem Statement
  • User Stories
  • Acceptance Criteria
  • Out of Scope

═══════════════════════════════════════════════════════

ALLOWED:
  ✅ Gathering requirements
  ✅ Writing PRD
  ✅ Defining scope

BLOCKED:
  ❌ Technical design (Phase 2)
  ❌ Jira breakdown (Phase 3)
  ❌ Coding (Phase 4)

═══════════════════════════════════════════════════════

Next: Provide raw requirements, create PRD, then /phase-approve
═══════════════════════════════════════════════════════
```

## If Already Initialized

```
⚠️ AID already initialized

Current: Phase [N] ([Name])
Run /phase to see status.
Run /aid-reset to start over.
```
