---
name: aid-discovery
description: AID Phase 0 - Research & discovery. Use for validating problem spaces, identifying stakeholders, defining success metrics, deciding whether to proceed.
---

# Discovery Phase Skill

## Phase Overview

Purpose: Validate problem space before committing to solution.

Entry: Initial idea/request exists, stakeholders available
Exit: Problem validated, stakeholders identified, success metrics defined, go/no-go decision

## Team Mode — Stage 2 Pipeline (MANDATORY when fed from Stage 1)

When Stage 1 (pre-prd-research) completes in Team Mode, Stage 2 begins **automatically**. If invoked independently (no Stage 1 synthesis), ask the user whether to use Team Mode.

### Agent Pipeline (Team Mode — Stage 2)

```
┌─────────────────────────────────┐
│  Stage 1 Synthesis              │
│  (from pre-prd-research)        │
└────────────┬────────────────────┘
             │
             ▼
┌─────────────────────────────────┐
│      STAGE 2: DISCOVERY         │
│        (in parallel)            │
├─────────────────────────────────┤
│                                 │
│   Stakeholder      Go/No-Go    │
│   Mapper           Assessor    │
│      │                │        │
│      ▼                ▼        │
│  ┌───────────────────────┐     │
│  │       DEBATE          │     │
│  │   (both reports)      │     │
│  └──────────┬────────────┘     │
│             ▼                  │
│  ┌───────────────────────┐     │
│  │  FINAL SYNTHESIS      │     │
│  │  (Discovery Document) │     │
│  └──────────┬────────────┘     │
│             │                  │
└─────────────┼──────────────────┘
              │
              ▼
        Phase 0 Complete
        → Handoff to Phase 1 (PRD)
```

| Step | Agent | Runs | Input | Output (Artifact) |
|------|-------|------|-------|--------------------|
| 1a | phase0-stakeholder-mapper | Parallel | Problem + context + Stage 1 synthesis | `stakeholder-map.md` |
| 1b | phase0-go-nogo-assessor | Parallel | Problem + context + Stage 1 synthesis | `go-nogo-assessment.md` |
| 2 | Debate | Sequential | Both reports + Stage 1 synthesis | Debate transcript |
| 3 | Final Synthesis | Sequential | Debate + all artifacts | `discovery-document.md` |

### Spawning Details

All agents: `Task(subagent_type: "general-purpose", model: "opus")`

**Step 1 — Spawn 2 Agents IN PARALLEL:**

Variables to extract:
- `{{PROBLEM_STATEMENT}}` — Same as Stage 1
- `{{DOMAIN_CONTEXT}}` — Same as Stage 1
- `{{USER_CONTEXT}}` — Same as Stage 1
- `{{RESEARCH_SYNTHESIS}}` — The full content of `research-synthesis.md` from Stage 1

Spawn both in a SINGLE message (parallel execution):
```
Task(prompt: [phase0-stakeholder-mapper/AGENT-PROMPT.md with variables], description: "Stakeholder mapping")
Task(prompt: [phase0-go-nogo-assessor/AGENT-PROMPT.md with variables], description: "Go/No-Go assessment")
```

**Step 2 — Save Artifacts:**

Parse each agent's JSON response. Save the `report` field to:
- `docs/research/YYYY-MM-DD-[project]/stakeholder-map.md`
- `docs/research/YYYY-MM-DD-[project]/go-nogo-assessment.md`

**Step 3 — Debate (Main Agent Inline):**

The main agent conducts the debate by reading both reports and producing a structured debate transcript:

1. **Cross-Validation** — Do the stakeholder dynamics support the Go/No-Go verdict? If the Go/No-Go says "GO" but stakeholders include a resistant Decision Maker, flag the tension.
2. **Contradictions** — List conflicting findings. For each:
   - State both sides with their source IDs (GN-XXX vs SM-XXX)
   - Evaluate evidence strength for each position
   - Declare which position prevails and WHY
3. **Stakeholder Risks** — Are there stakeholder risks that could flip the feasibility assessment?
4. **Metric Realism** — Are success metrics realistic given the stakeholder landscape and feasibility constraints?
5. **Missing Voices** — Are there missing stakeholders that would change the feasibility picture?

