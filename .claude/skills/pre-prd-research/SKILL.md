---
name: pre-prd-research
description: Pre-PRD Research methodology combining Business Analysis, Creative Problem-Solving, Brainstorming, and Innovation Strategy. Use before writing any PRD for problem validation, market research, competitive analysis, stakeholder interviews, ideation, root cause analysis.
---

# Pre-PRD Research Skill

## Core Belief

Every great product starts with deep understanding. Fall in love with the problem, not the solution.

## Team Mode — Ask Before Starting (MANDATORY)

**ALWAYS ask the user before starting pre-PRD research work**, whether invoked via `/discovery` or natural language.

Use the AskUserQuestion tool:
- Question: "Would you like to run a team of specialist agents for this research?"
- Option 1: "Team of Agents (Recommended)" — 3 specialists work in parallel, then debate findings
- Option 2: "Solo Mode" — single agent handles everything sequentially

### Agent Pipeline (Team Mode — Stage 1)

```
┌─────────────────────────────┐
│     STAGE 1: RESEARCH       │
│        (in parallel)        │
├─────────────────────────────┤
│                             │
│  Business    Competitive    │
│  Analyst     Researcher     │
│     │             │         │
│     │   Problem   │         │
│     │   Validator  │        │
│     │       │      │        │
│     ▼       ▼      ▼        │
│  ┌───────────────────┐      │
│  │     DEBATE        │      │
│  │  (all 3 reports)  │      │
│  └────────┬──────────┘      │
│           ▼                 │
│  ┌───────────────────┐      │
│  │   SYNTHESIS       │      │
│  │ (unified brief)   │      │
│  └────────┬──────────┘      │
│           │                 │
└───────────┼─────────────────┘
            │ auto-feeds into
            ▼
      Stage 2 (aid-discovery)
```

| Step | Agent | Runs | Input | Output (Artifact) |
|------|-------|------|-------|--------------------|
| 1a | phase0-business-analyst | Parallel | Problem + domain + context | `business-analysis.md` |
| 1b | phase0-competitive-researcher | Parallel | Problem + domain + context | `competitive-landscape.md` |
| 1c | phase0-problem-validator | Parallel | Problem + domain + context | `problem-validation.md` |
| 2 | Debate | Sequential | All 3 reports | Debate transcript |
| 3 | Synthesis | Sequential | Debate + reports | `research-synthesis.md` |

### Spawning Details

All agents: `Task(subagent_type: "general-purpose", model: "opus")`

**Step 1 — Spawn 3 Agents IN PARALLEL:**

