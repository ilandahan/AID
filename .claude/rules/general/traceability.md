# Traceability Preservation Rule

> Every claim must carry its source ID. Strip IDs and you break the chain of custody — every downstream phase loses the ability to trace requirements back to research.

---

## The Rule

Upstream AID artifacts tag findings with inline `[PREFIX-NUMBER]` IDs (e.g. `[BA-001]`, `[CR-002]`, `[PV-003]`, `[SM-007]`, `[GN-012]`, `[US-014]`, `[DM-005]`, `[NFR-009]`, `[API-011]`, `[EH-004]`, `[TS-006]`, `[RT-008]`, `[TA-002]`, `[ESM-013]`, `[CV-001]`, `[SC-005]`, `[SP-007]`, `[SCV-003]`, `[QD-002]`, `[LD-001]`, `[PLM-004]`, `[RR-006]`).

When you summarize, synthesize, aggregate, validate, or build on upstream content:

1. **Carry every cited ID forward verbatim, inline, in its original `[PREFIX-NUMBER]` form.** Never paraphrase a finding without keeping its ID.
2. **Tag every new finding you produce** with your own agent's prefix and sequential numbers (e.g. `[US-001]`, `[US-002]`).
3. **Use the actual IDs from the upstream artifacts you were given.** Do NOT use placeholder formats like `[source-id]`, `[research-id]`, `[PROJECT]-A-INT-XXX`, or generic citations like "research shows".
4. **If upstream IDs are missing**, flag the gap explicitly under a `⚠ CHAIN-OF-CUSTODY GAP` block at the top of your output. Do not silently drop them and do not invent IDs to fill the void.

## Why This Matters

- Phase 0 research IDs justify the PRD (Phase 1).
- PRD user-story IDs justify the tech spec (Phase 2).
- Tech-spec IDs justify the epics/sprints (Phase 3-4).
- All of the above justify launch decisions (Phase 5).

A single phase that strips IDs breaks every downstream traceability check and renders the chain-of-custody audit worthless.

## Validation

The handover-coverage metric in the pipeline evaluator measures `upstream_IDs_referenced / upstream_IDs_produced` per phase boundary. A score below 50% on any handover indicates this rule was not followed by the producing agent.
