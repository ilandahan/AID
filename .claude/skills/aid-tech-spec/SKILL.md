---
name: aid-tech-spec
description: AID Phase 2 - Technical Specification. Use for system architecture, API contracts, data models, security architecture, transitioning from PRD to implementation.
---

# Tech Spec Phase Skill

## Phase Overview

Purpose: Design technical solution. Create blueprint developers can follow without ambiguity.

Entry: PRD approved, requirements clear, dependencies identified
Exit: Tech spec complete, architecture documented, API contracts defined, data models specified

## Deliverables

1. Tech Spec Document - Implementation-ready design
2. Architecture Diagram - Components and interactions
3. API Contracts - Endpoints, schemas, errors
4. Data Models - Schemas, types, constraints

## Common Pitfalls

| Pitfall | Fix |
|---------|-----|
| Over-engineering | Design for current needs |
| Missing error handling | Define errors upfront |
| Tight coupling | Design for testability |
| Ignoring non-functionals | Address performance, security |
| Unclear contracts | APIs unambiguous with examples |

## Phase Gate Checklist

- [ ] Tech spec complete
- [ ] Architecture diagram created
- [ ] All API contracts defined
- [ ] Data models specified
- [ ] Error handling strategy defined
- [ ] Security considerations addressed
- [ ] Performance requirements addressed
- [ ] Tech lead approved

## Tech Spec Template

```markdown
# [Feature] Technical Specification

## 1. Overview
### Problem Summary
### Proposed Solution
### Key Decisions
| Decision | Choice | Rationale |

## 2. Architecture
### System Diagram
[Mermaid or image]

### Component Breakdown
| Component | Responsibility | Dependencies |

### Data Flow

## 3. API Design
### POST /api/[resource]
**Request:**
```json
{ "field": "type" }
```

**Response (200):**
```json
{ "id": "string" }
```

**Errors:**
| Code | Error | Description |

## 4. Data Model
### Entity: [Name]
| Field | Type | Constraints | Description |

## 5. Security
### Authentication
### Authorization
### Data Protection

## 6. Error Handling
| Scenario | Response | Recovery |

## 7. Non-Functional Requirements
| Requirement | Target | Measurement |

## 8. Risks & Mitigations
| Risk | Impact | Mitigation |
```

## Team Mode — PM Tech Spec Review (MANDATORY for PM role)

**ALWAYS ask the user before starting PM tech spec review work**, whether invoked via `/tech-spec` in PM role or natural language.

Use the AskUserQuestion tool:
- Question: "Would you like to run a team of specialist agents for this tech spec review?"
- Option 1: "Team of Agents (Recommended)" — 3 specialists: requirements tracing, trade-off analysis, PM review
- Option 2: "Solo Mode" — single agent handles everything (faster, less rigorous)

### Agent Pipeline (Team Mode)

```
Requirements Tracer ──┐
                      ├──► (debate) ──► Tech Spec PM Reviewer
Trade-Off Analyzer ───┘
   [Stage 1: parallel]                   [Stage 2: synthesis]
```

| Step | Agent | Input | Output |
|------|-------|-------|--------|
| 1a | phase2-requirements-tracer | PRD + Tech Spec | Coverage Matrix (JSON) with [RT-XXX] IDs |
| 1b | phase2-trade-off-analyzer | PRD + Tech Spec | Trade-Off Assessment (JSON) with [TA-XXX] IDs |
| 2 | phase2-techspec-pm-reviewer | Stage 1 outputs + debate | PM Verdict (JSON) with [TSR-XXX] IDs |

### Spawning Details

All agents: `Task(subagent_type: "general-purpose", model: "opus")`

**Stage 1 — Parallel Analysis** (both run simultaneously):
- Both receive: `{{FEATURE_NAME}}`, `{{PRD_DOCUMENT}}` (from `docs/prd/*.md`), `{{TECH_SPEC_DOCUMENT}}` (from `docs/tech-spec/*.md`)
- Requirements Tracer → produces coverage matrix
- Trade-Off Analyzer → produces business impact assessment

**Debate** (after Stage 1):
- Cross-reference: Do uncovered requirements align with identified trade-offs?
- Synthesize into debate transcript

**Stage 2 — PM Review**:
- Pass `{{STAGE1_OUTPUTS}}` — both Stage 1 reports
- Pass `{{DEBATE_TRANSCRIPT}}` — cross-reference analysis
- Pass `{{FEATURE_NAME}}`, `{{PRD_DOCUMENT}}`, `{{TECH_SPEC_DOCUMENT}}`

### Revision Loop

If the PM Reviewer returns `verdict: "REQUEST_CHANGES"`:
1. Present action items to the user
2. After tech spec revisions, re-run Stage 1 with updated tech spec
3. Max 2 revision cycles

### Final Output

Save artifacts to:
- `docs/tech-spec/reviews/requirements-trace-YYYY-MM-DD.md`
- `docs/tech-spec/reviews/trade-off-analysis-YYYY-MM-DD.md`
- `docs/tech-spec/reviews/pm-review-YYYY-MM-DD.md`

---

## Role Guidance

| Role | Focus |
|------|-------|
| PM | Validate approach addresses requirements |
| Dev | Own spec, design for testability |
| QA | Review testability, integration points |
| Tech Lead | Review architecture, approve direction |

## Handoff to Implementation

- Approved tech spec
- API contracts
- Data models
- Architecture decisions with rationale
- Spike/POC results (if any)

Save to: `docs/tech-spec/YYYY-MM-DD-[feature].md`
