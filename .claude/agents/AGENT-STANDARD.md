# AID Sub-Agent Standard Structure

This document defines the standard file structure for all AID sub-agents.

## Folder Locations

| Location | Purpose |
|----------|---------|
| `agents/` (root) | **Source** - Edit agents here |
| `.claude/agents/` | **Copy** - Official Claude Code location (auto-copied by link-project scripts) |

**Note:** Always edit in `agents/` (source). Running `link-project.sh` or `link-project.bat` will copy agents to `.claude/agents/` in target projects.

---

## Key Principle: Agents Have Prompts Only

**Agents contain:** The prompt templates and supporting materials sent TO the sub-agent.

**Skills contain:** Instructions for WHEN and HOW to spawn the agent.

```
┌─────────────────────────────────────────────────────────────┐
│  .claude/skills/{skill-name}/SKILL.md                       │
│  "When to spawn, how to extract variables, response handling"│
└───────────────────────────┬─────────────────────────────────┘
                            │ tells main agent to spawn
                            ▼
┌─────────────────────────────────────────────────────────────┐
│  agents/{agent-name}/AGENT-PROMPT.md                        │
│  "The actual prompt with {{variables}} sent to sub-agent"   │
└─────────────────────────────────────────────────────────────┘
```

---

## Standard Agent Structure

```
{agent-name}/
├── AGENT-PROMPT.md       # Primary prompt template (REQUIRED)
├── references/           # Supporting documentation
│   └── *.md, *.yaml      # Rules, scenarios, context for prompt
├── templates/            # Response format schemas
│   └── *.json            # Expected JSON response structures
└── examples/             # Calibration examples
    ├── good-*.md         # What correct output looks like
    └── bad-*.md          # Anti-patterns to avoid
```

**Note:** No SKILL.md in agent folders. That belongs in `.claude/skills/`.

---

## File Purposes

### AGENT-PROMPT.md (Required)

The actual prompt sent to the sub-agent. Contains `{{variables}}` that get replaced.

**Contents:**
- Sub-agent identity and role
- Context section with variable placeholders
- Task instructions
- Evaluation criteria (if applicable)
- Expected response format (JSON schema)

**Example:**
```markdown
# Quality Evaluator

You are an independent evaluator...

## Context
Original Request: {{ORIGINAL_REQUEST}}
Stated WHY: {{STATED_WHY}}

## Your Task
Evaluate the following output...

## Response Format (JSON)
```json
{"score": 0, "pass": false, ...}
```
```

### references/ (Optional)

Supporting documentation that provides context for the prompt.

**Examples:**
- `isolation-rules.md` - Rules for context isolation
- `scoring-guide.md` - How to score outputs
- `phase-criteria.yaml` - Phase-specific rules

### templates/ (Recommended)

JSON schemas showing expected response format.

**Examples:**
- `evaluation-response.json` - Schema for evaluation results
- `review-report.json` - Schema for review output

### examples/ (Recommended)

Calibration examples showing good and bad outputs.

**Files:**
- `good-*.md` - Examples of correct, high-quality responses
- `bad-*.md` - Anti-patterns and what to avoid

---

## Current Sub-Agents