Save debate transcript to: `docs/research/YYYY-MM-DD-[project]/debate-transcript-stage2.md`

The debate is conducted by the main orchestrating agent (not a sub-agent), because it requires cross-referencing both reports plus the Stage 1 synthesis.

**Step 4 — Final Synthesis (Discovery Document):**

Produce the comprehensive Discovery Document combining ALL Phase 0 artifacts:
- Problem statement (validated, from problem-validator)
- Business analysis highlights (from business-analyst)
- Competitive positioning (from competitive-researcher)
- Stakeholder map (from stakeholder-mapper)
- Feasibility & Go/No-Go verdict (from go-nogo-assessor)
- Success metrics with current vs. target values
- Scope boundaries (in/out)
- Key risks and mitigations
- Traceability matrix linking all findings

Save to: `docs/research/YYYY-MM-DD-[project]/discovery-document.md`

This is the **Phase 0 exit deliverable** and the primary input for Phase 1 (PRD).

### Artifact Summary

After all stages complete, `docs/research/YYYY-MM-DD-[project]/` contains:

| Artifact | Source | Purpose |
|----------|--------|---------|
| `business-analysis.md` | Stage 1 - Business Analyst | Market sizing, value prop, SWOT |
| `competitive-landscape.md` | Stage 1 - Competitive Researcher | Competitors, gaps, positioning |
| `problem-validation.md` | Stage 1 - Problem Validator | Root cause, severity, assumptions |
| `debate-transcript-stage1.md` | Stage 1 - Debate | Agreements, contradictions, gaps |
| `research-synthesis.md` | Stage 1 - Synthesis | Unified Stage 1 brief |
| `stakeholder-map.md` | Stage 2 - Stakeholder Mapper | Power/Interest grid, RACI |
| `go-nogo-assessment.md` | Stage 2 - Go/No-Go Assessor | Feasibility, risks, verdict |
| `debate-transcript-stage2.md` | Stage 2 - Debate | Cross-validation, contradictions |
| `discovery-document.md` | Stage 2 - Final Synthesis | Complete Phase 0 deliverable |

### Solo Mode

If user selects Solo Mode (or no Stage 1 synthesis exists), proceed with the existing methodology below (Discovery Questions, templates, checklist). All templates remain available.

---

## Deliverables

1. Problem Statement (SCQ format) - Validated, no solution assumptions
2. Stakeholder Map - All affected parties identified
3. Success Metrics - Quantified, measurable outcomes

## Discovery Questions

### Understanding Problem
- What problem are we solving?
- Who has this problem?
- How painful? (Quantify)
- What if we don't solve it?

### Identifying Stakeholders
- Who are end users?
- Who owns data/process?
- Who makes decisions?
- Who else touches this?

### Defining Success
- What does success look like?
- How will we measure?
- What's minimum viable outcome?

### Technical Feasibility
- Is this feasible?
- Major technical risks?
- Required skills?
- Infrastructure needs?

## Problem Statement Template (SCQ)

```markdown
## Problem Statement

### Situation
[Current state]

### Complication
[What's wrong]

### Question
[What solving this answers]

### Impact
- [Quantified impact]

### Success Metrics
| Metric | Current | Target |
|--------|---------|--------|
| [Metric] | [Now] | [Goal] |
```

## Stakeholder Map Template

```markdown
### Decision Makers
- [Name/Role]: [Responsibility]

### Data/System Owners
- [Name/Role]: [What they own]

### End Users
- [Type]: [How affected]

### Integrations
- [System]: [Relationship]
```

## Common Pitfalls

| Pitfall | Fix |
|---------|-----|
| Solution-first | Start with "what problem?" |
| Missing stakeholders | Ask "who else touches this?" |
| Vague problems | If can't measure, not defined |
| Assumption blindness | Make assumptions explicit |

## Phase Gate Checklist

- [ ] Problem statement validated
- [ ] All stakeholders identified
- [ ] Success metrics specific
- [ ] Technical feasibility assessed
- [ ] Proceed/not-proceed decision clear
- [ ] Scope boundaries established

## Handoff to PRD

- Validated problem statement
- Stakeholder map
- Success metrics
- Constraints identified
- Scope boundaries