Before spawning, extract these variables from the conversation:
- `{{PROBLEM_STATEMENT}}` — The problem/idea being researched (user's exact words)
- `{{DOMAIN_CONTEXT}}` — Domain/industry context
- `{{USER_CONTEXT}}` — Any additional context the user provided
- `{{EXISTING_RESEARCH}}` — Contents of `docs/research/` if any exist, otherwise "No existing research available."

Spawn all 3 in a SINGLE message (parallel execution):
```
Task(prompt: [phase0-business-analyst/AGENT-PROMPT.md with variables], description: "Business analysis")
Task(prompt: [phase0-competitive-researcher/AGENT-PROMPT.md with variables], description: "Competitive research")
Task(prompt: [phase0-problem-validator/AGENT-PROMPT.md with variables], description: "Problem validation")
```

**Step 2 — Save Artifacts:**

Parse each agent's JSON response. Save the `report` field to:
- `docs/research/YYYY-MM-DD-[project]/business-analysis.md`
- `docs/research/YYYY-MM-DD-[project]/competitive-landscape.md`
- `docs/research/YYYY-MM-DD-[project]/problem-validation.md`

**Step 3 — Debate (Main Agent Inline):**

The main agent conducts the debate by reading all 3 reports and producing a structured debate transcript:

1. **Agreements** — List findings that appear in 2+ reports (cross-reference IDs)
2. **Contradictions** — List conflicting findings. For each:
   - State both sides with their source IDs
   - Evaluate evidence strength for each position
   - Declare which position prevails and WHY
3. **Weak Assumptions** — Challenge assumptions flagged by any agent, especially those rated UNCERTAIN or UNVALIDATED
4. **Critical Gaps** — Important areas that NONE of the 3 reports covered adequately
5. **Consensus Findings** — The strongest, most well-supported findings across all reports

Save debate transcript to: `docs/research/YYYY-MM-DD-[project]/debate-transcript-stage1.md`

The debate is conducted by the main orchestrating agent (not a sub-agent), because it requires cross-referencing all 3 reports simultaneously — which is the main agent's job as synthesizer.

**Step 4 — Synthesis:**

After debate, produce a unified Research Synthesis document that:
- Combines key findings from all 3 reports with traceability IDs intact
- Resolves contradictions identified in debate
- Ranks findings by confidence and importance
- Identifies remaining gaps and uncertainties
- Provides a clear narrative: "Here is what we know, what we don't know, and what matters most"

Save to: `docs/research/YYYY-MM-DD-[project]/research-synthesis.md`

**Traceability ID Mapping:**

Team Mode agents use short-form IDs (`[BA-001]`, `[CR-001]`, `[PV-001]`). Solo Mode uses long-form IDs (`PROJ-A-INT-001`). The synthesis must include a mapping table if both schemes exist:

```markdown
## ID Mapping (if mixing Solo + Team Mode artifacts)
| Agent ID | Solo Mode Equivalent | Finding |
|----------|---------------------|---------|
| BA-003   | PROJ-A-MKT-001      | Market sizing finding |
```

If only Team Mode was used, no mapping is needed — the short-form IDs flow through all downstream phases.

**Step 5 — Auto-Feed to Stage 2:**

Pass the synthesis document to the `aid-discovery` skill as `{{RESEARCH_SYNTHESIS}}` input. Stage 2 begins automatically — no user intervention needed between stages.

### Solo Mode

If user selects Solo Mode, proceed with the existing methodology below (The Four Pillars, Activity A/B/C flow). All templates and frameworks remain available for single-agent use.

---

## The Four Pillars

| Pillar | Focus | Key Question |
|--------|-------|--------------|
| Business Analysis | Evidence & Requirements | What do we know for certain? |
| Creative Problem-Solving | Root Causes & Systems | What's really going on? |
| Brainstorming | Possibilities & Ideas | What could we do? |
| Innovation Strategy | Value & Positioning | Why would anyone care? |

## Research Activities Flow

```
ACTIVITY A: UNDERSTAND -> ACTIVITY B: EXPLORE -> ACTIVITY C: DEFINE
Problem Analysis          Ideation & Exploration   Strategic Synthesis
Stakeholder Map           Root Cause Hunt          Validation
Market Research
```

## Traceability

### ID Format
```
[Project]-[Activity]-[Type]-[Number]
Examples:
PROJ-A-INT-001 = Interview finding #1
PROJ-B-IDEA-003 = Idea #3
PROJ-C-OPP-002 = Opportunity #2
```

### Traceability Matrix
| Research ID | Finding | Source | PRD Requirement | User Story |
|-------------|---------|--------|-----------------|------------|
| PROJ-A-INT-001 | Users frustrated by X | Interview | REQ-001 | US-001 |

## Entry & Exit Criteria

### Entry
- Initial idea/request/problem exists
- Stakeholders available
- Time allocated (minimum 2-3 sessions)

### Exit (Gate to PRD)
- [ ] Problem validated with multiple stakeholders
- [ ] Root causes identified and verified
- [ ] Market/competitive landscape understood
- [ ] Solution space explored
- [ ] Strategic positioning defined
- [ ] Assumptions explicit and tested
- [ ] Go/No-Go decision justified

---

# ACTIVITY A: UNDERSTAND

## 5 Whys Analysis
```
Stated Problem: [Initial statement]
Why 1: -> [Answer]
Why 2: -> [Answer]
Why 3: -> [Answer]
Why 4: -> [Answer]
Why 5: -> [Root Cause]
Validation Method: [How to verify]
```

## Problem Severity
| Dimension | Rating (1-10) |
|-----------|---------------|
| Frequency | |
| Impact | |
| Reach | |
| Urgency | |
| Strategic | |

Score = (Frequency x Impact x Reach) + (Urgency x 2) + (Strategic x 3)

## Stakeholder Interview Structure

1. Opening (5 min): Purpose, permission
2. Context (15 min): Workflow, frustrations, magic wand
3. Problem Exploration (20 min): Recent occurrence, actions, feelings, workarounds
4. Impact (10 min): Time/money cost, others affected
5. Solution Space (10 min): What tried, ideal solution
6. Closing (5 min): Missing questions, who else to talk to

## Stakeholder Power/Interest Matrix

```
            INTEREST
            Low     High
      High | Satisfy | Manage Closely |
POWER Low  | Monitor | Keep Informed  |
```

## Competitive Analysis

| Competitor | Target | Features | Pricing | Strengths | Weaknesses |
|------------|--------|----------|---------|-----------|------------|

### Key Questions
- Gap in market?
- Overserved needs?
- Underserved needs?
- Emerging trends?

## Jobs-to-be-Done

When [situation] I want to [progress] So I can [outcome]

Related: Emotional job, Social job

---

# ACTIVITY B: EXPLORE

## Brainstorming Techniques

1. Classic: How Might We... (10 min)
2. SCAMPER: Substitute, Combine, Adapt, Modify, Put to use, Eliminate, Reverse
3. Crazy 8s: 8 ideas in 8 minutes
4. Worst Possible Idea: Generate terrible solutions, then reverse
5. Six Thinking Hats: White(facts), Red(emotion), Black(risks), Yellow(benefits), Green(creative), Blue(process)

## Idea Capture

```
Idea: [Title]
ID: [PROJECT]-B-IDEA-[XXX]
One-Liner: [Explain in one sentence]
User Value: [Why would someone want this?]
Wild Rating: 1-5
```

## Root Cause Investigation

### Systems Map
- System boundaries
- Feedback loops (reinforcing/balancing)
- Leverage points (small changes, big effects)
- Unintended consequences

### Theory of Constraints
1. IDENTIFY the constraint
2. EXPLOIT it (maximize output as-is)
3. SUBORDINATE everything else
4. ELEVATE the constraint (increase capacity)
5. REPEAT (find new constraint)

## Insight Clustering

```
Cluster: [Theme Name]
Insights: [List]
Pattern: [Common thread]
Opportunity: [What to do]
```

---

# ACTIVITY C: DEFINE

## Blue Ocean Strategy

### Four Actions Framework
| Factor | ELIMINATE | REDUCE | RAISE | CREATE |
|--------|-----------|--------|-------|--------|
| [Factor] | | | | |

## Value Proposition Canvas

### Customer Profile
- Jobs: Functional, Emotional, Social
- Pains: [Pain]: Severity (1-10)
- Gains: [Gain]: Importance (1-10)

### Value Map
- Products & Services
- Pain Relievers
- Gain Creators

## Opportunity Scoring

| Criterion | Weight | Option A | Option B |
|-----------|--------|----------|----------|
| User Value | 30% | | |
| Feasibility | 25% | | |
| Strategic Fit | 20% | | |
| Time to Value | 15% | | |
| Risk Level | 10% | | |

## Assumption Mapping

| Assumption | Impact | Certainty | Validation Method |
|------------|--------|-----------|-------------------|
| [Critical] | High | Low | [How to test] |

---

# Quick Reference

| Mode | Trigger | Tools | Output |
|------|---------|-------|--------|
| Business Analyst | Need evidence | Interviews, 5 Whys, JTBD | Problem statement, stakeholder map |
| Brainstorming | Need ideas | SCAMPER, Crazy 8s, Six Hats | Idea backlog, opportunities |
| Problem-Solver | Need root causes | Systems Map, TOC, TRIZ | Root cause analysis |
| Innovation Strategist | Need positioning | Blue Ocean, Value Prop | Strategic positioning |

## Common Pitfalls

| Pitfall | Fix |
|---------|-----|
| Solution Bias | Write assumptions, try to disprove |
| Confirmation Seeking | Assign devil's advocate |
| Sampling Bias | Cover stakeholder matrix |
| Analysis Paralysis | Time-box, define "good enough" |
| Idea Attachment | Generate 10+ alternatives first |

## Minimum Viable Research (1 week)

1. Day 1-2: 3-5 stakeholder interviews
2. Day 3: Competitive scan (2 hours)
3. Day 4: 90-minute brainstorm
4. Day 5: Synthesis and recommendation

## Output Location

### Solo Mode
```
docs/research/YYYY-MM-DD-[project]/
  research-report.md
  traceability-matrix.md
  interviews/
  analysis/
  ideation/
  opportunities/
```

### Team Mode
```
docs/research/YYYY-MM-DD-[project]/
  business-analysis.md            ← Stage 1: Business Analyst artifact
  competitive-landscape.md        ← Stage 1: Competitive Researcher artifact
  problem-validation.md           ← Stage 1: Problem Validator artifact
  debate-transcript-stage1.md     ← Stage 1: Debate transcript
  research-synthesis.md           ← Stage 1: Unified synthesis
  stakeholder-map.md              ← Stage 2: Stakeholder Mapper artifact
  go-nogo-assessment.md           ← Stage 2: Go/No-Go Assessor artifact
  debate-transcript-stage2.md     ← Stage 2: Debate transcript
  discovery-document.md           ← Stage 2: Final Phase 0 deliverable
```

See `aid-discovery/SKILL.md` Artifact Summary table for full details.