| Agent | Purpose | Prompt Files |
|-------|---------|--------------|
| **aid-test-agent** | Validates AID methodology | AGENT-PROMPT.md |
| **reflection-agent** | Quality evaluation | AGENT-PROMPT.md, SESSION-REVIEW-PROMPT.md |
| **qa-validator-agent** | Task completion validation | AGENT-PROMPT.md |
| **phase-review-agent** | Phase gate validation | AGENT-PROMPT.md, phase-prompts/*.md |
| **prd-research-aggregator** | Synthesize Phase 0 research into structured brief | AGENT-PROMPT.md |
| **prd-writer** | Draft PRD from research brief + templates | AGENT-PROMPT.md |
| **prd-validator** | Validate PRD quality & traceability | AGENT-PROMPT.md |
| **phase0-business-analyst** | Market sizing, value proposition, SWOT, opportunity scoring | AGENT-PROMPT.md |
| **phase0-competitive-researcher** | Competitive landscape, feature matrices, positioning, gap analysis | AGENT-PROMPT.md |
| **phase0-problem-validator** | Root cause analysis (5 Whys), JTBD, assumption mapping, severity | AGENT-PROMPT.md |
| **phase0-stakeholder-mapper** | Stakeholder identification, Power/Interest grid, RACI, comms strategy | AGENT-PROMPT.md |
| **phase0-go-nogo-assessor** | Feasibility (4 dimensions), risk matrix, Go/No-Go recommendation | AGENT-PROMPT.md |
| **phase2-requirements-tracer** | Map PRD requirements → tech spec sections, coverage matrix | AGENT-PROMPT.md |
| **phase2-trade-off-analyzer** | Evaluate architectural trade-offs from business/user lens | AGENT-PROMPT.md |
| **phase2-techspec-pm-reviewer** | PM verdict on tech spec (APPROVE/CONDITIONS/REQUEST_CHANGES) | AGENT-PROMPT.md |
| **phase3-contradiction-resolver** | Find + resolve PRD vs Tech Spec contradictions | AGENT-PROMPT.md |
| **phase3-spec-consolidator** | Merge PRD + Tech Spec into unified consolidated spec | AGENT-PROMPT.md |
| **phase3-epic-story-mapper** | Map PRD content → Epic/Story hierarchy with sizing | AGENT-PROMPT.md |
| **phase3-coverage-verifier** | Verify 100% PRD + Tech Spec coverage in Epic/Story map | AGENT-PROMPT.md |
| **phase4-sprint-planner** | Define sprint goals, select stories, set commitments | AGENT-PROMPT.md |
| **phase4-intent-validator** | Validate code matches PRD business intent per task | AGENT-PROMPT.md |
| **phase4-scope-guardian** | Detect scope creep and missing requirements per task | AGENT-PROMPT.md |
| **phase4-sprint-reviewer** | Validate sprint outcomes vs commitments, velocity tracking | AGENT-PROMPT.md |
| **phase5-uat-coordinator** | Design UAT test plan from user stories and personas | AGENT-PROMPT.md |
| **phase5-acceptance-validator** | Validate every AC as MET/NOT_MET with evidence | AGENT-PROMPT.md |
| **phase5-release-certifier** | GO/NO-GO release decision + polished release notes | AGENT-PROMPT.md |
| **phase5-release-retrospective** | Post-release gap analysis, Phase 0 metrics check, lessons learned | AGENT-PROMPT.md |

---

## Corresponding Skills

Each agent should have a skill that tells the main agent when/how to spawn it:

| Agent | Skill Location |
|-------|----------------|
| reflection-agent | `.claude/skills/reflection/SKILL.md` |
| qa-validator-agent | `.claude/skills/qa-validator/SKILL.md` (or hooks) |
| phase-review-agent | `.claude/skills/phase-enforcement/SKILL.md` |
| aid-test-agent | `.claude/commands/aid-test.md` |
| prd-research-aggregator | `.claude/skills/aid-prd/SKILL.md` |
| prd-writer | `.claude/skills/aid-prd/SKILL.md` |
| prd-validator | `.claude/skills/aid-prd/SKILL.md` |
| phase0-business-analyst | `.claude/skills/pre-prd-research/SKILL.md` |
| phase0-competitive-researcher | `.claude/skills/pre-prd-research/SKILL.md` |
| phase0-problem-validator | `.claude/skills/pre-prd-research/SKILL.md` |
| phase0-stakeholder-mapper | `.claude/skills/aid-discovery/SKILL.md` |
| phase0-go-nogo-assessor | `.claude/skills/aid-discovery/SKILL.md` |
| phase2-requirements-tracer | `.claude/skills/aid-tech-spec/SKILL.md` |
| phase2-trade-off-analyzer | `.claude/skills/aid-tech-spec/SKILL.md` |
| phase2-techspec-pm-reviewer | `.claude/skills/aid-tech-spec/SKILL.md` |
| phase3-contradiction-resolver | `.claude/skills/aid-impl-plan/SKILL.md` |
| phase3-spec-consolidator | `.claude/skills/aid-impl-plan/SKILL.md` |
| phase3-epic-story-mapper | `.claude/skills/aid-impl-plan/SKILL.md` |
| phase3-coverage-verifier | `.claude/skills/aid-impl-plan/SKILL.md` |
| phase4-sprint-planner | `.claude/skills/aid-development/SKILL.md` |
| phase4-intent-validator | `.claude/skills/aid-development/SKILL.md` |
| phase4-scope-guardian | `.claude/skills/aid-development/SKILL.md` |
| phase4-sprint-reviewer | `.claude/skills/aid-development/SKILL.md` |
| phase5-uat-coordinator | `.claude/skills/aid-qa-ship/SKILL.md` |
| phase5-acceptance-validator | `.claude/skills/aid-qa-ship/SKILL.md` |
| phase5-release-certifier | `.claude/skills/aid-qa-ship/SKILL.md` |
| phase5-release-retrospective | `.claude/skills/aid-qa-ship/SKILL.md` |

---

## Spawning Pattern

All sub-agents are spawned using the Task tool:

```
Task(
  subagent_type: "general-purpose",
  model: "opus",
  prompt: [AGENT-PROMPT.md with {{variables}} replaced],
  description: "[Brief description]"
)
```

**CRITICAL:** Sub-agents receive NO conversation context. They evaluate inputs in complete isolation.

---

## Variable Replacement

Before spawning, the main agent must replace all `{{VARIABLE}}` placeholders:

1. **Extract from conversation** - User requests, stated WHY
2. **Read from files** - State JSON, source code, criteria YAML
3. **Pass verbatim** - Don't summarize or paraphrase

**Example transformation:**
```
Before: "Original Request: {{ORIGINAL_REQUEST}}"
After:  "Original Request: Add user authentication with email/password"
```

---

## Adding a New Sub-Agent

1. Create folder: `agents/{agent-name}/`
2. Create `AGENT-PROMPT.md` with full prompt template
3. Create `references/` with supporting documentation (if needed)
4. Create `templates/` with response JSON schemas
5. Create `examples/` with good/bad examples
6. Create corresponding **skill** in `.claude/skills/` that tells main agent when to spawn
7. Add to this document's agent list
8. Run link-project script to copy to `.claude/agents/`

---

## Why This Structure?

### Separation of Concerns

| Component | Responsibility |
|-----------|----------------|
| **Skill** | WHEN to spawn, HOW to extract variables, WHAT to do with response |
| **Agent** | The PROMPT itself - what the sub-agent sees and does |

### Benefits

- **No duplication** - Each piece of info lives in one place
- **Clear ownership** - Skills own "when", agents own "what"
- **Easier maintenance** - Update prompt without touching spawn logic
- **Isolation enforced** - Agent folder has no "instructions for main agent"
