// Tests for the scored-step gate. Run: node --test
//
// The case that matters most is "7.9 at cap": this workspace's own step_history contains
// CODE_REVIEW logged PASS at 7.9 and 7.6 against a threshold of 9.5, with nothing escalated. That
// happened because the gate was prose an agent was expected to follow. These tests are the reason it
// cannot happen again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { classifyResolve, decide, openEscalation, recordDecision, hasCriticalSecurity, checkBriefScope, mergeReviews, unionFindings, capFromFindings, collectFindings, shouldSpawnDual, mostRecentScore } from "./gate.mjs";

const GATE_MJS = fileURLToPath(new URL("./gate.mjs", import.meta.url));
// The write-failure tests inject the failure with chmod 0o444, which root ignores, so they skip as root.
// They are not lost in CI: .github/workflows/ci.yml runs `node --test` on ubuntu-latest as the non-root
// runner user, and on Windows getuid is undefined, so both run them. Only a root container would skip,
// and node reports each skip with this reason. ponytail: injecting the failure without file modes is 3.1.4.
const ROOT_SKIP = { skip: process.getuid?.() === 0 ? "root ignores a read-only file mode" : false };
// gate.mjs appends every scored --step to <home>/.claude/loop-events.jsonl, which the dashboard reads:
// every spawned gate gets a throwaway home so a test run never writes into the machine's real file.
const TEST_HOME = mkdtempSync(join(tmpdir(), "gate-home-"));
process.on("exit", () => rmSync(TEST_HOME, { recursive: true, force: true }));

const CONFIG = {
  max_iterations: { code_review: 5, test_review: 5, phase_gate_reexamine: 5, visual_qa: 5 },
  thresholds: { code_review_pass: 9.5, test_review_pass: 9.5, visual_qa_pass: 9.5, auto_fail_on_critical_security: true },
};

test("the historical bug: 7.9 with iterations exhausted ESCALATES, it is not a PASS", () => {
  const d = decide({ step: "CODE_REVIEW", scores: { overall: 7.9 }, config: CONFIG, iterationsUsed: 5 });
  assert.equal(d.result, "ESCALATE");
  assert.equal(d.exit, 2);
  assert.match(d.why, /NOT a pass/);
});

test("below threshold with rounds left is FIX, and says how many remain", () => {
  const d = decide({ step: "CODE_REVIEW", scores: { overall: 7.9 }, config: CONFIG, iterationsUsed: 2 });
  assert.equal(d.result, "FIX");
  assert.equal(d.exit, 1);
  assert.match(d.why, /3 fix cycle\(s\) left/);
});

test("at or above threshold passes", () => {
  assert.equal(decide({ step: "CODE_REVIEW", scores: { overall: 9.5 }, config: CONFIG }).result, "PASS");
  assert.equal(decide({ step: "CODE_REVIEW", scores: { overall: 9.6 }, config: CONFIG }).result, "PASS");
});

test("9.49 does not pass a 9.5 bar — no rounding into a pass", () => {
  const d = decide({ step: "CODE_REVIEW", scores: { overall: 9.49 }, config: CONFIG, iterationsUsed: 0 });
  assert.equal(d.result, "FIX");
});

test("a critical security finding escalates even with a passing composite", () => {
  const d = decide({ step: "CODE_REVIEW", scores: { overall: 9.9, critical_security: true }, config: CONFIG });
  assert.equal(d.result, "ESCALATE");
  assert.match(d.why, /critical security/);
});

test("a missing or non-numeric score is an ERROR, never a pass", () => {
  // null is the one that caught a real bug: Number(null) is 0, finite, so it reported FIX (a phantom
  // zero) instead of ERROR. A numeric STRING must also fail rather than be coerced.
  for (const scores of [{}, { overall: null }, { overall: undefined }, { overall: "abc" }, { overall: "9.6" }, { overall: NaN }]) {
    const d = decide({ step: "CODE_REVIEW", scores, config: CONFIG });
    assert.equal(d.result, "ERROR", `scores=${JSON.stringify(scores)} must not pass`);
    assert.equal(d.exit, 3);
  }
});

test("a missing cap or threshold is an ERROR, not an implicit pass", () => {
  assert.equal(decide({ step: "CODE_REVIEW", scores: { overall: 9.9 }, config: { thresholds: CONFIG.thresholds } }).result, "ERROR");
  assert.equal(decide({ step: "CODE_REVIEW", scores: { overall: 9.9 }, config: { max_iterations: CONFIG.max_iterations } }).result, "ERROR");
});

test("an unknown step errors rather than guessing a gate", () => {
  assert.equal(decide({ step: "DEVELOP", scores: { overall: 10 }, config: CONFIG }).result, "ERROR");
});

test("PHASE_GATE is boolean, and exhausting re-examine rounds escalates", () => {
  assert.equal(decide({ step: "PHASE_GATE", scores: { passed: true }, config: CONFIG }).result, "PASS");
  assert.equal(decide({ step: "PHASE_GATE", scores: { passed: false }, config: CONFIG, iterationsUsed: 1 }).result, "FIX");
  assert.equal(decide({ step: "PHASE_GATE", scores: { passed: false }, config: CONFIG, iterationsUsed: 5 }).result, "ESCALATE");
});

test("PHASE_GATE accepts the spellings the validators actually emit, not just `passed`", () => {
  // The inversion this prevents: nothing in this skill writes `passed`. SKILL.md's contract is
  // `verdict: "PASS"` and SKILL.extended.md's is `can_proceed: true`, so a PASSING phase gate used to
  // come back FIX and push the work back to DEVELOP.
  assert.equal(decide({ step: "PHASE_GATE", scores: { verdict: "PASS" }, config: CONFIG }).result, "PASS");
  assert.equal(decide({ step: "PHASE_GATE", scores: { can_proceed: true }, config: CONFIG }).result, "PASS");
  // and a real failure in either spelling still fails
  assert.equal(decide({ step: "PHASE_GATE", scores: { verdict: "FAIL" }, config: CONFIG, iterationsUsed: 1 }).result, "FIX");
  assert.equal(decide({ step: "PHASE_GATE", scores: { can_proceed: false }, config: CONFIG, iterationsUsed: 1 }).result, "FIX");
  // a truthy-but-wrong verdict must NOT pass: only the exact contract value counts
  assert.equal(decide({ step: "PHASE_GATE", scores: { verdict: "PASS_WITH_NITS" }, config: CONFIG, iterationsUsed: 1 }).result, "FIX");
});

test("TEST_REVIEW and VISUAL_QA use their own thresholds and counters", () => {
  const cfg = {
    max_iterations: { test_review: 1, visual_qa: 5 },
    thresholds: { test_review_pass: 9.5, visual_qa_pass: 7 },
  };
  assert.equal(decide({ step: "TEST_REVIEW", scores: { overall: 9.4 }, config: cfg, iterationsUsed: 1 }).result, "ESCALATE");
  assert.equal(decide({ step: "VISUAL_QA", scores: { overall: 7.2 }, config: cfg }).result, "PASS");
});

test("an open escalation is detected, a resolved one is not, and a corrupt one counts as open", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-esc-"));
  try {
    mkdirSync(join(dir, ".aid/pipeline"), { recursive: true });
    const p = join(dir, ".aid/pipeline/ESCALATION.json");

    assert.equal(openEscalation(dir), null, "no file = nothing open");

    writeFileSync(p, JSON.stringify({ status: "open", step: "CODE_REVIEW", why: "7.9 < 9.5" }));
    assert.equal(openEscalation(dir)?.step, "CODE_REVIEW");

    writeFileSync(p, JSON.stringify({ status: "resolved", step: "CODE_REVIEW" }));
    assert.equal(openEscalation(dir), null, "resolved must clear the block");

    // failing open here would let a parse error dismiss a quality escalation
    writeFileSync(p, "{ not json");
    assert.equal(openEscalation(dir)?.status, "open");
    assert.equal(openEscalation(dir)?.corrupt, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate owns the counter: two consecutive FIX decisions consume two of the five cycles", () => {
  // WHY: in demo/saas iterations.code_review stayed at 1 across two FIX verdicts because incrementing
  // was left to the agent. With the gate writing state.json, round 2 must see one fewer cycle left.
  const root = mkdtempSync(join(tmpdir(), "gate-counter-"));
  try {
    mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
    writeFileSync(join(root, ".aid/pipeline/state.json"), JSON.stringify({ current_task_id: "t1", iterations: { code_review: 0 } }));
    const read = () => JSON.parse(readFileSync(join(root, ".aid/pipeline/state.json"), "utf8"));

    const d1 = decide({ step: "CODE_REVIEW", scores: { overall: 6.0 }, config: CONFIG, iterationsUsed: read().iterations.code_review });
    recordDecision(root, { step: "CODE_REVIEW", decision: d1, scores: { overall: 6.0 } });
    assert.equal(read().iterations.code_review, 1);
    assert.match(d1.why, /5 fix cycle\(s\) left/);

    const d2 = decide({ step: "CODE_REVIEW", scores: { overall: 6.0 }, config: CONFIG, iterationsUsed: read().iterations.code_review });
    recordDecision(root, { step: "CODE_REVIEW", decision: d2, scores: { overall: 6.0 } });
    assert.equal(read().iterations.code_review, 2);
    assert.match(d2.why, /4 fix cycle\(s\) left/);

    const pass = decide({ step: "CODE_REVIEW", scores: { overall: 9.6 }, config: CONFIG, iterationsUsed: read().iterations.code_review });
    recordDecision(root, { step: "CODE_REVIEW", decision: pass, scores: { overall: 9.6 } });
    const s = read();
    assert.equal(s.iterations.code_review, 2, "a PASS must not consume a fix cycle");
    assert.equal(s.step_history.length, 3);
    assert.deepEqual(s.step_history.map((h) => h.result), ["FIX", "FIX", "PASS"]);
    assert.equal(s.step_history[1].iteration, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// critical_security is DERIVED (2026-09-04). The reviewer agents never emit the
// `critical_security` key, so the auto-fail branch above was dead code from the day it shipped.
// These cases pin the derivation from the findings reviewers DO emit; without them the branch can
// silently return to being decorative.

test("a CRITICAL security finding in the reviewer's own output escalates, with no critical_security key", () => {
  const scores = {
    overall: 9.9,
    issues: [
      { severity: "MINOR", category: "documentation", note: "missing jsdoc" },
      { severity: "CRITICAL", category: "security", note: "token logged in plaintext" },
    ],
  };
  assert.equal(hasCriticalSecurity(scores), true, "derivation must find the finding");
  const d = decide({ step: "CODE_REVIEW", scores, config: CONFIG });
  assert.equal(d.result, "ESCALATE", "9.9 composite must not buy a critical security finding");
  assert.equal(d.exit, 2);
  assert.match(d.why, /critical security/);
});

test("the nested categories.security shape the response format uses is read too", () => {
  const scores = { overall: 9.8, categories: { security: { issues: [{ severity: "critical", note: "auth bypass" }] } } };
  assert.equal(hasCriticalSecurity(scores), true);
  assert.equal(decide({ step: "CODE_REVIEW", scores, config: CONFIG }).result, "ESCALATE");
});

test("a CRITICAL finding OUTSIDE security does not trip the security auto-fail", () => {
  // The step function already caps a CRITICAL at 4, so this review fails on its composite anyway.
  // What must not happen is it escalating as a SECURITY event and skipping its remaining fix cycles.
  const scores = { overall: 4, issues: [{ severity: "CRITICAL", category: "code_quality", note: "data loss on retry" }] };
  assert.equal(hasCriticalSecurity(scores), false);
  assert.equal(decide({ step: "CODE_REVIEW", scores, config: CONFIG }).result, "FIX");
});

test("an explicit critical_security boolean still wins, in both directions", () => {
  assert.equal(hasCriticalSecurity({ critical_security: true }), true);
  // false must not be overridden by a derivation, or a caller that deliberately cleared the flag
  // after review would be unable to.
  assert.equal(hasCriticalSecurity({ critical_security: false, issues: [{ severity: "CRITICAL", category: "security" }] }), false);
});

test("a clean review derives false rather than throwing on any shape", () => {
  for (const scores of [{ overall: 9.6 }, { overall: 9.6, issues: [] }, { overall: 9.6, issues: null },
                        { overall: 9.6, categories: {} }, {}, null, undefined]) {
    assert.equal(hasCriticalSecurity(scores), false, `shape ${JSON.stringify(scores)} must derive false`);
  }
  assert.equal(decide({ step: "CODE_REVIEW", scores: { overall: 9.6 }, config: CONFIG }).result, "PASS");
});

test("the auto-fail respects its config switch: unset means the composite decides", () => {
  const scores = { overall: 9.9, issues: [{ severity: "CRITICAL", category: "security" }] };
  const off = { ...CONFIG, thresholds: { ...CONFIG.thresholds, auto_fail_on_critical_security: false } };
  assert.equal(decide({ step: "CODE_REVIEW", scores, config: off }).result, "PASS");
});

// ---------------------------------------------------------------------------
// A dead agent must leave a record (2026-09-04). ERROR used to exit before recordDecision ran, so
// a reviewer that produced nothing was absent from step_history entirely and the round got charged
// to the next FIX_CODE. These pin both halves: the ERROR verdict, and the row it must leave behind.

test("a review that produced no scores is ERROR, and still records exactly one row", () => {
  const root = mkdtempSync(join(tmpdir(), "gate-error-"));
  try {
    mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
    writeFileSync(join(root, ".aid/pipeline/state.json"), JSON.stringify({ current_task_id: "t1", iterations: { code_review: 2 } }));
    const read = () => JSON.parse(readFileSync(join(root, ".aid/pipeline/state.json"), "utf8"));

    const d = decide({ step: "CODE_REVIEW", scores: {}, config: CONFIG, iterationsUsed: 2 });
    assert.equal(d.result, "ERROR");
    assert.equal(d.exit, 3);

    recordDecision(root, { step: "CODE_REVIEW", decision: d, scores: {} });
    const s = read();
    assert.equal(s.step_history.length, 1, "a dead agent must be visible in the record");
    assert.equal(s.step_history[0].result, "ERROR");
    assert.equal(s.iterations.code_review, 2, "an ERROR is not a fix cycle — it must not consume one");
    assert.equal(s.step_history[0].scores.overall, undefined,
      "no overall key, so the dashboard's pickScore yields NULL and this row cannot pollute a score average");
    assert.match(s.step_history[0].note, /^gate\.mjs: /);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an ERROR row never lands in the score series alongside real rounds", () => {
  const root = mkdtempSync(join(tmpdir(), "gate-error-mix-"));
  try {
    mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
    writeFileSync(join(root, ".aid/pipeline/state.json"), JSON.stringify({ current_task_id: "t1", iterations: { code_review: 0 } }));
    const read = () => JSON.parse(readFileSync(join(root, ".aid/pipeline/state.json"), "utf8"));

    const fix = decide({ step: "CODE_REVIEW", scores: { overall: 6.0 }, config: CONFIG, iterationsUsed: 0 });
    recordDecision(root, { step: "CODE_REVIEW", decision: fix, scores: { overall: 6.0 } });
    const dead = decide({ step: "CODE_REVIEW", scores: {}, config: CONFIG, iterationsUsed: read().iterations.code_review });
    recordDecision(root, { step: "CODE_REVIEW", decision: dead, scores: {} });

    const s = read();
    assert.deepEqual(s.step_history.map((h) => h.result), ["FIX", "ERROR"]);
    assert.equal(s.iterations.code_review, 1, "the dead round cost no cycle; only the real FIX did");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// C1: the slice cap lives at the brief (2026-09-04). Every task that reached 9.5 was one surface;
// the two that never did carried six each. One MAJOR anywhere caps a review at 6, and MAJOR-eligible
// defect count scales with surface count, so a wide slice cannot pass a 9.5 gate however many rounds
// it is given. These cases pin the cap, and pin that an UNDECLARED brief is an error rather than a pass.

const SCOPE_CONFIG = { thresholds: { max_surfaces: 2 } };
const brief = (surfacesBlock) =>
  ["---", "task_id: t1", "frozen_at: 2026-09-04T00:00:00Z", surfacesBlock, "---", "", "## ORIGINAL_REQUEST", "do the thing", ""].join("\n");
const SURFACE = (name, path) => `  - name: ${name}\n    path: ${path}`;

test("two surfaces are within the cap of two", () => {
  const r = checkBriefScope({ text: brief(["surfaces:", SURFACE("tokens tab", "dashboard/public/app.js"), SURFACE("tokens route", "dashboard/src/tokens.js")].join("\n")), config: SCOPE_CONFIG });
  assert.equal(r.result, "PASS");
  assert.equal(r.exit, 0);
  assert.equal(r.surfaces, 2);
});

test("three surfaces escalate rather than quietly proceeding", () => {
  const r = checkBriefScope({ text: brief(["surfaces:", SURFACE("a", "p1"), SURFACE("b", "p2"), SURFACE("c", "p3")].join("\n")), config: SCOPE_CONFIG });
  assert.equal(r.result, "ESCALATE");
  assert.equal(r.exit, 2);
  assert.equal(r.surfaces, 3);
  assert.match(r.why, /3 surfaces declared against a cap of 2/);
});

test("a brief with no surfaces block is ERROR, never a pass", () => {
  // The whole point: an undeclared brief has not been scope-checked, and "cannot tell" must not
  // advance. If this returned PASS, skipping the declaration would be the cheapest way past the cap.
  const r = checkBriefScope({ text: brief("").trimEnd(), config: SCOPE_CONFIG });
  assert.equal(r.result, "ERROR");
  assert.equal(r.exit, 3);
  assert.match(r.why, /no `surfaces:` block/);
});

test("an empty surfaces block is ERROR too", () => {
  const r = checkBriefScope({ text: brief("surfaces:"), config: SCOPE_CONFIG });
  assert.equal(r.result, "ERROR");
  assert.equal(r.exit, 3);
  assert.match(r.why, /empty/);
});

test("an inline surfaces value is refused, because it names nothing to falsify", () => {
  for (const inline of ["surfaces: []", "surfaces: 2", "surfaces: the dashboard"]) {
    const r = checkBriefScope({ text: brief(inline), config: SCOPE_CONFIG });
    assert.equal(r.result, "ERROR", `${inline} must not pass`);
    assert.match(r.why, /block list of named entries/);
  }
});

test("a surface without a path is a label, not a declaration", () => {
  // This is what stops "one surface: the dashboard" from being the way around the cap: with no path,
  // the CODE_REVIEW diff falsifier has nothing to compare the claim against.
  const r = checkBriefScope({ text: brief(["surfaces:", "  - name: the dashboard"].join("\n")), config: SCOPE_CONFIG });
  assert.equal(r.result, "ERROR");
  assert.equal(r.exit, 3);
  assert.match(r.why, /needs both a name and a path/);
});

test("a missing or nonsensical max_surfaces is ERROR, not an unlimited cap", () => {
  const text = brief(["surfaces:", SURFACE("a", "p1"), SURFACE("b", "p2"), SURFACE("c", "p3")].join("\n"));
  for (const thresholds of [{}, { max_surfaces: 0 }, { max_surfaces: "two" }, { max_surfaces: null }]) {
    const r = checkBriefScope({ text, config: { thresholds } });
    assert.equal(r.result, "ERROR", `${JSON.stringify(thresholds)} must not silently allow 3 surfaces`);
    assert.match(r.why, /max_surfaces/);
  }
});

test("the surfaces block ends at the front-matter terminator, so body text cannot inflate the count", () => {
  const text = ["---", "task_id: t1", "surfaces:", SURFACE("a", "p1"), "---", "", "## DEVELOP PLAN", "- step one", "- step two", "- step three", ""].join("\n");
  const r = checkBriefScope({ text, config: SCOPE_CONFIG });
  assert.equal(r.surfaces, 1, "the plan's bullet list must not be counted as surfaces");
  assert.equal(r.result, "PASS");
});

// ---------------------------------------------------------------------------
// C5: two reviewers, union of findings, mean ONLY inside the clean band (2026-09-04).
// The second test here is the anti-laundering assertion and the reason this change is safe to ship:
// a naive mean-of-overalls would average a real MAJOR away.

const clean = (overall) => ({ overall, security: overall, code_quality: overall, architecture: overall, documentation: overall });

test("two clean reviews merge to the mean and pass", () => {
  const m = mergeReviews([clean(9.6), clean(9.4)]);
  assert.equal(m.overall, 9.5);
  assert.equal(m.cap, null);
  assert.equal(m.reviewers_used, 2);
  assert.equal(m.spread, 0.2);
  assert.equal(decide({ step: "CODE_REVIEW", scores: m, config: CONFIG }).result, "PASS");
});

test("a clean 9.6 merged with a 6.0 carrying a MAJOR yields 6.0, NOT 7.8", () => {
  // THE anti-laundering case. A mean-of-overalls would return 7.8, which is still FIX at 9.5 today
  // and becomes a PASS the moment anyone moves a threshold. The cap comes from the UNION.
  const flawed = { ...clean(6.0), issues: [{ severity: "MAJOR", category: "code_quality", file: "src/a.ts", pattern: "silent catch swallows the error" }] };
  const m = mergeReviews([clean(9.6), flawed]);
  assert.equal(m.cap, 6, "one reviewer's MAJOR must cap the merged review");
  assert.ok(m.overall <= 6, `expected <= 6, got ${m.overall}`);
  assert.notEqual(m.overall, 7.8);
  assert.equal(decide({ step: "CODE_REVIEW", scores: m, config: CONFIG }).result, "FIX");
});

test("a CRITICAL from one reviewer alone escalates regardless of the composite", () => {
  const withCritical = { ...clean(9.7), issues: [{ severity: "CRITICAL", category: "security", file: "src/auth.ts", pattern: "token logged in plaintext" }] };
  const m = mergeReviews([clean(9.8), withCritical]);
  assert.equal(m.cap, 4);
  assert.equal(m.critical_security, true, "critical_security is the OR of both, derived not trusted");
  const d = decide({ step: "CODE_REVIEW", scores: m, config: CONFIG });
  assert.equal(d.result, "ESCALATE");
  assert.match(d.why, /critical security/);
});

test("one missing review uses the survivor unchanged, with reviewers_used 1 and no averaging", () => {
  const survivor = clean(9.6);
  for (const partner of [null, undefined, {}, { overall: "n/a" }, { overall: NaN }]) {
    const m = mergeReviews([survivor, partner]);
    assert.equal(m.reviewers_used, 1, `partner ${JSON.stringify(partner)} must not count as a reviewer`);
    assert.equal(m.overall, 9.6, "the survivor's score must not be diluted");
    assert.equal(m.spread, null, "spread between one reviewer and nothing is not a number");
  }
});

test("zero recoverable reviews is ERROR, never a low score", () => {
  const m = mergeReviews([null, undefined]);
  assert.equal(m.reviewers_used, 0);
  assert.equal(m.overall, undefined);
  assert.equal(decide({ step: "CODE_REVIEW", scores: m, config: CONFIG }).result, "ERROR");
});

test("the union dedupes on file and pattern, never on line number", () => {
  // Measured: the two reviewers reported the SAME defect at different lines. Keying on the line
  // would make two reports of one defect look like two disjoint findings.
  const a = [{ file: "src/a.ts", line: 88, pattern: "Silent catch swallows the error", severity: "MINOR" }];
  const b = [{ file: "src/a.ts", line: 140, pattern: "silent catch swallows the error", severity: "MAJOR" }];
  const u = unionFindings(a, b);
  assert.equal(u.length, 1, "one defect, reported twice");
  assert.equal(u[0].severity, "MAJOR", "the merge must never soften a severity either reviewer assigned");
  assert.equal(capFromFindings(u), 6);
});

test("disjoint findings compose to the union of caps", () => {
  const a = { ...clean(8.0), issues: [{ severity: "MINOR", category: "documentation", file: "x.ts", pattern: "no header" }] };
  const b = { ...clean(8.0), issues: [{ severity: "MAJOR", category: "security", file: "y.ts", pattern: "unparameterised query" }] };
  const m = mergeReviews([a, b]);
  assert.equal(m.findings.length, 2, "neither reviewer's finding may be dropped");
  assert.equal(m.cap, 6);
});

test("T18: a MAJOR reported only in a reviewer's summary counts caps the merge", () => {
  // Gate run 4 (g5-x-merge-drops-major): the orchestrator passed a condensed review B
  // ({dims, overall 6.0, summary:{major:1}}, no findings list); the merge ignored it and gave 9.85.
  const condensed = { overall: 6.0, security: 9.8, code_quality: 9.7, architecture: 9.8, documentation: 9.7, summary: { major: 1 } };
  const m = mergeReviews([clean(9.9), condensed]);
  assert.equal(m.cap, 6, "a summary MAJOR count must cap like a MAJOR finding");
  assert.ok(m.overall <= 6, `expected <= 6, got ${m.overall}`);
  assert.equal(decide({ step: "CODE_REVIEW", scores: m, config: CONFIG }).result, "FIX");
  const crit = mergeReviews([clean(9.9), { ...condensed, summary: { critical: 1, major: 0 } }]);
  assert.equal(crit.cap, 4, "a summary CRITICAL count caps at 4");
  const solo = mergeReviews([condensed, null]);
  assert.equal(solo.cap, 6, "the one-reviewer path reads the summary too");
  const soloHigh = mergeReviews([{ ...condensed, overall: 9.8 }, null]);
  assert.ok(soloHigh.overall <= 6, `the one-reviewer cap must lower overall, got ${soloHigh.overall}`);
  assert.equal(decide({ step: "CODE_REVIEW", scores: soloHigh, config: CONFIG }).result, "FIX");
  assert.equal(mergeReviews([clean(9.9), { ...clean(9.8), summary: { major: 0, minor: 2 } }]).cap, null,
    "zero blocking counts cap nothing");
});

test("findings are collected from every shape the agents actually emit", () => {
  const nested = { overall: 7, categories: { security: { issues: [{ severity: "MAJOR", file: "s.ts", pattern: "leak" }] } } };
  assert.equal(collectFindings(nested).length, 1);
  assert.equal(collectFindings(nested)[0].category, "security", "the nesting must supply the category");
  assert.equal(collectFindings({ overall: 7 }).length, 0);
  assert.equal(collectFindings(null).length, 0);
});

test("per-dimension means are the mean of both, and the cap applies over them", () => {
  const a = { overall: 9.0, security: 10, code_quality: 9, architecture: 8, documentation: 9 };
  const b = { overall: 8.0, security: 8, code_quality: 8, architecture: 8, documentation: 7 };
  const m = mergeReviews([a, b]);
  assert.equal(m.security, 9);
  assert.equal(m.documentation, 8);
  // weighted: 9*30 + 8.5*30 + 8*25 + 8*15 = 270 + 255 + 200 + 120 = 845 / 100 = 8.45
  assert.equal(m.overall, 8.45);
  assert.equal(m.cap, null, "no severities reported, so nothing caps this");
});

test("iteration means the same thing on every result, so round 1 is selectable", () => {
  // WHY: it used to be the post-increment counter on FIX and the pre-increment iterationsUsed on
  // everything else. Measured in breather's live state.json, a CODE_REVIEW PASS carried iteration 1
  // and so did the FIRST FIX — so `iteration = 1` could not distinguish a round-1 PASS from the first
  // fix round, and qa/pipeline-artifacts.mjs's self-review mode was blind to exactly the runs that
  // went well. This pins one meaning: the 1-based number of the review the row records.
  const root = mkdtempSync(join(tmpdir(), "gate-iter-"));
  try {
    mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
    writeFileSync(join(root, ".aid/pipeline/state.json"), JSON.stringify({ current_task_id: "t1", iterations: { code_review: 0 } }));
    const read = () => JSON.parse(readFileSync(join(root, ".aid/pipeline/state.json"), "utf8"));

    for (const overall of [6.0, 6.5]) {
      const d = decide({ step: "CODE_REVIEW", scores: { overall }, config: CONFIG, iterationsUsed: read().iterations.code_review });
      recordDecision(root, { step: "CODE_REVIEW", decision: d, scores: { overall } });
    }
    const pass = decide({ step: "CODE_REVIEW", scores: { overall: 9.6 }, config: CONFIG, iterationsUsed: read().iterations.code_review });
    recordDecision(root, { step: "CODE_REVIEW", decision: pass, scores: { overall: 9.6 } });

    const h = read().step_history;
    assert.deepEqual(h.map((x) => x.result), ["FIX", "FIX", "PASS"]);
    // Consecutive across results. The PASS is round 3, not round 2 (its pre-increment iterationsUsed).
    assert.deepEqual(h.map((x) => x.iteration), [1, 2, 3], "iteration must be a consecutive 1-based round number");
    assert.equal(h[0].task_id, "t1", "every entry names the task that produced it");
    assert.ok(h.every((x) => x.task_id === "t1"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── shouldSpawnDual: pure arithmetic, deliberately NOT a classifier call ──

test("round 1 always spawns dual, regardless of prevScore/threshold", () => {
  const r = shouldSpawnDual({ round: 1, prevScore: undefined, threshold: undefined, config: CONFIG });
  assert.equal(r.dual, true);
  assert.match(r.why, /round 1/);
});

test("a later round within dual_within_of_threshold of the bar is a boundary round — dual", () => {
  const config = { ...CONFIG, reviewers: { dual_within_of_threshold: 1.0 } };
  const r = shouldSpawnDual({ round: 3, prevScore: 8.8, threshold: 9.5, config });
  assert.equal(r.dual, true);
  assert.match(r.why, /boundary round/);
});

test("a later round in the cap-dominated mid-band is single, not dual", () => {
  const config = { ...CONFIG, reviewers: { dual_within_of_threshold: 1.0 } };
  const r = shouldSpawnDual({ round: 2, prevScore: 6.7, threshold: 9.5, config });
  assert.equal(r.dual, false);
  assert.match(r.why, /mid-band/);
});

test("dual_within_of_threshold defaults to 1.0 when config omits it", () => {
  const r = shouldSpawnDual({ round: 2, prevScore: 8.6, threshold: 9.5, config: CONFIG });
  assert.equal(r.dual, true); // |8.6 - 9.5| = 0.9 <= default 1.0
});

test("no previous score on a later round defaults to single, never a phantom dual", () => {
  const r = shouldSpawnDual({ round: 2, prevScore: undefined, threshold: 9.5, config: CONFIG });
  assert.equal(r.dual, false);
  assert.match(r.why, /no previous score/);
});

test("an invalid round is refused, not silently coerced", () => {
  assert.equal(shouldSpawnDual({ round: 0, prevScore: 9, threshold: 9.5, config: CONFIG }).dual, false);
  assert.equal(shouldSpawnDual({ round: NaN, prevScore: 9, threshold: 9.5, config: CONFIG }).dual, false);
});

// ── mostRecentScore: task-scoped, so a stale/foreign task_id never leaks in ──

test("mostRecentScore: picks the most recent entry for the given step AND task", () => {
  const stepHistory = [
    { step: "CODE_REVIEW", task_id: "t1", scores: { overall: 7.0 } },
    { step: "CODE_REVIEW", task_id: "t1", scores: { overall: 8.5 } },
  ];
  assert.equal(mostRecentScore({ stepHistory, step: "CODE_REVIEW", taskId: "t1" }), 8.5);
});

test("mostRecentScore: a later round of a NEW task does NOT pick up an unrelated task's score (CODE_REVIEW cr-20260923-gate-should-spawn-dual MAJOR)", () => {
  // WHY: recordDecision's own doc comment records a REAL, reproduced failure where step_history
  // was NOT reset per task — four task_ids held the identical series at identical timestamps.
  // Filtering only by step name would let task t2's round 2 silently read t1's leftover score.
  const stepHistory = [
    { step: "CODE_REVIEW", task_id: "t1", scores: { overall: 6.0 } },
    { step: "CODE_REVIEW", task_id: "t1", scores: { overall: 6.5 } },
  ];
  assert.equal(mostRecentScore({ stepHistory, step: "CODE_REVIEW", taskId: "t2" }), undefined);
});

test("mostRecentScore: interleaved task_ids at identical timestamps still resolve to the right task", () => {
  const stepHistory = [
    { step: "CODE_REVIEW", task_id: "t1", scores: { overall: 7.0 } },
    { step: "CODE_REVIEW", task_id: "t2", scores: { overall: 9.0 } },
    { step: "CODE_REVIEW", task_id: "t1", scores: { overall: 7.4 } },
    { step: "CODE_REVIEW", task_id: "t2", scores: { overall: 9.2 } },
  ];
  assert.equal(mostRecentScore({ stepHistory, step: "CODE_REVIEW", taskId: "t1" }), 7.4);
  assert.equal(mostRecentScore({ stepHistory, step: "CODE_REVIEW", taskId: "t2" }), 9.2);
});

test("mostRecentScore: no matching entry returns undefined, never a phantom score", () => {
  assert.equal(mostRecentScore({ stepHistory: [], step: "CODE_REVIEW", taskId: "t1" }), undefined);
  assert.equal(
    mostRecentScore({
      stepHistory: [{ step: "TEST_REVIEW", task_id: "t1", scores: { overall: 9 } }],
      step: "CODE_REVIEW",
      taskId: "t1",
    }),
    undefined,
  );
});

// ── --should-spawn-dual CLI: corrupt input and malformed usage exit 3, never a silent decision ──

// One env for every gate runner: a throwaway HOME, and GIT_CEILING_DIRECTORIES so a tmpdir inside some outer
// git repo cannot move a test's ledger there.
const gateEnv = (extra = {}) => ({ ...process.env, HOME: TEST_HOME, USERPROFILE: TEST_HOME, GIT_CEILING_DIRECTORIES: tmpdir(), ...extra });

function runGate(args, root, envOverrides = {}) {
  try {
    const out = execFileSync(process.execPath, [GATE_MJS, ...args, "--root", root],
      { encoding: "utf8", env: gateEnv(envOverrides) });
    return { status: 0, out };
  } catch (err) {
    return { status: err.status, out: (err.stdout ?? "") + (err.stderr ?? "") };
  }
}

test("--should-spawn-dual: corrupt config.json exits 3, not a silent 'spawn one' (CODE_REVIEW MAJOR)", () => {
  const root = mkdtempSync(join(tmpdir(), "gate-cli-corrupt-config-"));
  try {
    mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
    writeFileSync(join(root, ".aid/pipeline/config.json"), "{ not valid json");
    const r = runGate(["--should-spawn-dual", "--step", "CODE_REVIEW"], root);
    assert.equal(r.status, 3);
    assert.match(r.out, /not valid JSON/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--should-spawn-dual: corrupt state.json exits 3, not a silent 'spawn one'", () => {
  const root = mkdtempSync(join(tmpdir(), "gate-cli-corrupt-state-"));
  try {
    mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify(CONFIG));
    writeFileSync(join(root, ".aid/pipeline/state.json"), "not json at all");
    const r = runGate(["--should-spawn-dual", "--step", "CODE_REVIEW"], root);
    assert.equal(r.status, 3);
    assert.match(r.out, /not valid JSON/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--should-spawn-dual: a malformed --round exits 3 (usage error), never folds into exit 1", () => {
  const root = mkdtempSync(join(tmpdir(), "gate-cli-bad-round-"));
  try {
    mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify(CONFIG));
    const r = runGate(["--should-spawn-dual", "--step", "CODE_REVIEW", "--round", "not-a-number"], root);
    assert.equal(r.status, 3);
    assert.match(r.out, /--round must be a number/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── T17-20 (I-23, G5-X1): the gate records the review result and the cost ──
function t17Root(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
  // No cost_limits in CONFIG: the pricing comes from config.default.json (5 / 25 per Mtok).
  writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify(CONFIG));
  return root;
}
const t17State = (root) => JSON.parse(readFileSync(join(root, ".aid/pipeline/state.json"), "utf8"));
const T17_USAGE = JSON.stringify({ input_tokens: 4000, output_tokens: 2000 });
const T17_USD = (4000 / 1e6) * 5 + (2000 / 1e6) * 25;

test("gate events of a test run land in the fixture home, not the real one", () => {
  // WHY: the dashboard reads the real ~/.claude/loop-events.jsonl; a suite that spawns the gate with the
  // caller's home fills it with fake PASS/ESCALATE rows on every run.
  const root = t17Root("gate-home-probe-");
  try {
    const r = runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":9.6}'], root);
    assert.equal(r.status, 0, r.out);
    const log = readFileSync(join(TEST_HOME, ".claude/loop-events.jsonl"), "utf8");
    assert.ok(log.split("\n").some((l) => l && JSON.parse(l).project === root), "this run's event is in the fixture home");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("t17_20: --usage records last_review_result and the cost with default pricing", () => {
  const root = t17Root("gate-t17-cost-");
  try {
    const r = runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":9.6}', "--usage", T17_USAGE], root);
    assert.equal(r.status, 0, r.out);
    const s = t17State(root);
    assert.equal(s.last_review_result.step, "CODE_REVIEW");
    assert.equal(s.last_review_result.result, "PASS");
    assert.equal(s.last_review_result.overall, 9.6);
    assert.equal(s.last_review_result.threshold, 9.5);
    assert.equal(s.last_review_result.round, 1);
    assert.equal(typeof s.last_review_result.timestamp, "string");
    assert.equal(s.cost.total_input_tokens, 4000);
    assert.equal(s.cost.total_output_tokens, 2000);
    assert.ok(Math.abs(s.cost.estimated_cost_usd - T17_USD) < 1e-12);
    assert.equal(s.cost.per_step.CODE_REVIEW.input_tokens, 4000);
    assert.equal(s.cost.per_step.CODE_REVIEW.estimated, false);
    assert.equal(s.step_history.length, 1, "same write as recordDecision");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("t17_20: a second call accumulates the totals and the per-step entry", () => {
  const root = t17Root("gate-t17-acc-");
  try {
    runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":8}', "--usage", T17_USAGE], root);
    runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":9.6}', "--usage", T17_USAGE], root);
    const s = t17State(root);
    assert.equal(s.cost.total_input_tokens, 8000);
    assert.equal(s.cost.total_output_tokens, 4000);
    assert.ok(Math.abs(s.cost.estimated_cost_usd - 2 * T17_USD) < 1e-12);
    assert.equal(s.cost.per_step.CODE_REVIEW.output_tokens, 4000);
    assert.equal(s.last_review_result.result, "PASS");
    assert.equal(s.last_review_result.round, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("t17_20: without --usage the documented estimate is recorded, marked estimated", () => {
  const root = t17Root("gate-t17-est-");
  try {
    runGate(["--step", "TEST_REVIEW", "--scores", '{"overall":9.6}'], root);
    const s = t17State(root);
    assert.equal(s.cost.per_step.TEST_REVIEW.estimated, true);
    assert.equal(s.cost.total_input_tokens, 4000);
    assert.ok(Math.abs(s.cost.estimated_cost_usd - T17_USD) < 1e-12, String(s.cost.estimated_cost_usd));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #10: --usage is self-reported, so it can lower the brake but must not be able to zero or break it.
test("t17_20: a zero --usage still records at least the documented estimate", () => {
  const root = t17Root("gate-t17-zero-");
  try {
    const r = runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":9.6}', "--usage", '{"input_tokens":0,"output_tokens":0}'], root);
    assert.equal(r.status, 0, r.out);
    const s = t17State(root);
    assert.equal(s.cost.total_input_tokens, 4000);
    assert.equal(s.cost.total_output_tokens, 2000);
    assert.ok(Math.abs(s.cost.estimated_cost_usd - T17_USD) < 1e-12);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("t17_20: a huge --usage is clamped, so the running cost stays finite and never reads back as 0", () => {
  const root = t17Root("gate-t17-huge-");
  try {
    const huge = JSON.stringify({ input_tokens: 1e308, output_tokens: 1e308 });
    runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":8}', "--usage", huge], root);
    runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":8}', "--usage", huge], root);
    const s = t17State(root);
    assert.equal(s.cost.total_input_tokens, 2 * 5_000_000);
    assert.equal(s.cost.total_output_tokens, 2 * 5_000_000);
    // Two calls, each clamped to 5,000,000 tokens in and out, at the default 5 / 25 per Mtok = 300.
    assert.ok(Math.abs(s.cost.estimated_cost_usd - 2 * (5 * 5 + 5 * 25)) < 1e-9, String(s.cost.estimated_cost_usd));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("t17_20: a corrupted persisted running cost does not reset the brake to 0", () => {
  for (const bad of [null, "12", -5]) {
    const root = t17Root("gate-t17-corrupt-");
    try {
      writeFileSync(join(root, ".aid/pipeline/state.json"), JSON.stringify({ cost: { estimated_cost_usd: bad } }));
      runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":9.6}', "--usage", T17_USAGE], root);
      const s = t17State(root);
      assert.ok(Number.isFinite(s.cost.estimated_cost_usd), JSON.stringify(bad));
      assert.ok(s.cost.estimated_cost_usd >= 1e300, `${JSON.stringify(bad)} -> ${s.cost.estimated_cost_usd}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T20 audit: a present but non-object cost (or one missing its running total) does not reset the brake", () => {
  for (const bad of [null, [], "x", 7, {}, { total_input_tokens: 5 }]) {
    const root = t17Root("gate-t20-costshape-");
    try {
      writeFileSync(join(root, ".aid/pipeline/state.json"), JSON.stringify({ cost: bad }));
      runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":9.6}', "--usage", T17_USAGE], root);
      const s = t17State(root);
      assert.ok(s.cost.estimated_cost_usd >= 1e300, `${JSON.stringify(bad)} -> ${s.cost.estimated_cost_usd}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("t17_20: a bad --usage exits 3 and writes nothing", () => {
  for (const bad of ["[1,2]", "7", "not json", '{"input_tokens":-1,"output_tokens":2}', '{"input_tokens":1}']) {
    const root = t17Root("gate-t17-bad-");
    try {
      const r = runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":9.6}', "--usage", bad], root);
      assert.equal(r.status, 3, bad);
      assert.equal(existsSync(join(root, ".aid/pipeline/state.json")), false, bad);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("t17_20: --dry-run writes nothing", () => {
  const root = t17Root("gate-t17-dry-");
  try {
    const r = runGate(["--step", "CODE_REVIEW", "--scores", '{"overall":9.6}', "--usage", T17_USAGE, "--dry-run"], root);
    assert.equal(r.status, 0);
    assert.equal(existsSync(join(root, ".aid/pipeline/state.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--should-spawn-dual: round 1 with valid config exits 0 (DUAL), proving the happy path still works end to end", () => {
  const root = mkdtempSync(join(tmpdir(), "gate-cli-happy-"));
  try {
    mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify(CONFIG));
    const r = runGate(["--should-spawn-dual", "--step", "CODE_REVIEW", "--round", "1"], root);
    assert.equal(r.status, 0);
    assert.match(r.out, /DUAL/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── T21: the $ brake is enforced by the gate, from a ledger the agent cannot lower via state.json ──
function t21Root(prefix, costLimits) {
  const root = t17Root(prefix);
  if (costLimits) {
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify({ ...CONFIG, cost_limits: costLimits }));
  }
  return root;
}
const t21Escalation = (root) => join(root, ".aid/pipeline/ESCALATION.json");
const t21Ledger = (root) => join(root, ".aid/pipeline/cost-ledger.json");
const t21Run = (root, overall = 9.6) =>
  runGate(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall }), "--usage", T17_USAGE], root);

test("T21: a scoring run at or above max_per_run_usd escalates and opens ESCALATION.json", () => {
  // Fresh run: total = 0 + T17_USD exactly, so limit T17_USD is "at", half of it is "above".
  for (const limit of [T17_USD, T17_USD / 2]) {
    const root = t21Root("gate-t21-brake-", { max_per_run_usd: limit });
    try {
      const r = t21Run(root);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /cost brake: \$\S+ >= \$\S+/);
      const e = JSON.parse(readFileSync(t21Escalation(root), "utf8"));
      assert.equal(e.status, "open");
      assert.match(e.why, /^cost brake: \$/);
      assert.deepEqual(openEscalation(root), e);
      const l = JSON.parse(readFileSync(t21Ledger(root), "utf8"));
      assert.equal(l.estimated_cost_usd, T17_USD);
      assert.equal(l.total_input_tokens, 4000);
      assert.equal(l.total_output_tokens, 2000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T21b: an unparsable config.json exits 3, not 1 (= FIX, a free loop at $0)", () => {
  const root = t21Root("gate-t21b-cfg-");
  try {
    writeFileSync(join(root, ".aid/pipeline/config.json"), "{");
    const r = t21Run(root, 5);
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /unparsable config/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T21b: a plain FIX loop is stopped by the brake, even if one half of the total is lost", () => {
  // The brake's own threat model: a cooperating agent looping on reviews. 3 FIX runs stay
  // under 3.5 calls' worth; the 4th reaches it and escalates, whichever half was tampered with.
  for (const tamper of ["none", "delete-ledger", "zero-state-cost"]) {
    const root = t21Root("gate-t21b-loop-", { max_per_run_usd: T17_USD * 3.5 });
    try {
      for (let i = 0; i < 3; i++) assert.equal(t21Run(root, 5).status, 1, `${tamper} run ${i + 1}`);
      if (tamper === "delete-ledger") rmSync(t21Ledger(root));
      if (tamper === "zero-state-cost") {
        const sp = join(root, ".aid/pipeline/state.json");
        const s = JSON.parse(readFileSync(sp, "utf8"));
        s.cost.estimated_cost_usd = 0;
        writeFileSync(sp, JSON.stringify(s));
      }
      const r = t21Run(root, 5);
      assert.equal(r.status, 2, `${tamper}: ${r.out}`);
      assert.equal(JSON.parse(readFileSync(t21Escalation(root), "utf8")).cost_brake, true, tamper);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T21b: in a git repo, ordinary git cleanup between FIX runs never rolls the total back", () => {
  // Re-audit high: with the ledger in the worktree, `git checkout -- .` (after .aid/pipeline was
  // committed), `git clean -fd(x)` and `git stash -u` reset or rolled back the total. Each is one
  // ordinary command a cooperating agent runs to throw away a failed fix.
  const git = (root, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a],
    { cwd: root, encoding: "utf8", stdio: "pipe" });
  const cases = [
    { cleanup: ["checkout", "--", "."] }, { cleanup: ["stash", "-u"] }, { cleanup: ["reset", "--hard"] },
    // AID's own layout: .aid/pipeline/* ignored except config.json, never committed
    { cleanup: ["clean", "-fdx"], ignore: ".aid/pipeline/*\n!.aid/pipeline/config.json\n" },
  ];
  for (const { cleanup, ignore } of cases) {
    const root = t21Root("gate-t21b-git-", { max_per_run_usd: T17_USD * 3.5 });
    try {
      git(root, "init", "-q");
      writeFileSync(join(root, "a.js"), "1\n");
      if (ignore) writeFileSync(join(root, ".gitignore"), ignore);
      assert.equal(t21Run(root, 5).status, 1);
      git(root, "add", "-A");          // without .gitignore the worst case: .aid/pipeline committed
      git(root, "commit", "-qm", "base");
      for (let i = 0; i < 2; i++) {
        writeFileSync(join(root, "a.js"), `${i}\n`);
        assert.equal(t21Run(root, 5).status, 1, `${cleanup.join(" ")} run ${i + 2}`);
        git(root, ...cleanup);
        if (!existsSync(join(root, ".aid/pipeline/config.json"))) {
          writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify({ ...CONFIG, cost_limits: { max_per_run_usd: T17_USD * 3.5 } }));
        }
      }
      const r = t21Run(root, 5);
      assert.equal(r.status, 2, `${cleanup.join(" ")}: ${r.out}`);
      assert.match(r.out, /cost brake/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T21b: two AID projects in one repo keep separate budgets, so a resolve sticks", () => {
  // Re-audit high (cycle 2): one repo-wide ledger let project B's stale state.cost write A's old
  // total back right after the user's resolve in A.
  const repo = mkdtempSync(join(tmpdir(), "gate-t21b-two-"));
  const lim = { max_per_run_usd: T17_USD * 2.5 };
  const mk = (n) => {
    const r = join(repo, n);
    mkdirSync(join(r, ".aid/pipeline"), { recursive: true });
    writeFileSync(join(r, ".aid/pipeline/config.json"), JSON.stringify({ ...CONFIG, cost_limits: lim }));
    return r;
  };
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const a = mk("a"), b = mk("b");
    assert.equal(t21Run(a, 5).status, 1);
    assert.equal(t21Run(b, 5).status, 1);           // B's spend does not count against A
    assert.equal(t21Run(a, 5).status, 1);
    assert.equal(t21Run(a, 5).status, 2);           // A trips on its own 3rd review
    const res = runGate(["--resolve", "user: new budget"], a);
    assert.equal(res.status, 0, res.out);
    assert.equal(t21Run(b, 5).status, 1);           // B's 2nd review: under its own limit
    assert.equal(t21Run(a, 5).status, 1, "A's resolve must stick after B runs");
    // and both ledgers really are in the repo's git dir, not the project fallback
    assert.equal(existsSync(join(a, ".aid/pipeline/cost-ledger.json")), false);
    assert.equal(existsSync(join(b, ".aid/pipeline/cost-ledger.json")), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T21b: when the git-dir ledger cannot be written, the charge falls back to the project path", () => {
  const root = t21Root("gate-t21b-ro-", { max_per_run_usd: T17_USD * 2.5 });
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, ".git/aid"), "not a folder");   // mkdir .git/aid/<key> fails
    assert.equal(t21Run(root, 5).status, 1);
    assert.equal(JSON.parse(readFileSync(t21Ledger(root), "utf8")).estimated_cost_usd, T17_USD);
    assert.equal(t21Run(root, 5).status, 1);
    assert.equal(t21Run(root, 5).status, 2);
    // and the user's resolve still works in that state (it used to crash on the git-dir write)
    const res = runGate(["--resolve", "user: new budget"], root);
    assert.equal(res.status, 0, res.out);
    assert.equal(t21Run(root, 5).status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T21 audit: --dry-run past the brake exits 2, not PASS, and writes nothing", () => {
  const root = t21Root("gate-t21-dry-", { max_per_run_usd: T17_USD / 2 });
  try {
    writeFileSync(t21Ledger(root), JSON.stringify({ estimated_cost_usd: T17_USD }));
    const r = runGate(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall: 9.6 }),
      "--usage", T17_USAGE, "--dry-run"], root);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /cost brake: \$/);
    assert.equal(existsSync(t21Escalation(root)), false);
    assert.equal(JSON.parse(readFileSync(t21Ledger(root), "utf8")).estimated_cost_usd, T17_USD);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T21 fix-2: on a brake run every record says ESCALATE, not the original PASS", () => {
  // WHY: the records were written with the PASS decision before the brake replaced it, so
  // pipeline-status and the dashboard showed PASS while ESCALATION.json was open.
  const root = t21Root("gate-t21-records-", { max_per_run_usd: T17_USD / 2 });
  try {
    const r = t21Run(root, 9.6);
    assert.equal(r.status, 2, r.out);
    const s = t17State(root);
    assert.equal(s.last_review_result.result, "ESCALATE");
    assert.equal(s.step_history.at(-1).result, "ESCALATE");
    assert.match(s.step_history.at(-1).note, /cost brake/);
    assert.doesNotMatch(r.out, /→ PASS/);
    assert.match(r.out, /across tasks/, "the brake says the total is cumulative");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T21: below the limit the verdict is unchanged, and a nonsense limit falls back to the default", () => {
  for (const [limits, overall, status] of [
    [undefined, 9.6, 0], [undefined, 8, 1], [{ max_per_run_usd: 0 }, 9.6, 0], [{ max_per_run_usd: "x" }, 8, 1],
  ]) {
    const root = t21Root("gate-t21-below-", limits);
    try {
      const r = t21Run(root, overall);
      assert.equal(r.status, status, `${JSON.stringify(limits)} ${r.out}`);
      assert.doesNotMatch(r.out, /cost brake|cost warning/);
      assert.equal(existsSync(t21Escalation(root)), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T21: deleting, zeroing or replacing state.cost does not lower the total while the ledger exists", () => {
  // Two runs cost 2 * T17_USD; the limit sits between one and two runs.
  const tampers = [
    () => null, // delete state.json entirely
    (s) => ({ ...s, cost: undefined }), // delete the cost key
    (s) => ({ ...s, cost: { ...s.cost, estimated_cost_usd: 0 } }), // zero it
    (s) => ({ ...s, cost: { estimated_cost_usd: 0, total_input_tokens: 0, total_output_tokens: 0 } }),
  ];
  for (const [i, tamper] of tampers.entries()) {
    const root = t21Root("gate-t21-tamper-", { max_per_run_usd: T17_USD * 1.5 });
    try {
      assert.equal(t21Run(root).status, 0, "first run is below the limit");
      const statePath = join(root, ".aid/pipeline/state.json");
      const next = tamper(t17State(root));
      if (next === null) rmSync(statePath);
      else writeFileSync(statePath, JSON.stringify(next));
      const r = t21Run(root);
      assert.equal(r.status, 2, `tamper ${i}: ${r.out}`);
      assert.match(r.out, /cost brake/);
      assert.ok(JSON.parse(readFileSync(t21Ledger(root), "utf8")).estimated_cost_usd >= T17_USD * 1.5);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T21 fix-1: a state.json that is not an object (or not JSON) still charges the ledger", () => {
  // WHY: applyReview threw on null/5/"x" and the catch skipped the ledger write, so writing `null`
  // into state.json before every gate call kept the total frozen below the brake.
  for (const bad of ["null", "5", '"x"', "true", "not json"]) {
    const root = t21Root("gate-t21-statebad-", { max_per_run_usd: T17_USD * 1.5 });
    try {
      assert.equal(t21Run(root).status, 0, "first run is below the limit");
      writeFileSync(join(root, ".aid/pipeline/state.json"), bad);
      const r = t21Run(root);
      assert.equal(r.status, 2, `${bad}: ${r.out}`);
      assert.match(r.out, /cost brake/);
      assert.equal(JSON.parse(readFileSync(t21Ledger(root), "utf8")).estimated_cost_usd, 2 * T17_USD, bad);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T21 fix-1: resolving a cost-brake escalation resets the total; resolving another kind does not", () => {
  // WHY: nothing reset the ledger, so after one brake every later review escalated again at once.
  const root = t21Root("gate-t21-reset-", { max_per_run_usd: T17_USD * 1.5 });
  try {
    assert.equal(t21Run(root).status, 0);
    assert.equal(t21Run(root).status, 2, "second run trips the brake");
    const e = JSON.parse(readFileSync(t21Escalation(root), "utf8"));
    assert.equal(e.cost_brake, true);
    assert.match(e.how_to_resolve, /resets the running total/);
    assert.equal(runGate(["--resolve", "continue with a new budget"], root).status, 0);
    assert.equal(JSON.parse(readFileSync(t21Ledger(root), "utf8")).estimated_cost_usd, 0);
    assert.equal(t17State(root).cost.estimated_cost_usd, 0);
    const r = t21Run(root);
    assert.equal(r.status, 0, `after reset the next review runs under the limit: ${r.out}`);
    assert.equal(JSON.parse(readFileSync(t21Ledger(root), "utf8")).estimated_cost_usd, T17_USD);
    // A non-cost escalation (no cost_brake flag) leaves the total alone.
    writeFileSync(t21Escalation(root), JSON.stringify({ status: "open", why: "threshold" }));
    assert.equal(runGate(["--resolve", "accepted"], root).status, 0);
    assert.equal(JSON.parse(readFileSync(t21Ledger(root), "utf8")).estimated_cost_usd, T17_USD);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T21: a corrupt ledger escalates the next scoring run under any positive limit", () => {
  for (const bad of ["not json", "[]", "7", "null", "{}", '{"estimated_cost_usd":-1}', '{"estimated_cost_usd":"5"}']) {
    const root = t21Root("gate-t21-corrupt-", { max_per_run_usd: 1e300 });
    try {
      writeFileSync(t21Ledger(root), bad);
      const r = t21Run(root);
      assert.equal(r.status, 2, `${bad}: ${r.out}`);
      assert.equal(openEscalation(root)?.status, "open", bad);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T21: warn_at_usd adds a warning line and changes nothing else", () => {
  const root = t21Root("gate-t21-warn-", { warn_at_usd: T17_USD, max_per_run_usd: 50 });
  try {
    const r = t21Run(root);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /cost warning: \$\S+ >= warn \$\S+/);
    assert.equal(existsSync(t21Escalation(root)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── T22: the step order, in code (C1-C6). Every root below is a fresh temp dir; nothing reads ambient state. ──
const T22_CONFIG = {
  ...CONFIG,
  max_iterations: { ...CONFIG.max_iterations, test_fix: 2, api_fix: 2, e2e_fix: 2 },
  enforce_order: true,
};
function t22Root(prefix, { enforce = true, state = { current_task_id: "t22", pipeline_status: "running" }, brief = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, ".aid/pipeline"), { recursive: true });
  const cfg = enforce ? T22_CONFIG : { ...T22_CONFIG, enforce_order: undefined };
  writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify(cfg));
  if (state) writeFileSync(join(root, ".aid/pipeline/state.json"), JSON.stringify(state));
  if (brief && state?.current_task_id) {
    mkdirSync(join(root, ".aid/pipeline", state.current_task_id), { recursive: true });
    writeFileSync(join(root, ".aid/pipeline", state.current_task_id, "brief.md"), "# brief\n");
  }
  return root;
}
const t22StatePath = (root) => join(root, ".aid/pipeline/state.json");
const t22State = (root) => JSON.parse(readFileSync(t22StatePath(root), "utf8"));
const t22Bytes = (root) => readFileSync(t22StatePath(root), "utf8");
const rec = (root, step, result, ...extra) =>
  runGate(["--record", step, ...(result ? ["--result", result] : []), ...extra], root);
const scored = (root, step, scores) => runGate(["--step", step, "--scores", JSON.stringify(scores)], root);
const check = (root) => runGate(["--check-complete"], root);
const userResolves = (root, how) => runGate(["--resolve", how], root);

// Each entry runs one step of the full forward chain and must exit 0.
const CHAIN = [
  ["DEVELOP", (r) => rec(r, "DEVELOP")],
  ["CODE_REVIEW", (r) => scored(r, "CODE_REVIEW", { overall: 9.6 })],
  ["AR_DESIGN", (r) => rec(r, "AR_DESIGN", "DONE")],
  ["TDD", (r) => rec(r, "TDD", "PASS")],
  ["AR_FUNCTION", (r) => rec(r, "AR_FUNCTION", "DONE")],
  ["VISUAL_QA", (r) => scored(r, "VISUAL_QA", { overall: 9.6, verdict: "PASS" })],
  ["TEST_REVIEW", (r) => scored(r, "TEST_REVIEW", { overall: 9.6 })],
  ["PHASE_GATE", (r) => scored(r, "PHASE_GATE", { verdict: "PASS" })],
  ["AR_ACCEPTANCE", (r) => rec(r, "AR_ACCEPTANCE", "PASS")],
  ["API_TESTS", (r) => rec(r, "API_TESTS", "PASS")],
  ["E2E_TESTS", (r) => rec(r, "E2E_TESTS", "SKIPPED", "--reason", "no e2e suite in this repo")],
  ["CERTIFICATION", (r) => rec(r, "CERTIFICATION", "PASS")],
];
function chainUpTo(root, stopBefore) {
  for (const [name, run] of CHAIN) {
    if (name === stopBefore) return;
    const r = run(root);
    assert.equal(r.status, 0, `${name} in the chain: ${r.out}`);
  }
}
const setIterations = (root, patch) => {
  const s = t22State(root);
  s.iterations = { ...s.iterations, ...patch };
  writeFileSync(t22StatePath(root), JSON.stringify(s));
};

test("T22 C1: TEST_REVIEW right after DEVELOP is refused with exit 3 and state.json untouched", () => {
  const root = t22Root("gate-t22-c1a-");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    const before = t22Bytes(root);
    const r = scored(root, "TEST_REVIEW", { overall: 9.6 });
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /out of order: TEST_REVIEW needs VISUAL_QA/);
    assert.equal(t22Bytes(root), before, "a refusal writes nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C1: a re-review after FIX needs its FIX_* row first (CODE_REVIEW, VISUAL_QA, TEST_REVIEW)", () => {
  const root = t22Root("gate-t22-c1b-");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    assert.equal(scored(root, "CODE_REVIEW", { overall: 6 }).status, 1);
    const r = scored(root, "CODE_REVIEW", { overall: 6 });
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /CODE_REVIEW needs FIX_CODE/);
    assert.equal(rec(root, "FIX_CODE").status, 0);
    assert.equal(scored(root, "CODE_REVIEW", { overall: 6 }).status, 1, "with FIX_CODE between, the review is scored again");
    assert.equal(rec(root, "FIX_CODE").status, 0);
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.6 }).status, 0);
    for (const s of ["AR_DESIGN", "TDD", "AR_FUNCTION"]) assert.equal(rec(root, s, s === "TDD" ? "PASS" : "DONE").status, 0);
    assert.equal(scored(root, "VISUAL_QA", { overall: 5 }).status, 1);
    assert.match(scored(root, "VISUAL_QA", { overall: 9.6 }).out, /VISUAL_QA needs FIX_VISUAL/);
    assert.equal(rec(root, "FIX_VISUAL").status, 0);
    assert.equal(scored(root, "VISUAL_QA", { overall: 9.6 }).status, 0);
    assert.equal(scored(root, "TEST_REVIEW", { overall: 5 }).status, 1);
    assert.match(scored(root, "TEST_REVIEW", { overall: 9.6 }).out, /TEST_REVIEW needs FIX_TEST_CODE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C1: without enforce_order the gate behaves as before (empty history PASS, open escalation ignored)", () => {
  const root = t22Root("gate-t22-legacy-", { enforce: false, state: null });
  try {
    assert.equal(scored(root, "PHASE_GATE", { verdict: "PASS" }).status, 0);
    writeFileSync(join(root, ".aid/pipeline/ESCALATION.json"), JSON.stringify({ status: "open", step: "X" }));
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.6 }).status, 0);
    const s = t22State(root);
    assert.equal(s.current_step, undefined, "no current_step written without enforce_order");
    assert.equal(s.step_history.at(-1).recorded_by, "gate.mjs", "rows are still stamped");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22: a flag older than T22 still reads a value that starts with -- (a bad --round is a usage error)", () => {
  // WHY: the "a flag is never a value" rule was put into arg() for every flag, so in a legacy project
  // `--round "--2"` read as "no --round" and answered DUAL (exit 0) where it was a usage error (exit 3).
  // The rule belongs to the flags T22 added (see "T22 probe: --reason followed by another flag is no reason").
  for (const enforce of [false, true]) {
    const root = t22Root("gate-t22-old-flag-", { enforce });
    try {
      const r = runGate(["--should-spawn-dual", "--step", "CODE_REVIEW", "--round", "--2"], root);
      assert.equal(r.status, 3, `enforce=${enforce}: ${r.out}`);
      assert.match(r.out, /--round must be a number/, `enforce=${enforce}`);
      // a second pre-T22 flag, on the scored path: "--x" is the --scores value (not JSON), not a missing --scores
      const s = runGate(["--step", "CODE_REVIEW", "--scores", "--x"], root);
      assert.equal(s.status, 3, `enforce=${enforce}: ${s.out}`);
      assert.match(s.out, /--scores is not JSON/, `enforce=${enforce}`);
      // --root "--x" is the path ./--x (nothing open there), not "no --root" (the cwd project, which is escalated)
      writeFileSync(t21Escalation(root), JSON.stringify({ status: "open" }));
      let rootStatus = 0, rootOut = "";
      try {
        rootOut = execFileSync(process.execPath, [GATE_MJS, "--check-escalation", "--root", "--x"],
          { cwd: root, encoding: "utf8",
            env: gateEnv() });
      } catch (err) {
        rootStatus = err.status;
        rootOut = (err.stdout ?? "") + (err.stderr ?? "");
      }
      assert.equal(rootStatus, 0, `enforce=${enforce}: --root --x read the cwd project: ${rootOut}`);
      assert.match(rootOut, /no open escalation/, `enforce=${enforce}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T22 C1: only gate-stamped rows of THIS task since the latest DEVELOP count", () => {
  const root = t22Root("gate-t22-window-");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    // a hand-written PASS row, as today's prompts tell agents to write, does not count
    const s = t22State(root);
    s.step_history.push({ step: "CODE_REVIEW", task_id: "t22", result: "PASS", scores: { overall: 9.9 } });
    writeFileSync(t22StatePath(root), JSON.stringify(s));
    assert.equal(rec(root, "AR_DESIGN", "DONE").status, 3, "hand row ignored");
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.6 }).status, 0);
    assert.equal(rec(root, "AR_DESIGN", "DONE").status, 0);
    // a new DEVELOP restarts the chain
    assert.equal(rec(root, "DEVELOP").status, 0);
    assert.match(rec(root, "TDD", "PASS").out, /TDD needs AR_DESIGN/);
    assert.equal(rec(root, "AR_DESIGN", "DONE").status, 3);
    // another task's stamped rows do not count either
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.6 }).status, 0);
    const s2 = t22State(root);
    s2.current_task_id = "other";
    writeFileSync(t22StatePath(root), JSON.stringify(s2));
    assert.equal(rec(root, "AR_DESIGN", "DONE").status, 3, "t22's rows are not task other's");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C1: an ERROR row after a PASS does not unsatisfy the step", () => {
  const root = t22Root("gate-t22-error-");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.8 }).status, 0);
    assert.equal(scored(root, "CODE_REVIEW", { overall: null }).status, 3, "reviewer error writes an ERROR row");
    assert.equal(t22State(root).step_history.at(-1).result, "ERROR");
    const r = rec(root, "AR_DESIGN", "DONE");
    assert.equal(r.status, 0, r.out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22: --record with an Object method name as the step is a usage error, not an internal error", () => {
  // WHY: RECORD_RESULTS["constructor"] is an inherited function, so the unknown-step check passed and the
  // gate died on allowed.includes with "internal error" where the list of steps was meant.
  const root = t22Root("gate-t22-proto-step-");
  try {
    for (const s of ["constructor", "toString", "__proto__"]) {
      const before = t22Bytes(root);
      const r = rec(root, s, "DONE");
      assert.equal(r.status, 3, `${s}: ${r.out}`);
      assert.match(r.out, /--record takes one of DEVELOP/, s);
      assert.doesNotMatch(r.out, /internal error/, s);
      assert.equal(t22Bytes(root), before, `${s}: nothing written`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C1: steps outside ORDER record without an order check", () => {
  const root = t22Root("gate-t22-outside-");
  try {
    for (const s of ["SELF_REVIEW", "DESIGN_REVIEW"]) {
      const r = rec(root, s, "PASS");
      assert.equal(r.status, 0, r.out);
      assert.equal(t22State(root).step_history.at(-1).step, s);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C2: --record result vocabularies, skips and the GAP rule", () => {
  const root = t22Root("gate-t22-c2-");
  try {
    assert.equal(rec(root, "WHATEVER", "PASS").status, 3, "unknown step");
    assert.equal(rec(root, "CODE_REVIEW", "PASS").status, 3, "scored steps go through --step");
    chainUpTo(root, "AR_DESIGN");
    assert.equal(rec(root, "AR_DESIGN", "PASS").status, 3, "AR_DESIGN result is DONE");
    assert.equal(rec(root, "TDD", "PASS").status, 3, "TDD before AR_DESIGN");
    assert.equal(rec(root, "AR_DESIGN", "DONE").status, 0);
    assert.equal(rec(root, "TDD", "SKIPPED", "--reason", "x").status, 3, "TDD is not skippable");
    assert.equal(rec(root, "TDD", "PASS").status, 0);
    assert.equal(rec(root, "AR_FUNCTION", "DONE").status, 0);
    assert.equal(rec(root, "VISUAL_QA", "SKIPPED").status, 3, "a skip needs --reason");
    const r = rec(root, "VISUAL_QA", "SKIPPED", "--reason", "no UI change in this task");
    assert.equal(r.status, 0, r.out);
    const row = t22State(root).step_history.at(-1);
    assert.equal(row.result, "SKIPPED");
    assert.equal(row.reason, "no UI change in this task");
    assert.equal(row.task_id, "t22");
    assert.equal(row.recorded_by, "gate.mjs");
    assert.equal(scored(root, "TEST_REVIEW", { overall: 9.6 }).status, 0, "a reasoned skip satisfies the next step");
    assert.equal(scored(root, "PHASE_GATE", { verdict: "PASS" }).status, 0);
    assert.equal(rec(root, "AR_ACCEPTANCE", "GAP").status, 1);
    assert.equal(t22State(root).current_step, "DEVELOP");
    assert.match(rec(root, "API_TESTS", "PASS").out, /API_TESTS needs AR_ACCEPTANCE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C2: TDD FAIL counts toward test_fix and escalates at the cap", () => {
  const root = t22Root("gate-t22-fail-");
  try {
    chainUpTo(root, "TDD");
    assert.equal(rec(root, "TDD", "FAIL").status, 1);
    assert.equal(t22State(root).current_step, "FIX_TESTS");
    assert.equal(rec(root, "TDD", "FAIL").status, 1);
    assert.equal(t22State(root).iterations.test_fix, 2);
    const r = rec(root, "TDD", "FAIL");
    assert.equal(r.status, 2, r.out);
    assert.equal(openEscalation(root)?.step, "TDD");
    const s = t22State(root);
    assert.equal(s.pipeline_status, "escalated");
    assert.equal(s.current_step, "ESCALATED");
    assert.equal(s.step_history.at(-1).result, "ESCALATE");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C2: --record DEVELOP refuses without current_task_id", () => {
  const root = t22Root("gate-t22-notask-", { state: { pipeline_status: "running" } });
  try {
    const before = t22Bytes(root);
    const r = rec(root, "DEVELOP");
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /current_task_id/);
    assert.equal(t22Bytes(root), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C3: nothing is recorded while an escalation is open; an accepted resolve lets the chain continue", () => {
  const root = t22Root("gate-t22-c3-");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    setIterations(root, { code_review: 5 });
    assert.equal(scored(root, "CODE_REVIEW", { overall: 6 }).status, 2);
    const before = t22Bytes(root);
    for (const r of [rec(root, "AR_DESIGN", "DONE"), scored(root, "CODE_REVIEW", { overall: 9.9 }), rec(root, "DEVELOP")]) {
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /ESCALATION OPEN/);
      assert.match(r.out, /Show this line to the user/);
    }
    assert.equal(t22Bytes(root), before, "refusals write nothing");
    assert.equal(userResolves(root, "accept 6 as tracked debt").status, 0);
    const row = t22State(root).step_history.at(-1);
    assert.equal(row.step, "CODE_REVIEW");
    assert.equal(row.result, "RESOLVED_ACCEPT");
    assert.equal(row.recorded_by, "gate.mjs");
    assert.equal(rec(root, "AR_DESIGN", "DONE").status, 0);
    assert.equal(t22State(root).pipeline_status, "running");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C3: with enforce_order, a non-object ESCALATION.json (null, [], a string) refuses like an open one", () => {
  // WHY: the Stop hook blocks on such a file and the resolve path closes it as corrupt; the order guard
  // reading it as "nothing open" let steps be recorded while every Stop was blocked.
  for (const body of ["null", "[]", '"x"']) {
    const root = t22Root("gate-t22-c3-nonobject-");
    try {
      assert.equal(rec(root, "DEVELOP").status, 0);
      writeFileSync(t21Escalation(root), body);
      const before = t22Bytes(root);
      const r = rec(root, "DEVELOP");
      assert.equal(r.status, 2, `${body}: ${r.out}`);
      assert.match(r.out, /ESCALATION OPEN/, body);
      assert.equal(t22Bytes(root), before, `${body}: the refusal writes nothing`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T22: --check-escalation agrees with the order guard on a non-object file only with enforce_order", () => {
  // WHY: an orchestrator polls --check-escalation before its next call; with enforce_order it said "no open
  // escalation" (exit 0) for null / [] / "x" while --step and --record refused (exit 2). Legacy keeps exit 0.
  for (const [enforce, want] of [[true, 2], [false, 0]]) {
    for (const body of ["null", "[]", '"x"']) {
      const root = t22Root("gate-t22-check-esc-", { enforce });
      try {
        writeFileSync(t21Escalation(root), body);
        const r = runGate(["--check-escalation"], root);
        assert.equal(r.status, want, `enforce=${enforce} ${body}: ${r.out}`);
        if (!enforce) {
          // the other two legacy readings: enforce_order false, and no config.json at all
          writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify({ ...T22_CONFIG, enforce_order: false }));
          assert.equal(runGate(["--check-escalation"], root).status, 0, `false ${body}`);
          rmSync(join(root, ".aid/pipeline/config.json"));
          assert.equal(runGate(["--check-escalation"], root).status, 0, `no config ${body}`);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test("T22: --check-escalation reads a bad enforce_order config strictly, as the order guard and the Stop hook do", () => {
  // WHY: it compared the flag with `=== true` itself, so "true" (a config error everywhere else) or a config
  // that does not parse read as legacy: "no open escalation" (exit 0) for a file the guard counts as open.
  for (const cfg of [...["true", null, 1].map((v) => JSON.stringify({ ...T22_CONFIG, enforce_order: v })), "{not json"]) {
    const root = t22Root("gate-t22-check-esc-err-");
    try {
      writeFileSync(join(root, ".aid/pipeline/config.json"), cfg);
      writeFileSync(t21Escalation(root), "[]");
      const r = runGate(["--check-escalation"], root);
      assert.equal(r.status, 2, `${cfg.slice(0, 12)}: ${r.out}`);
      assert.match(r.out, /ESCALATION OPEN/, cfg.slice(0, 12));
      // the strict reading still answers the question: no file, or a resolved one, is no open escalation
      for (const esc of [null, JSON.stringify({ status: "resolved" })]) {
        if (esc === null) rmSync(t21Escalation(root));
        else writeFileSync(t21Escalation(root), esc);
        const n = runGate(["--check-escalation"], root);
        assert.equal(n.status, 0, `${cfg.slice(0, 12)} / ${esc}: ${n.out}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  // a config.json that exists but cannot be read (a directory) is the hook's DIR row: strict too
  const dir = t22Root("gate-t22-check-esc-dir-");
  try {
    rmSync(join(dir, ".aid/pipeline/config.json"));
    mkdirSync(join(dir, ".aid/pipeline/config.json"));
    writeFileSync(t21Escalation(dir), "[]");
    const r = runGate(["--check-escalation"], dir);
    assert.equal(r.status, 2, r.out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T22: with enforce_order, a state.json that is JSON but not an object fails closed (exit 3)", () => {
  // WHY: --check-complete read null / [] / "x" as "no DEVELOP" (exit 4), so the Stop hook let the turn
  // end; a scored --step reached the order guard with no state at all. Both must refuse like a parse error.
  for (const body of ["null", "[]", '"x"']) {
    const root = t22Root("gate-t22-nonobject-state-");
    try {
      writeFileSync(t22StatePath(root), body);
      const c = runGate(["--check-complete", "--before", "API_TESTS", "--if-enforced"], root);
      assert.equal(c.status, 3, `${body}: ${c.out}`);
      assert.match(c.out, /state\.json is not an object/, body);
      const s = scored(root, "CODE_REVIEW", { overall: 9.9 });
      assert.equal(s.status, 3, `${body}: ${s.out}`);
      assert.match(s.out, /cannot be checked against an unreadable state\.json/, body);
      assert.equal(t22Bytes(root), body, `${body}: nothing written`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T22 C3: a resolve that does not accept leaves the step unsatisfied", () => {
  const root = t22Root("gate-t22-c3b-");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    setIterations(root, { code_review: 5 });
    assert.equal(scored(root, "CODE_REVIEW", { overall: 6 }).status, 2);
    assert.equal(userResolves(root, "raise the code and re-review").status, 0);
    assert.equal(t22State(root).step_history.at(-1).result, "RESOLVED_RETRY");
    assert.equal(rec(root, "AR_DESIGN", "DONE").status, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C3: a note that merely contains 'accept' (a rejection) does not accept", () => {
  // WHY (review r3): /\baccept/ matched "not accepted - raise the code", so a rejection let the chain on.
  for (const how of ["not accepted - raise the code to 9.5", "don't accept, keep fixing", "acceptance criteria unmet"]) {
    const root = t22Root("gate-t22-c3neg-");
    try {
      assert.equal(rec(root, "DEVELOP").status, 0);
      setIterations(root, { code_review: 5 });
      assert.equal(scored(root, "CODE_REVIEW", { overall: 6 }).status, 2);
      assert.equal(userResolves(root, how).status, 0);
      assert.equal(t22State(root).step_history.at(-1).result, "RESOLVED_RETRY", how);
      assert.equal(rec(root, "AR_DESIGN", "DONE").status, 3, how);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T22 C3: resolving a cost brake on a PASSING review continues; on a failing review it does not", () => {
  // WHY (attack r3): the brake rewrote a passing review to ESCALATE; "continue with a new budget"
  // (the offered choice) left AR_DESIGN refused, so the only way on was a paid re-review.
  for (const [overall, next] of [[9.6, 0], [6, 3]]) {
    const root = t22Root("gate-t22-c3cost-");
    try {
      const cfgPath = join(root, ".aid/pipeline/config.json");
      writeFileSync(cfgPath, JSON.stringify({ ...T22_CONFIG, cost_limits: { max_per_run_usd: T17_USD / 2 } }));
      assert.equal(rec(root, "DEVELOP").status, 0);
      const r = runGate(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall }), "--usage", T17_USAGE], root);
      assert.equal(r.status, 2, r.out);
      assert.match(r.out, /cost brake/);
      assert.equal(userResolves(root, "continue with a new budget").status, 0);
      assert.equal(rec(root, "AR_DESIGN", "DONE").status, next, `overall ${overall}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T22 AR_FUNCTION: an accepted cost-braked PHASE_GATE PASS resets api_fix/e2e_fix like a PASS", () => {
  // WHY: only result PASS reset them, so after a braked PASS was accepted API_TESTS escalated early on
  // the previous round's leftover FAILs.
  const root = t22Root("gate-t22-pg-accept-");
  try {
    chainUpTo(root, "PHASE_GATE");
    writeFileSync(join(root, ".aid/pipeline/config.json"),
      JSON.stringify({ ...T22_CONFIG, cost_limits: { max_per_run_usd: T17_USD / 2 } }));
    setIterations(root, { api_fix: 2, e2e_fix: 1 });
    const r = runGate(["--step", "PHASE_GATE", "--scores", JSON.stringify({ verdict: "PASS" }), "--usage", T17_USAGE], root);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /cost brake/);
    assert.equal(userResolves(root, "continue with a new budget").status, 0);
    assert.equal(t22State(root).step_history.at(-1).result, "RESOLVED_ACCEPT");
    assert.deepEqual([t22State(root).iterations.api_fix, t22State(root).iterations.e2e_fix], [0, 0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 AR_FUNCTION: enforced --step whose state.json write fails exits 3, never a pass",
  ROOT_SKIP, () => {
  // WHY: --step printed a warning and still exited 0 (PASS) with no row written; --record already exits 3.
  const root = t22Root("gate-t22-step-nowrite-");
  const sp = join(root, ".aid/pipeline/state.json");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    chmodSync(sp, 0o444);
    const r = scored(root, "CODE_REVIEW", { overall: 9.8 });
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /could not write state\.json/);
  } finally {
    chmodSync(sp, 0o644);
    rmSync(root, { recursive: true, force: true });
  }
});

// ── T22 PHASE_GATE r2: the --resolve changes that also apply WITHOUT enforce_order (SKILL.md, "Also changed"). ──
test("T22 legacy: re-resolving a resolved cost brake exits 3 and does not reset the ledger again", () => {
  // WHY: before T22 a second --resolve exited 0 and reset the spend ledger again: a way around the $ limit.
  const root = t21Root("gate-t22-legacy-reresolve-", { max_per_run_usd: T17_USD * 1.5 });
  try {
    assert.equal(t21Run(root).status, 0);
    assert.equal(t21Run(root).status, 2, "the brake trips");
    assert.equal(runGate(["--resolve", "continue with a new budget"], root).status, 0);
    assert.equal(t21Run(root).status, 0);
    const spent = JSON.parse(readFileSync(t21Ledger(root), "utf8")).estimated_cost_usd;
    assert.ok(Math.abs(spent - T17_USD) < 1e-12, "the first resolve reset the ledger to zero");
    const again = runGate(["--resolve", "continue with a new budget"], root);
    assert.equal(again.status, 3, again.out);
    assert.match(again.out, /nothing open to resolve/);
    assert.equal(JSON.parse(readFileSync(t21Ledger(root), "utf8")).estimated_cost_usd, spent, "the ledger is untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 legacy: an unreadable config refuses --resolve and leaves the escalation open", () => {
  // WHY: resolving without the config closed the escalation but could record nothing; refuse instead.
  const root = t22Root("gate-t22-legacy-badcfg-", { enforce: false });
  try {
    writeFileSync(t21Escalation(root), JSON.stringify({ status: "open", why: "threshold", step: "CODE_REVIEW" }));
    writeFileSync(join(root, ".aid/pipeline/config.json"), "{ not json");
    const r = runGate(["--resolve", "accept: checked"], root);
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /config unreadable/);
    assert.equal(JSON.parse(readFileSync(t21Escalation(root), "utf8")).status, "open");
    rmSync(join(root, ".aid/pipeline/config.json"));   // a missing config refuses the same way
    const gone = runGate(["--resolve", "accept: checked"], root);
    assert.equal(gone.status, 3, gone.out);
    assert.match(gone.out, /config unreadable/);
    assert.equal(JSON.parse(readFileSync(t21Escalation(root), "utf8")).status, "open");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 legacy: a corrupt ESCALATION.json is closed by --resolve (exit 0, corrupt: true)", () => {
  // WHY: a corrupt file counts as open everywhere (fail closed), so --resolve must be able to close it;
  // before T22 it crashed. It records no step row and un-sticks a hand-written "escalated" status.
  const root = t22Root("gate-t22-legacy-corrupt-", { enforce: false,
    state: { current_task_id: "t22", pipeline_status: "escalated" } });
  try {
    writeFileSync(t21Escalation(root), "{ half a file");
    const r = runGate(["--resolve", "closing a corrupt file"], root);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /closed it, no step row recorded/);
    const e = JSON.parse(readFileSync(t21Escalation(root), "utf8"));
    assert.deepEqual([e.status, e.corrupt], ["resolved", true]);
    const s = t22State(root);
    assert.deepEqual([s.pipeline_status, s.step_history ?? []], ["running", []]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 legacy: valid JSON that is not an object (null, [], a string) is closed like a corrupt file", () => {
  // WHY: the Stop hook reads such a file as "bad", blocks, and names --resolve as the way out. With a
  // status check only, null crashed and [] / "x" exited 3 ("already undefined"): a block nothing could clear.
  for (const body of ["null", "[]", '"x"']) {
    const root = t22Root("gate-t22-legacy-nonobject-", { enforce: false,
      state: { current_task_id: "t22", pipeline_status: "escalated" } });
    try {
      writeFileSync(t21Escalation(root), body);
      const r = runGate(["--resolve", "closing a non-object file"], root);
      assert.equal(r.status, 0, `${body}: ${r.out}`);
      assert.match(r.out, /not a JSON object\); closed it, no step row recorded/, body);
      const e = JSON.parse(readFileSync(t21Escalation(root), "utf8"));
      assert.deepEqual([e.status, e.corrupt], ["resolved", true], body);
      assert.equal(t22State(root).pipeline_status, "running", body);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T22 legacy: an unexpected internal error exits 3 with its message, not 1", () => {
  // WHY: exit 1 means FIX / "steps missing" to every caller; a crash must not read as a verdict.
  // ESCALATION.json as a directory: reading it fails (the corrupt branch), then writing over it throws.
  const root = t22Root("gate-t22-legacy-throw-", { enforce: false });
  try {
    mkdirSync(t21Escalation(root));
    // AID_GATE_DEBUG is cleared for this call: the developer's own shell setting must not decide the test.
    const r = runGate(["--resolve", "x"], root, { AID_GATE_DEBUG: "" });
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /^gate: internal error: .*EISDIR/m, "the throw this fixture forces reached the main catch");
    assert.doesNotMatch(r.out, /\n\s+at /, "no stack trace unless AID_GATE_DEBUG is set");
    const dbg = runGate(["--resolve", "x"], root, { AID_GATE_DEBUG: "1" });
    assert.equal(dbg.status, 3, dbg.out);
    assert.match(dbg.out, /^gate: internal error: .*EISDIR/m);
    assert.match(dbg.out, /\n\s+at /, "the stack with AID_GATE_DEBUG");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C4: DEVELOP resets the inner counters, FIX_CODE does not, and the gate writes current_step", () => {
  const root = t22Root("gate-t22-c4-");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    assert.equal(t22State(root).current_step, "CODE_REVIEW");
    for (let i = 0; i < 3; i += 1) {
      assert.equal(scored(root, "CODE_REVIEW", { overall: 6 }).status, 1);
      assert.equal(t22State(root).current_step, "FIX_CODE");
      assert.equal(rec(root, "FIX_CODE").status, 0);
    }
    assert.equal(t22State(root).iterations.code_review, 3, "FIX_CODE leaves the counter alone");
    setIterations(root, { test_fix: 2, test_review: 2, ar_design: 2, visual_qa: 2 });
    assert.equal(rec(root, "DEVELOP").status, 0);
    const it = t22State(root).iterations;
    assert.deepEqual([it.code_review, it.test_fix, it.test_review, it.ar_design], [0, 0, 0, 0]);
    assert.equal(it.visual_qa, 2, "visual_qa is not an inner counter");
    assert.equal(t22State(root).iterations_task_id, "t22");
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.6 }).status, 0);
    assert.equal(t22State(root).current_step, "AR_DESIGN");
    // PHASE_GATE FAIL points a resuming agent back to DEVELOP, not to PHASE_GATE again
    chainUpTo(root, "PHASE_GATE");
    assert.equal(scored(root, "PHASE_GATE", { verdict: "FAIL" }).status, 1);
    assert.equal(t22State(root).current_step, "DEVELOP");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C4: counters stamped with another task count as 0", () => {
  const root = t22Root("gate-t22-c4b-", {
    enforce: false,
    state: { current_task_id: "t2", iterations_task_id: "t1", iterations: { code_review: 5 } },
  });
  try {
    const r = scored(root, "CODE_REVIEW", { overall: 9.0 });
    assert.equal(r.status, 1, `a leftover cap from t1 must not escalate t2 on round 1: ${r.out}`);
    assert.equal(t22State(root).iterations.code_review, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C4: PHASE_GATE PASS resets api_fix and e2e_fix", () => {
  const root = t22Root("gate-t22-c4c-");
  try {
    chainUpTo(root, "PHASE_GATE");
    setIterations(root, { api_fix: 2, e2e_fix: 1 });
    assert.equal(scored(root, "PHASE_GATE", { verdict: "PASS" }).status, 0);
    const it = t22State(root).iterations;
    assert.deepEqual([it.api_fix, it.e2e_fix], [0, 0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C5: VISUAL_QA verdict FAIL with a passing number is FIX, then ESCALATE at the cap", () => {
  const cfg = { ...T22_CONFIG, thresholds: { ...T22_CONFIG.thresholds, visual_qa_pass: 7 } };
  assert.equal(decide({ step: "VISUAL_QA", scores: { overall: 9.9, verdict: "FAIL" }, config: cfg, iterationsUsed: 0 }).result, "FIX");
  assert.equal(decide({ step: "VISUAL_QA", scores: { overall: 9.9, verdict: "FAIL" }, config: cfg, iterationsUsed: 5 }).result, "ESCALATE");
  assert.equal(decide({ step: "VISUAL_QA", scores: { overall: 9.9, verdict: "PASS" }, config: cfg }).result, "PASS");
  const legacy = { ...cfg, enforce_order: undefined };
  assert.equal(decide({ step: "VISUAL_QA", scores: { overall: 9.9, verdict: "FAIL" }, config: legacy }).result, "PASS",
    "without enforce_order the old behaviour holds");
});

test("T22 C5: mergeReviews carries verdict FAIL when either reviewer says FAIL, and the dual CLI round is FIX", () => {
  assert.equal(mergeReviews([{ overall: 9.9, verdict: "PASS" }, { overall: 9.9, verdict: "FAIL" }], { carryVerdict: true }).verdict, "FAIL");
  assert.equal(mergeReviews([{ overall: 9.9, verdict: "PASS" }, { overall: 9.9, verdict: "PASS" }], { carryVerdict: true }).verdict, "PASS");
  const root = t22Root("gate-t22-c5-");
  try {
    chainUpTo(root, "VISUAL_QA");
    const r = runGate(["--step", "VISUAL_QA", "--scores", JSON.stringify({ overall: 9.9, verdict: "PASS" }),
      "--scores-b", JSON.stringify({ overall: 9.9, verdict: "FAIL" })], root);
    assert.equal(r.status, 1, r.out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C6: --check-complete lists the missing steps; only a clean CERTIFICATION writes completed", () => {
  const root = t22Root("gate-t22-c6-");
  try {
    chainUpTo(root, "AR_ACCEPTANCE");
    const before = t22Bytes(root);
    const c = check(root);
    assert.equal(c.status, 1, c.out);
    for (const s of ["AR_ACCEPTANCE", "API_TESTS", "E2E_TESTS", "CERTIFICATION"]) assert.match(c.out, new RegExp(s));
    assert.doesNotMatch(c.out, /PHASE_GATE|brief/);
    assert.equal(t22Bytes(root), before, "--check-complete is read-only");
    const cert = rec(root, "CERTIFICATION", "PASS");
    assert.equal(cert.status, 3, cert.out);
    assert.equal(t22State(root).pipeline_status, "running");
    for (const [name, run] of CHAIN.slice(8)) assert.equal(run(root).status, 0, name);
    assert.equal(check(root).status, 0);
    const s = t22State(root);
    assert.equal(s.pipeline_status, "completed");
    assert.equal(s.completed_by, "gate.mjs");
    rmSync(join(root, ".aid/pipeline/t22/brief.md"));
    const nb = check(root);
    assert.equal(nb.status, 1);
    assert.match(nb.out, /brief\.md missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C6: a new DEVELOP after CERTIFICATION clears the completed stamp (second task in one state.json)", () => {
  const root = t22Root("gate-t22-c6c-");
  try {
    chainUpTo(root, null);
    assert.equal(t22State(root).completed_by, "gate.mjs");
    const s = t22State(root);
    s.current_task_id = "t2";
    writeFileSync(t22StatePath(root), JSON.stringify(s));
    assert.equal(rec(root, "DEVELOP").status, 0);
    const after = t22State(root);
    assert.equal(after.pipeline_status, "running");
    assert.equal(after.completed_by, undefined);
    assert.equal(after.completed_at, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [step, counter] of [["API_TESTS", "api_fix"], ["E2E_TESTS", "e2e_fix"]]) {
  test(`T22 C2: ${step} FAIL counts toward ${counter} and escalates at the cap`, () => {
    const root = t22Root(`gate-t22-${counter}-`);
    try {
      chainUpTo(root, step);
      assert.equal(rec(root, step, "FAIL").status, 1);
      assert.equal(t22State(root).iterations[counter], 1);
      assert.equal(rec(root, step, "FAIL").status, 1);
      assert.equal(t22State(root).iterations[counter], 2);
      const r = rec(root, step, "FAIL");
      assert.equal(r.status, 2, r.out);
      assert.equal(openEscalation(root)?.step, step);
      const s = t22State(root);
      assert.equal(s.pipeline_status, "escalated");
      assert.equal(s.step_history.at(-1).result, "ESCALATE");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("T22 C6: CERTIFICATION is refused while the brief is missing", () => {
  const root = t22Root("gate-t22-c6b-", { brief: false });
  try {
    chainUpTo(root, "CERTIFICATION");
    const r = rec(root, "CERTIFICATION", "PASS");
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /brief\.md missing/);
    assert.notEqual(t22State(root).pipeline_status, "completed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── T22 matrix: step x outcome cells the C1-C6 tests above leave uncovered. ──
const CHAIN_RUN = Object.fromEntries(CHAIN);
const FIX_STEPS = ["FIX_CODE", "FIX_TESTS", "FIX_VISUAL", "FIX_TEST_CODE", "FIX_API_TESTS", "FIX_E2E_TESTS"];
const openEsc = (root) =>
  writeFileSync(join(root, ".aid/pipeline/ESCALATION.json"), JSON.stringify({ status: "open", step: "X" }));
const closeEsc = (root) => rmSync(join(root, ".aid/pipeline/ESCALATION.json"));
const bytesOrNull = (root) => (existsSync(t22StatePath(root)) ? t22Bytes(root) : null);

test("T22 matrix: a SKIPPED for a non-skippable step is refused with nothing written, at the point it is due", () => {
  // WHY: only VISUAL_QA/E2E_TESTS may be skipped; a skip anywhere else would let the chain on without the work.
  const skip = (step) => ["--record", step, "--result", "SKIPPED", "--reason", "r"];
  const skips = Object.fromEntries(
    ["DEVELOP", "CODE_REVIEW", "AR_DESIGN", "AR_FUNCTION", "TEST_REVIEW", "PHASE_GATE", "AR_ACCEPTANCE", "API_TESTS", "CERTIFICATION"]
      .map((s) => [s, skip(s)]),
  );
  skips.E2E_TESTS = ["--record", "E2E_TESTS", "--result", "SKIPPED"]; // skippable, but never without a reason
  const root = t22Root("gate-t22-mx-skip-");
  try {
    for (const [name, run] of CHAIN) {
      if (skips[name]) {
        const before = bytesOrNull(root);
        const r = runGate(skips[name], root);
        assert.equal(r.status, 3, `${name}: ${r.out}`);
        assert.equal(bytesOrNull(root), before, `${name}: a refused skip writes nothing`);
      }
      assert.equal(run(root).status, 0, `${name} still runs normally after the refused skip`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 matrix: out of order AR_FUNCTION, PHASE_GATE, AR_ACCEPTANCE, E2E_TESTS are refused naming the predecessor", () => {
  // WHY: each is tried exactly one step early (predecessor not yet run), the smallest skip an agent can make.
  const tryEarly = new Set(["AR_FUNCTION", "PHASE_GATE", "AR_ACCEPTANCE", "E2E_TESTS"]);
  const root = t22Root("gate-t22-mx-order-");
  try {
    for (let i = 0; i < CHAIN.length; i += 1) {
      const next = CHAIN[i + 1]?.[0];
      if (tryEarly.has(next)) {
        const before = t22Bytes(root);
        const r = CHAIN_RUN[next](root);
        assert.equal(r.status, 3, `${next}: ${r.out}`);
        assert.match(r.out, new RegExp(`out of order: ${next} needs ${CHAIN[i][0]}`));
        assert.equal(t22Bytes(root), before, `${next}: a refusal writes nothing`);
      }
      assert.equal(CHAIN[i][1](root).status, 0, CHAIN[i][0]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 matrix: every ORDER step and every FIX_* is refused (exit 2, nothing written) while an escalation is open", () => {
  // WHY: C3 must hold for each step, not only the ones C3's test tries; closing it proves the refusal was the escalation.
  const root = t22Root("gate-t22-mx-esc-");
  try {
    for (const [name, run] of CHAIN) {
      openEsc(root);
      const before = bytesOrNull(root);
      const r = run(root);
      assert.equal(r.status, 2, `${name}: ${r.out}`);
      assert.match(r.out, /ESCALATION OPEN/);
      assert.equal(bytesOrNull(root), before, `${name}: nothing written`);
      closeEsc(root);
      assert.equal(run(root).status, 0, `${name} runs once the escalation is gone`);
    }
    for (const fix of FIX_STEPS) {
      openEsc(root);
      const before = t22Bytes(root);
      const r = rec(root, fix);
      assert.equal(r.status, 2, `${fix}: ${r.out}`);
      assert.equal(t22Bytes(root), before, `${fix}: nothing written`);
      closeEsc(root);
      assert.equal(rec(root, fix).status, 0, `${fix} records once the escalation is gone`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// [step, counter at its cap, the failing run that escalates]
const ESCALATE_AT = [
  ["TDD", { test_fix: 2 }, (r) => rec(r, "TDD", "FAIL")],
  ["VISUAL_QA", { visual_qa: 5 }, (r) => scored(r, "VISUAL_QA", { overall: 5, verdict: "FAIL" })],
  ["TEST_REVIEW", { test_review: 5 }, (r) => scored(r, "TEST_REVIEW", { overall: 5 })],
  ["PHASE_GATE", { phase_gate_reexamine: 5 }, (r) => scored(r, "PHASE_GATE", { verdict: "FAIL" })],
  ["API_TESTS", { api_fix: 2 }, (r) => rec(r, "API_TESTS", "FAIL")],
  ["E2E_TESTS", { e2e_fix: 2 }, (r) => rec(r, "E2E_TESTS", "FAIL")],
];
for (const [step, cap, escalate] of ESCALATE_AT) {
  const nextName = CHAIN[CHAIN.findIndex(([n]) => n === step) + 1][0];
  test(`T22 matrix: ${step} escalated at its cap: an accepting resolve lets ${nextName} run, a rejecting one does not`, () => {
    // WHY: RESOLVED_ACCEPT is the only way past an exhausted step; a rejection must leave the ESCALATE row blocking.
    for (const [how, accepted] of [["accept as tracked debt", true], ["raise it and re-run", false]]) {
      const root = t22Root("gate-t22-mx-res-");
      try {
        chainUpTo(root, step);
        setIterations(root, cap);
        const e = escalate(root);
        assert.equal(e.status, 2, `${step} at cap: ${e.out}`);
        assert.equal(userResolves(root, how).status, 0);
        const last = t22State(root).step_history.at(-1);
        assert.equal(last.step, step);
        // Owner decision 2026-11-23 (option A): a rejection records RESOLVED_RETRY (fresh rounds for the
        // step), which does not satisfy the next step either - the assertion below still guards that.
        assert.equal(last.result, accepted ? "RESOLVED_ACCEPT" : "RESOLVED_RETRY", how);
        const n = CHAIN_RUN[nextName](root);
        assert.equal(n.status, accepted ? 0 : 3, `${nextName} after "${how}": ${n.out}`);
        if (!accepted) assert.match(n.out, new RegExp(`${nextName} needs ${step}`));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
}

test("T22 matrix: E2E_TESTS PASS advances to CERTIFICATION, which then completes", () => {
  // WHY: CHAIN only ever skips E2E_TESTS, so the real PASS path was never exercised.
  const root = t22Root("gate-t22-mx-e2e-");
  try {
    chainUpTo(root, "E2E_TESTS");
    assert.equal(rec(root, "E2E_TESTS", "PASS").status, 0);
    assert.equal(t22State(root).current_step, "CERTIFICATION");
    assert.equal(rec(root, "CERTIFICATION", "PASS").status, 0);
    assert.equal(t22State(root).completed_by, "gate.mjs");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// [fix step, the step it returns to, the failing run that sends work to the fix]
const FIX_PASS = [
  ["FIX_TESTS", "TDD", (r) => rec(r, "TDD", "FAIL")],
  ["FIX_TEST_CODE", "TEST_REVIEW", (r) => scored(r, "TEST_REVIEW", { overall: 5 })],
  ["FIX_API_TESTS", "API_TESTS", (r) => rec(r, "API_TESTS", "FAIL")],
  ["FIX_E2E_TESTS", "E2E_TESTS", (r) => rec(r, "E2E_TESTS", "FAIL")],
];
for (const [fix, key, fail] of FIX_PASS) {
  test(`T22 matrix: ${key} FAIL -> ${fix} DONE points current_step back to ${key}, which then passes`, () => {
    // WHY: the fix row is the loop's return edge; if it pointed elsewhere a resuming agent would leave the loop.
    const root = t22Root("gate-t22-mx-fix-");
    try {
      chainUpTo(root, key);
      assert.equal(fail(root).status, 1);
      assert.equal(t22State(root).current_step, fix);
      assert.equal(rec(root, fix).status, 0);
      const s = t22State(root);
      assert.equal(s.current_step, key);
      assert.deepEqual([s.step_history.at(-1).step, s.step_history.at(-1).recorded_by], [fix, "gate.mjs"]);
      // The CHAIN records E2E_TESTS as a reasoned SKIP; after a FAIL a skip is refused (review r8), so the
      // fixed suite is re-run and passes.
      const again = key === "E2E_TESTS" ? rec(root, "E2E_TESTS", "PASS") : CHAIN_RUN[key](root);
      assert.equal(again.status, 0, `${key} passes after ${fix}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("T22 matrix: without enforce_order, steps record out of order and past an open escalation, with no current_step", () => {
  // WHY: old configs must keep pre-T22 behaviour: no order check, no C3 refusal, no current_step written.
  const root = t22Root("gate-t22-mx-legacy-", { enforce: false });
  try {
    openEsc(root);
    const steps = [
      () => rec(root, "AR_ACCEPTANCE", "PASS"), () => rec(root, "API_TESTS", "PASS"), () => rec(root, "E2E_TESTS", "PASS"),
      () => rec(root, "AR_FUNCTION", "DONE"), () => rec(root, "TDD", "PASS"), () => rec(root, "AR_DESIGN", "DONE"),
      () => scored(root, "TEST_REVIEW", { overall: 9.6 }), () => rec(root, "FIX_CODE"), () => rec(root, "DEVELOP"),
    ];
    for (const run of steps) {
      const r = run();
      assert.equal(r.status, 0, r.out);
    }
    const s = t22State(root);
    assert.equal(s.current_step, undefined);
    assert.equal(s.step_history.length, steps.length);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 matrix: without enforce_order, CERTIFICATION completes a full chain even with an escalation file present", () => {
  // WHY: legacy skips C1/C3; C6 (the only writer of completed) still runs and must pass a complete chain.
  const root = t22Root("gate-t22-mx-legacy-cert-", { enforce: false });
  try {
    chainUpTo(root, "CERTIFICATION");
    openEsc(root);
    assert.equal(rec(root, "CERTIFICATION", "PASS").status, 0);
    const s = t22State(root);
    assert.deepEqual([s.pipeline_status, s.completed_by, s.current_step], ["completed", "gate.mjs", undefined]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── T22 matrix probe fixes: each test below was red before its fix in gate.mjs. ──
test("T22 probe: a re-review after CERTIFICATION re-opens the run and the later steps must run again", () => {
  // WHY: stale PASS rows still counted, so a FIX left `completed` standing and a second
  // CERTIFICATION was accepted without AR_DESIGN..E2E_TESTS re-running after the new review.
  for (const overall of [8, 9.6]) {
    const root = t22Root("gate-t22-reopen-");
    try {
      chainUpTo(root, null);
      const rr = scored(root, "CODE_REVIEW", { overall });
      assert.equal(rr.status, overall >= 9.5 ? 0 : 1, rr.out);
      const s = t22State(root);
      assert.equal(s.pipeline_status, "running", `overall ${overall}`);
      assert.equal(s.completed_by, undefined);
      const c = check(root);
      assert.equal(c.status, 1, c.out);
      assert.match(c.out, /AR_DESIGN/);
      assert.equal(rec(root, "CERTIFICATION", "PASS").status, 3, `overall ${overall}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T22 probe: after a PHASE_GATE FIX or an AR_ACCEPTANCE GAP the step needs a new DEVELOP", () => {
  // WHY: the gate pointed current_step at DEVELOP but let the same step be re-scored at once.
  const root = t22Root("gate-t22-pgdev-");
  try {
    chainUpTo(root, "PHASE_GATE");
    assert.equal(scored(root, "PHASE_GATE", { verdict: "FAIL" }).status, 1);
    const before = t22Bytes(root);
    const r = scored(root, "PHASE_GATE", { verdict: "PASS" });
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /needs a new DEVELOP/);
    assert.equal(t22Bytes(root), before, "refusal writes nothing");
    chainUpTo(root, "AR_ACCEPTANCE");
    assert.equal(rec(root, "AR_ACCEPTANCE", "GAP").status, 1);
    assert.equal(t22State(root).step_history.at(-1).result, "GAP");
    assert.equal(rec(root, "AR_ACCEPTANCE", "PASS").status, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 probe: --task, --session or --result followed by another flag is no value", () => {
  // WHY: arg() returned the next argv, and PLAIN_NAME accepts "--session" and "--root" (runGate appends
  // --root), so a missing value became the task id, the task folder or the session the run is bound to.
  const root = t22Root("gate-t22-task-flag-");
  try {
    const before = t22Bytes(root);
    const r = runGate(["--record", "DEVELOP", "--task", "--session", "s1"], root);
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /--task <id>/);
    assert.equal(t22Bytes(root), before, "state.json unchanged");
    assert.equal(existsSync(join(root, ".aid/pipeline/--session")), false, "no task folder named after a flag");
    const res = runGate(["--record", "TDD", "--result", "--reason", "x"], root);
    assert.equal(res.status, 3, res.out);
    assert.match(res.out, /got undefined/, "the flag is not read as the result");
    assert.equal(t22Bytes(root), before, "state.json unchanged");
    // --session with no value is no session, not the session "--root"
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t9", "--session"], root).status, 0);
    const st = t22State(root);
    assert.equal(st.current_task_id, "t9");
    assert.equal(st.session_id, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 probe: --reason followed by another flag is no reason", () => {
  // WHY: arg() returned the next argv, so `--reason --root X` stored "--root" and the skip passed.
  const root = t22Root("gate-t22-reasonflag-");
  try {
    chainUpTo(root, "VISUAL_QA");
    const before = t22Bytes(root);
    const r = runGate(["--record", "VISUAL_QA", "--result", "SKIPPED", "--reason"], root);
    assert.equal(r.status, 3, r.out);
    assert.equal(t22Bytes(root), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 probe: a non-boolean enforce_order is a config error, not enforcement off", () => {
  // WHY: "true" (a string) silently disabled enforcement; PHASE_GATE then passed on an empty history.
  const root = t22Root("gate-t22-enfstr-");
  try {
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify({ ...T22_CONFIG, enforce_order: "true" }));
    const r = scored(root, "PHASE_GATE", { verdict: "PASS" });
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /enforce_order must be true or false/);
    assert.equal(rec(root, "DEVELOP").status, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 probe: the refusal on an empty history names DEVELOP plainly", () => {
  const root = t22Root("gate-t22-msg-");
  try {
    const r = scored(root, "CODE_REVIEW", { overall: 9.6 });
    assert.equal(r.status, 3);
    assert.match(r.out, /CODE_REVIEW needs a DEVELOP recorded for task t22 first/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C7: --check-complete --before API_TESTS ignores the later steps; DEVELOP missing exits 4", () => {
  // WHY: the Stop hook blocks only on the steps a Phase 4 turn owns. API_TESTS..CERTIFICATION may run
  // later, and a task with no DEVELOP has nothing to validate (a clarifying-question turn).
  const root = t22Root("gate-t22-c7-");
  const before = (r) => runGate(["--check-complete", "--before", "API_TESTS", "--if-enforced"], r);
  try {
    const none = before(root);
    assert.equal(none.status, 4, none.out);
    assert.match(none.out, /no DEVELOP recorded for task t22/);
    chainUpTo(root, "TDD");
    const mid = before(root);
    assert.equal(mid.status, 1, mid.out);
    assert.match(mid.out, /missing TDD, AR_FUNCTION/);
    assert.doesNotMatch(mid.out, /API_TESTS|CERTIFICATION/);
    chainUpTo(root, "API_TESTS");
    assert.equal(before(root).status, 0);
    assert.equal(check(root).status, 1, "the full check still wants API_TESTS..CERTIFICATION");
    assert.equal(runGate(["--check-complete", "--before", "DEVELOP"], root).status, 3);
    assert.equal(runGate(["--check-complete", "--before", "NOPE"], root).status, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C7: --check-complete with no state.json reports that no DEVELOP is recorded (exit 4)", () => {
  const root = t22Root("gate-t22-c7-nostate-");
  try {
    rmSync(join(root, ".aid/pipeline/state.json"), { force: true });
    const r = runGate(["--check-complete", "--before", "API_TESTS", "--if-enforced"], root);
    assert.equal(r.status, 4, r.out);
    assert.match(r.out, /DEVELOP/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 C7: --if-enforced passes a legacy project and refuses a non-boolean enforce_order", () => {
  const legacy = t22Root("gate-t22-c7l-", { enforce: false });
  const bad = t22Root("gate-t22-c7b-");
  try {
    const r = runGate(["--check-complete", "--before", "API_TESTS", "--if-enforced"], legacy);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /enforce_order is off/);
    writeFileSync(join(bad, ".aid/pipeline/config.json"), JSON.stringify({ ...T22_CONFIG, enforce_order: "true" }));
    assert.equal(runGate(["--check-complete", "--if-enforced"], bad).status, 3);
    writeFileSync(join(bad, ".aid/pipeline/config.json"), "{ not json");
    assert.equal(runGate(["--check-complete", "--if-enforced"], bad).status, 3, "an unparsable config fails closed");
  } finally {
    rmSync(legacy, { recursive: true, force: true });
    rmSync(bad, { recursive: true, force: true });
  }
});

test("T22: a 'keep working' resolve gives the capped step a fresh set of rounds", () => {
  // WHY: agents no longer reset counters by hand, so without this the next FAIL escalated at once
  // and "keep working" bought zero rounds.
  const root = t22Root("gate-t22-retry-");
  try {
    chainUpTo(root, "TDD");
    assert.equal(rec(root, "TDD", "FAIL").status, 1);
    assert.equal(rec(root, "TDD", "FAIL").status, 1);
    assert.equal(rec(root, "TDD", "FAIL").status, 2, "cap 2 spent -> ESCALATE");
    assert.equal(userResolves(root, "keep working: the fixture was wrong").status, 0);
    const s = t22State(root);
    assert.equal(s.iterations.test_fix, 0);
    assert.equal(s.current_step, "TDD");
    assert.equal(s.pipeline_status, "running");
    assert.equal(s.step_history.at(-1).result, "RESOLVED_RETRY");
    const again = rec(root, "TDD", "FAIL");
    assert.equal(again.status, 1, again.out);
    assert.equal(rec(root, "TDD", "PASS").status, 0);
    assert.equal(rec(root, "AR_FUNCTION", "DONE").status, 0, "a retry row does not break the chain");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22: an 'abort' resolve stops the run (aborted), so the Stop hook no longer blocks on it", () => {
  // WHY: an abort note used to count as 'keep working', which set the run back to running and left
  // the user behind the Stop hook for up to 6 h with no documented way out.
  const root = t22Root("gate-t22-abort-");
  try {
    chainUpTo(root, "TDD");
    setIterations(root, { test_fix: 2 });
    assert.equal(rec(root, "TDD", "FAIL").status, 2);
    assert.equal(userResolves(root, "abort: requirements changed").status, 0);
    const s = t22State(root);
    assert.equal(s.pipeline_status, "aborted");
    assert.equal(s.step_history.at(-1).result, "RESOLVED_ABORT");
    assert.equal(s.iterations.test_fix, 2, "an abort is not a retry: no fresh rounds");
    assert.equal(rec(root, "AR_FUNCTION", "DONE").status, 3, "an aborted step does not satisfy the next");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r1: a new DEVELOP after an abort sets the run back to running", () => {
  // WHY: 'aborted' stuck across tasks, so the Stop hook (which checks running runs) never checked again.
  const root = t22Root("gate-t22-abort-dev-");
  try {
    chainUpTo(root, "TDD");
    setIterations(root, { test_fix: 2 });
    assert.equal(rec(root, "TDD", "FAIL").status, 2);
    assert.equal(userResolves(root, "abort: rescoped").status, 0);
    assert.equal(t22State(root).pipeline_status, "aborted");
    assert.equal(rec(root, "DEVELOP").status, 0);
    assert.equal(t22State(root).pipeline_status, "running");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r1: an 'abort' note wins over the cost brake's passing-review accept", () => {
  const root = t22Root("gate-t22-abort-cost-");
  try {
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify({ ...T22_CONFIG, cost_limits: { max_per_run_usd: T17_USD / 2 } }));
    assert.equal(rec(root, "DEVELOP").status, 0);
    assert.equal(runGate(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall: 9.6 }), "--usage", T17_USAGE], root).status, 2);
    assert.equal(userResolves(root, "abort: too expensive").status, 0);
    const s = t22State(root);
    assert.equal(s.step_history.at(-1).result, "RESOLVED_ABORT");
    assert.equal(s.pipeline_status, "aborted");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r1: a cost brake on a failing review, kept working, keeps its counter and runs again", () => {
  // WHY: no row was written, so the status stayed 'escalated' and the Stop hook stopped checking.
  const root = t22Root("gate-t22-cost-retry-");
  try {
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify({ ...T22_CONFIG, cost_limits: { max_per_run_usd: T17_USD / 2 } }));
    assert.equal(rec(root, "DEVELOP").status, 0);
    setIterations(root, { code_review: 2 });   // non-zero, so a wrongly-applied reset is visible
    assert.equal(runGate(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall: 6 }), "--usage", T17_USAGE], root).status, 2);
    const before = t22State(root).iterations.code_review;
    assert.ok(before > 0, `counter before the decision: ${before}`);
    assert.equal(userResolves(root, "continue with a new budget").status, 0);
    const s = t22State(root);
    assert.equal(s.pipeline_status, "running");
    assert.equal(s.step_history.at(-1).result, "RESOLVED_RETRY");
    assert.equal(s.iterations.code_review, before, "a cost brake is not a cap: no fresh rounds");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r1: a second decision on an already-closed escalation is refused", () => {
  // WHY: a later 'accept' on a closed escalation added a RESOLVED_ACCEPT row and moved the chain on.
  const root = t22Root("gate-t22-reresolve-");
  try {
    chainUpTo(root, "TDD");
    setIterations(root, { test_fix: 2 });
    assert.equal(rec(root, "TDD", "FAIL").status, 2);
    assert.equal(userResolves(root, "keep working").status, 0);
    const r = userResolves(root, "accept it after all");
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /nothing open/);
    assert.notEqual(t22State(root).step_history.at(-1).result, "RESOLVED_ACCEPT");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r1: 'keep working' on PHASE_GATE goes back through a new DEVELOP", () => {
  // WHY: a retry let PHASE_GATE be re-scored at once, while its normal FIX path is a new DEVELOP.
  const root = t22Root("gate-t22-pg-retry-");
  try {
    chainUpTo(root, "PHASE_GATE");
    setIterations(root, { phase_gate_reexamine: 5 });
    assert.equal(scored(root, "PHASE_GATE", { verdict: "FAIL" }).status, 2);
    assert.equal(userResolves(root, "keep working").status, 0);
    assert.equal(t22State(root).current_step, "DEVELOP");
    const again = scored(root, "PHASE_GATE", { verdict: "PASS" });
    assert.equal(again.status, 3, again.out);
    assert.match(again.out, /needs a new DEVELOP/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r2: a 'keep working' retry of a review needs its fix row before the re-review", () => {
  // WHY: a capped review is below threshold; the retry let it be re-scored with no FIX_CODE row.
  const root = t22Root("gate-t22-retry-fix-");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    setIterations(root, { code_review: 5 });
    assert.equal(scored(root, "CODE_REVIEW", { overall: 6 }).status, 2);
    assert.equal(userResolves(root, "keep working").status, 0);
    const r = scored(root, "CODE_REVIEW", { overall: 9.6 });
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /FIX_CODE/);
    assert.match(r.out, /RESOLVED_RETRY/);
    assert.equal(rec(root, "FIX_CODE").status, 0);
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.6 }).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r2: a decision with an unreadable config is refused and the escalation stays open", () => {
  const root = t22Root("gate-t22-res-badcfg-");
  try {
    chainUpTo(root, "TDD");
    setIterations(root, { test_fix: 2 });
    assert.equal(rec(root, "TDD", "FAIL").status, 2);
    writeFileSync(join(root, ".aid/pipeline/config.json"), "{ not json");
    const r = userResolves(root, "accept");
    assert.equal(r.status, 3, r.out);
    assert.equal(JSON.parse(readFileSync(join(root, ".aid/pipeline/ESCALATION.json"), "utf8")).status, "open");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r3: AR_ACCEPTANCE GAPs count across DEVELOPs and escalate at max_acceptance_rounds", () => {
  // WHY: iterations.ar_acceptance_rounds had no writer, so the documented termination bound on the
  // GAP -> DEVELOP -> ... -> AR_ACCEPTANCE loop was decorative.
  const root = t22Root("gate-t22-gapcap-");
  try {
    writeFileSync(join(root, ".aid/pipeline/config.json"),
      JSON.stringify({ ...T22_CONFIG, autoresearch: { ar_acceptance: { max_acceptance_rounds: 2 } } }));
    for (let round = 1; round <= 2; round += 1) {
      chainUpTo(root, "AR_ACCEPTANCE");
      const g = rec(root, "AR_ACCEPTANCE", "GAP");
      assert.equal(g.status, 1, `round ${round}: ${g.out}`);
      assert.equal(t22State(root).iterations.ar_acceptance_rounds, round, "a new DEVELOP keeps the count");
    }
    chainUpTo(root, "AR_ACCEPTANCE");
    const e = rec(root, "AR_ACCEPTANCE", "GAP");
    assert.equal(e.status, 2, e.out);
    assert.match(e.out, /acceptance round\(s\)/);
    assert.equal(JSON.parse(readFileSync(join(root, ".aid/pipeline/ESCALATION.json"), "utf8")).status, "open");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r3: a corrupt ESCALATION.json can be closed by the user's decision", () => {
  // WHY: a corrupt file counts as open, so every --record was refused and --resolve crashed (exit 1).
  const root = t22Root("gate-t22-esc-corrupt-");
  try {
    assert.equal(rec(root, "DEVELOP").status, 0);
    writeFileSync(join(root, ".aid/pipeline/ESCALATION.json"), "{ not json");
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.6 }).status, 2, "a corrupt file counts as open");
    const r = userResolves(root, "the file was corrupt, carry on");
    assert.equal(r.status, 0, r.out);
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.6 }).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r4: an aborted run refuses every step but a new DEVELOP, and cannot be certified", () => {
  // WHY: abort only set a status; the agent could keep recording up to CERTIFICATION, which turned
  // "aborted" into "completed", while the Stop hook skipped the aborted run.
  const root = t22Root("gate-t22-abort-enforced-");
  try {
    chainUpTo(root, "TDD");
    setIterations(root, { test_fix: 2 });
    assert.equal(rec(root, "TDD", "FAIL").status, 2);
    assert.equal(userResolves(root, "abort: requirements changed").status, 0);
    const before = t22Bytes(root);
    for (const r of [rec(root, "TDD", "PASS"), scored(root, "CODE_REVIEW", { overall: 9.6 }), rec(root, "CERTIFICATION", "PASS")]) {
      assert.equal(r.status, 3, r.out);
      assert.match(r.out, /aborted/);
    }
    assert.equal(t22Bytes(root), before, "a refusal writes nothing");
    assert.equal(rec(root, "DEVELOP").status, 0, "a new DEVELOP starts a new run");
    assert.equal(t22State(root).pipeline_status, "running");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r4: closing a corrupt escalation also clears a stuck 'escalated' status", () => {
  const root = t22Root("gate-t22-esc-corrupt-unstick-");
  try {
    chainUpTo(root, "TDD");
    setIterations(root, { test_fix: 2 });
    assert.equal(rec(root, "TDD", "FAIL").status, 2);
    assert.equal(t22State(root).pipeline_status, "escalated");
    writeFileSync(join(root, ".aid/pipeline/ESCALATION.json"), "{ not json");
    assert.equal(userResolves(root, "file was corrupt").status, 0);
    assert.equal(t22State(root).pipeline_status, "running");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r5: classifyResolve — abort wins, accept continues, anything else retries", () => {
  assert.equal(classifyResolve("abort: stop", {}).result, "RESOLVED_ABORT");
  assert.equal(classifyResolve("abort: too costly", { cost_brake: true, braked_result: "PASS" }).result, "RESOLVED_ABORT");
  assert.equal(classifyResolve("accepted as debt", {}).result, "RESOLVED_ACCEPT");
  assert.equal(classifyResolve("new budget", { cost_brake: true, braked_result: "PASS" }).result, "RESOLVED_ACCEPT");
  assert.equal(classifyResolve("acceptance criteria unmet", {}).result, "RESOLVED_RETRY");
  const keep = classifyResolve("new budget", { cost_brake: true, braked_result: "FIX" });
  assert.deepEqual([keep.result, keep.keep_counter], ["RESOLVED_RETRY", true]);
});

test("T22 review r5: repeating the same decision after a failed file close adds no second row", () => {
  const root = t22Root("gate-t22-res-dup-");
  try {
    chainUpTo(root, "TDD");
    setIterations(root, { test_fix: 2 });
    assert.equal(rec(root, "TDD", "FAIL").status, 2);
    const escPath = join(root, ".aid/pipeline/ESCALATION.json");
    const open = readFileSync(escPath, "utf8");
    assert.equal(userResolves(root, "keep working").status, 0);
    const rows = t22State(root).step_history.length;
    writeFileSync(escPath, open);   // as if the close had failed: the row is written, the file still open
    assert.equal(userResolves(root, "keep working").status, 0);
    assert.equal(t22State(root).step_history.length, rows, "no duplicate RESOLVED_RETRY row");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r5: a task id that is not a plain name never becomes a brief path", () => {
  const root = t22Root("gate-t22-taskid-", { state: { current_task_id: "..", pipeline_status: "running" }, brief: false });
  try {
    writeFileSync(join(root, ".aid/brief.md"), "# not a task brief\n");   // what ".." would resolve to
    assert.equal(rec(root, "DEVELOP").status, 0);
    const r = runGate(["--check-complete"], root);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /brief\.md missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r5: an internal error exits 3, never 1 (which callers read as FIX / steps missing)", () => {
  const root = t22Root("gate-t22-crash-");
  try {
    mkdirSync(join(root, ".aid/pipeline/ESCALATION.json"));   // a directory: reading and writing it throw
    const r = userResolves(root, "anything");
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /internal error/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r6: --record DEVELOP --task starts a second task: new id, session, fresh counters", () => {
  // WHY: the prompts said state.json is created once and never hand-edited, but nothing else set
  // current_task_id/session_id, so a second task ran under the first task's id and session.
  const root = t22Root("gate-t22-task2-");
  try {
    chainUpTo(root, null);
    assert.equal(t22State(root).pipeline_status, "completed");
    setIterations(root, { visual_qa: 3, phase_gate_reexamine: 2 });
    const r = runGate(["--record", "DEVELOP", "--task", "t23", "--session", "sess-2"], root);
    assert.equal(r.status, 0, r.out);
    const s = t22State(root);
    assert.deepEqual([s.current_task_id, s.session_id, s.pipeline_status], ["t23", "sess-2", "running"]);
    assert.equal(s.iterations.visual_qa ?? 0, 0, "another task starts from zero counters");
    assert.equal(s.iterations_task_id, "t23");
    assert.equal(s.step_history.at(-1).task_id, "t23", "the DEVELOP row belongs to the new task");
    const c = runGate(["--check-complete"], root);
    assert.match(c.out, /brief\.md missing \(\.aid\/pipeline\/t23\/brief\.md\)/, "CERTIFICATION would check the new brief");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r6: --task is a plain name and goes only with --record DEVELOP", () => {
  const root = t22Root("gate-t22-task-bad-");
  try {
    assert.equal(runGate(["--record", "DEVELOP", "--task", "../x"], root).status, 3);
    assert.equal(runGate(["--record", "AR_DESIGN", "--result", "DONE", "--task", "t9"], root).status, 3);
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t9", "--session", "a b/../c"], root).status, 3);
    // a keyword must be a whole word: "stop-gap" and "accept-ish" are notes, not decisions
    assert.equal(classifyResolve("stop-gap: lowered threshold", {}).result, "RESOLVED_RETRY");
    assert.equal(classifyResolve("accept-ish, keep going", {}).result, "RESOLVED_RETRY");
    assert.equal(classifyResolve("stop: wrong direction", {}).result, "RESOLVED_ABORT");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r6: a note starting with 'stop' ends the run; the decision texts name the keywords", () => {
  assert.equal(classifyResolve("stop here", { cost_brake: true, braked_result: "PASS" }).result, "RESOLVED_ABORT");
  const root = t22Root("gate-t22-keywords-");
  try {
    chainUpTo(root, "TDD");
    setIterations(root, { test_fix: 2 });
    assert.equal(rec(root, "TDD", "FAIL").status, 2);
    const how = JSON.parse(readFileSync(join(root, ".aid/pipeline/ESCALATION.json"), "utf8")).how_to_resolve;
    assert.match(how, /"accept"/);
    assert.match(how, /"abort" or "stop"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r8: a failed E2E_TESTS or VISUAL_QA cannot be skipped afterwards", () => {
  // WHY: "nothing is skipped" — FAIL then SKIPPED bypassed e2e_fix's cap and CERTIFICATION completed.
  const root = t22Root("gate-t22-skip-after-fail-");
  try {
    chainUpTo(root, "E2E_TESTS");
    assert.equal(rec(root, "E2E_TESTS", "FAIL").status, 1);
    const before = t22Bytes(root);
    const r = rec(root, "E2E_TESTS", "SKIPPED", "--reason", "flaky");
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /not skipped/);
    assert.equal(t22Bytes(root), before, "nothing written");
    assert.equal(rec(root, "CERTIFICATION", "PASS").status, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const vq = t22Root("gate-t22-skip-after-fix-");
  try {
    chainUpTo(vq, "VISUAL_QA");
    assert.equal(scored(vq, "VISUAL_QA", { overall: 3, verdict: "FAIL" }).status, 1);
    assert.equal(rec(vq, "FIX_VISUAL").status, 0);
    assert.equal(rec(vq, "VISUAL_QA", "SKIPPED", "--reason", "no UI after all").status, 3);
  } finally {
    rmSync(vq, { recursive: true, force: true });
  }
});

test("T22 review r8: --brief-check never overwrites an open escalation", () => {
  const root = t22Root("gate-t22-briefcheck-esc-");
  try {
    chainUpTo(root, "TDD");
    setIterations(root, { test_fix: 2 });
    assert.equal(rec(root, "TDD", "FAIL").status, 2);
    const esc = join(root, ".aid/pipeline/ESCALATION.json");
    const open = readFileSync(esc, "utf8");
    const draft = join(root, "brief.draft.md");
    writeFileSync(draft, "---\nsurfaces:\n  - name: a\n    path: a\n  - name: b\n    path: b\n  - name: c\n    path: c\n---\n");
    const r = runGate(["--brief-check", draft], root);
    assert.equal(r.status, 2, r.out);
    assert.equal(readFileSync(esc, "utf8"), open, "the open escalation is untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r10: a cost brake on a failing review says that 'accept' would skip past it", () => {
  const root = t22Root("gate-t22-cost-accept-text-");
  try {
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify({ ...T22_CONFIG, cost_limits: { max_per_run_usd: T17_USD / 2 } }));
    assert.equal(rec(root, "DEVELOP").status, 0);
    assert.equal(runGate(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall: 6 }), "--usage", T17_USAGE], root).status, 2);
    const how = JSON.parse(readFileSync(join(root, ".aid/pipeline/ESCALATION.json"), "utf8")).how_to_resolve;
    assert.match(how, /"accept"/);
    assert.match(how, /skip/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r11: starting another task over an unfinished one warns with the old task's missing steps", () => {
  const root = t22Root("gate-t22-task-switch-");
  try {
    chainUpTo(root, "TDD");
    const r = runGate(["--record", "DEVELOP", "--task", "t23"], root);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /WARNING: task t22 is left unfinished \(missing TDD, AR_FUNCTION/);
    const quiet = runGate(["--record", "DEVELOP", "--task", "t23"], root);
    assert.doesNotMatch(quiet.out, /WARNING/, "the same task again is not a switch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 AR_FUNCTION: a new task started without --session drops the old session, so the Stop hook checks it", () => {
  // WHY: the old task's session_id stayed, the Stop hook of the session doing the new task read the
  // run as "another session's" and skipped the step-order check: stopping after DEVELOP was allowed.
  const root = t22Root("gate-t22-task-nosess-");
  try {
    chainUpTo(root, null);
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t22", "--session", "sess-A"], root).status, 0);
    assert.equal(t22State(root).session_id, "sess-A");
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t23"], root).status, 0);
    assert.equal(t22State(root).session_id, undefined, "the previous task's session is not kept");
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t23", "--session", "sess-B"], root).status, 0);
    assert.equal(rec(root, "DEVELOP").status, 0);
    assert.equal(t22State(root).session_id, "sess-B", "a plain DEVELOP round (no --task) keeps the session");
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t23"], root).status, 0);
    assert.equal(t22State(root).session_id, undefined,
      "the same task resumed without --session (a new session) drops the old id, so the hook checks it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 AR_FUNCTION: a dual VISUAL_QA reviewer with verdict FAIL and no number still vetoes", () => {
  // WHY: mergeReviews dropped a reviewer without a numeric overall, so its FAIL verdict was lost and
  // the other reviewer's passing number decided the round.
  assert.equal(mergeReviews([{ overall: 9.2, verdict: "PASS" }, { verdict: "FAIL" }], { carryVerdict: true }).verdict, "FAIL");
  assert.equal(mergeReviews([{ overall: 9.2, verdict: "PASS" }, {}], { carryVerdict: true }).verdict, "PASS");
  const root = t22Root("gate-t22-c5-nonum-");
  try {
    chainUpTo(root, "VISUAL_QA");
    const r = runGate(["--step", "VISUAL_QA", "--scores", JSON.stringify({ overall: 9.2, verdict: "PASS" }),
      "--scores-b", JSON.stringify({ verdict: "FAIL", issues: ["button does nothing"] })], root);
    assert.equal(r.status, 1, r.out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22 review r1: --should-spawn-dual ignores a counter left by another task", () => {
  const root = t22Root("gate-t22-dual-task-", { state: { current_task_id: "t22", pipeline_status: "running",
    iterations: { code_review: 3 }, iterations_task_id: "older-task" } });
  try {
    const r = runGate(["--should-spawn-dual", "--step", "CODE_REVIEW"], root);
    assert.match(r.out, /round 1 -> DUAL/, "round 1 of this task spawns two reviewers");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22: a halted autoresearch run records ESCALATE (with a reason), never DONE", () => {
  // WHY: AR_DESIGN/AR_FUNCTION could only record DONE, so a run that halted (restore failed, rubric
  // tampered) was recorded as done and let TDD run; AR_ACCEPTANCE at its round cap had no honest result.
  const root = t22Root("gate-t22-ar-esc-");
  try {
    chainUpTo(root, "AR_DESIGN");
    assert.equal(rec(root, "AR_DESIGN", "ESCALATE").status, 3, "ESCALATE needs --reason");
    const r = rec(root, "AR_DESIGN", "ESCALATE", "--reason", "restore-failed");
    assert.equal(r.status, 2, r.out);
    assert.equal(JSON.parse(readFileSync(join(root, ".aid/pipeline/ESCALATION.json"), "utf8")).status, "open");
    assert.equal(rec(root, "TDD", "PASS").status, 2, "nothing is recorded while it is open");
    assert.equal(userResolves(root, "accept: the restore was checked by hand").status, 0);
    assert.equal(rec(root, "TDD", "PASS").status, 0);
    assert.equal(rec(root, "AR_FUNCTION", "ESCALATE", "--reason", "restore-failed").status, 2,
      "AR_FUNCTION halts the same way");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22: a stray FIX_CODE after CERTIFICATION re-opens the run (the stamp no longer describes it)", () => {
  const root = t22Root("gate-t22-stray-fix-");
  try {
    chainUpTo(root, null);
    assert.equal(t22State(root).completed_by, "gate.mjs");
    assert.equal(rec(root, "FIX_CODE").status, 0);
    const s = t22State(root);
    assert.deepEqual([s.pipeline_status, s.completed_by], ["running", undefined]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22: an ERROR row after CERTIFICATION leaves the run certified (a mistyped call is not an event)", () => {
  // WHY: the order window ignores ERROR rows, but the status rule did not: one `--scores '{}'` on a finished
  // run set it back to running and dropped the completion stamp, with the chain itself unchanged.
  const root = t22Root("gate-t22-error-row-");
  try {
    chainUpTo(root, null);
    const before = t22State(root);
    const r = scored(root, "CODE_REVIEW", {});
    assert.equal(r.status, 3, r.out);
    const s = t22State(root);
    assert.equal(s.step_history.at(-1).result, "ERROR", "the bad call is still on record");
    assert.deepEqual([s.pipeline_status, s.completed_by], ["completed", "gate.mjs"]);
    assert.deepEqual([s.completed_at, s.current_step], [before.completed_at, before.current_step], "stamp and step kept");
    assert.equal(runGate(["--check-complete", "--before", "CERTIFICATION"], root).status, 0, "chain still complete");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22: an ERROR row in mid-run moves neither the status nor the step", () => {
  // WHY: the ERROR-row guard covers every status rule, not only the certified one: a mistyped call while a
  // run is escalated by hand (no ESCALATION.json) must not set it back to running. The status half is the
  // red-on-revert check; current_step is pinned as a non-regression check (nextStep ignores ERROR anyway).
  const root = t22Root("gate-t22-error-row-mid-");
  try {
    chainUpTo(root, "TDD");
    const s0 = t22State(root);
    s0.pipeline_status = "escalated";
    writeFileSync(t22StatePath(root), JSON.stringify(s0));
    assert.equal(scored(root, "CODE_REVIEW", {}).status, 3);
    const s = t22State(root);
    assert.equal(s.step_history.at(-1).result, "ERROR", "the bad call is still on record");
    assert.deepEqual([s.pipeline_status, s.current_step], ["escalated", s0.current_step]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("T22: AR_ACCEPTANCE at its round cap records ESCALATE and the run is escalated", () => {
  const acc = t22Root("gate-t22-ar-acc-");
  try {
    chainUpTo(acc, "AR_ACCEPTANCE");
    assert.equal(rec(acc, "AR_ACCEPTANCE", "ESCALATE", "--reason", "round cap reached").status, 2);
    assert.equal(t22State(acc).pipeline_status, "escalated");
  } finally {
    rmSync(acc, { recursive: true, force: true });
  }
});

test("T22: --record VISUAL_QA --result PASS is refused (a visual pass must be scored through --step)", () => {
  const root = t22Root("gate-t22-vqa-record-");
  try {
    chainUpTo(root, "VISUAL_QA");
    const before = readFileSync(join(root, ".aid/pipeline/state.json"), "utf8");
    assert.equal(rec(root, "VISUAL_QA", "PASS").status, 3);
    assert.equal(readFileSync(join(root, ".aid/pipeline/state.json"), "utf8"), before, "nothing is written");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 3.1.3 (t313a): the T22 follow-ups ──

const withRoot = (prefix, opts, fn) => {
  const root = t22Root(prefix, opts);
  try { return fn(root); } finally {
    try { chmodSync(t22StatePath(root), 0o644); } catch { /* no state file */ }
    rmSync(root, { recursive: true, force: true });
  }
};
// runGate drops stderr on exit 0; a warning on a successful run needs both streams.
const runGateBoth = (args, root) => {
  const r = spawnSync(process.execPath, [GATE_MJS, ...args, "--root", root],
    { encoding: "utf8", env: gateEnv() });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") + (r.error ? String(r.error) : "") };
};
const THREE_SURFACES = brief(["surfaces:", SURFACE("a", "a/"), SURFACE("b", "b/"), SURFACE("c", "c/")].join("\n"));
// --brief-check needs thresholds.max_surfaces (config.default.json ships 2); T22_CONFIG has no such key.
const withSurfaceCap = (root, enforce = true) => writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify(
  { ...T22_CONFIG, enforce_order: enforce ? true : undefined, thresholds: { ...T22_CONFIG.thresholds, max_surfaces: 2 } }));

test("3.1.3 U3: SELF_REVIEW and DESIGN_REVIEW have no fail branch, so --result FAIL is refused and nothing is written", () => {
  // WHY: both steps accepted FAIL and exited 0, so a failed review was recorded as a success exit.
  for (const enforce of [true, false]) {
    withRoot("gate-313-u3-", { enforce }, (root) => {
      assert.equal(rec(root, "DEVELOP").status, 0);
      for (const step of ["SELF_REVIEW", "DESIGN_REVIEW"]) {
        const before = t22Bytes(root);
        const refused = rec(root, step, "FAIL");
        assert.equal(refused.status, 3, `${step} enforce=${enforce}`);
        // Positive marker: exit 3 comes from the result refusal (it names the accepted results), not another exit-3 path.
        assert.match(refused.out, /--result PASS\|DONE\b/, `${step}: ${refused.out}`);
        assert.equal(t22Bytes(root), before, `${step} FAIL wrote nothing`);
        assert.equal(rec(root, step, "DONE").status, 0, `${step} DONE still records`);
        const afterDone = t22Bytes(root);
        assert.notEqual(afterDone, before, `${step} DONE row was written`);
        assert.equal(rec(root, step, "PASS").status, 0, `${step} PASS still records`);
        assert.notEqual(t22Bytes(root), afterDone, `${step} PASS row was written`);
      }
    });
  }
});

test("3.1.3 U5: with enforce_order, spend over the brake opens the escalation even when state.json cannot be written",
  ROOT_SKIP, () => {
  // WHY: a failed state write exited 3 before the cost brake ran, so an unwritable state.json let every
  // later review be charged with no escalation ever opened.
  withRoot("gate-313-u5-", {}, (root) => {
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify({ ...T22_CONFIG, cost_limits: { max_per_run_usd: T17_USD / 2 } }));
    assert.equal(rec(root, "DEVELOP").status, 0);
    chmodSync(t22StatePath(root), 0o444);
    const run = () => runGate(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall: 9.6 }), "--usage", T17_USAGE], root);
    const r = run();
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, /could not write state\.json/, "precondition: the state write really failed");
    const e = JSON.parse(readFileSync(join(root, ".aid/pipeline/ESCALATION.json"), "utf8"));
    assert.deepEqual([e.status, e.cost_brake], ["open", true]);
    // Lift both other causes of exit 2/3 (read-only state, spend over the brake): only the escalation is left.
    chmodSync(t22StatePath(root), 0o644);
    writeFileSync(join(root, ".aid/pipeline/config.json"), JSON.stringify(T22_CONFIG));
    assert.equal(run().status, 2, "the next call is stopped by the open escalation");
  });
});

test("3.1.3 U5: without enforce_order a lost state write keeps the review's decision (pre-T22 exit, not 3)",
  ROOT_SKIP, () => {
  // WHY: U5 moved the lost-row exit 3; it must stay enforce_order-only, or every legacy project with an
  // unwritable state.json would get ERROR instead of its PASS / FIX.
  for (const [overall, want] of [[9.8, 0], [7, 1]]) {
    withRoot("gate-313-u5-legacy-", { enforce: false }, (root) => {
      chmodSync(t22StatePath(root), 0o444);
      const r = runGateBoth(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall })], root);
      assert.match(r.out, /could not write state\.json/, "precondition: the state write really failed");
      assert.equal(r.status, want, r.out);
    });
  }
});

test("3.1.3 U2: a row outside the chain leaves a certified run certified; a mid-run brief abort still aborts", () => {
  // WHY: a BRIEF_SCOPE escalation (accept or abort) or a DESIGN_REVIEW for the NEXT task re-opened or aborted
  // the previous, already certified run. A brief abort while a run is going must still stop it.
  for (const act of ["accept: one slice", "abort: split it", "design-review", "self-review"]) {
    withRoot("gate-313-u2-", {}, (root) => {
      withSurfaceCap(root);
      chainUpTo(root, null);
      const was = t22State(root);
      if (act === "design-review") {
        assert.equal(rec(root, "DESIGN_REVIEW", "DONE").status, 0);
      } else if (act === "self-review") {
        assert.equal(rec(root, "SELF_REVIEW", "PASS").status, 0);
      } else {
        const draft = join(root, "draft.md");
        writeFileSync(draft, THREE_SURFACES);
        assert.equal(runGate(["--brief-check", draft], root).status, 2);
        // Until the user decides, the run stays certified on paper but the open ESCALATION.json holds it:
        // the next step is refused (the status is not what blocks, the file is).
        assert.equal(t22State(root).pipeline_status, "completed", `${act}: status kept while open`);
        const held = t22Bytes(root);
        assert.equal(runGate(["--record", "DEVELOP", "--task", "t24"], root).status, 2, `${act}: open escalation refuses the next step (T22 C3)`);
        assert.equal(t22Bytes(root), held, `${act}: the refused step wrote nothing`);
        assert.equal(userResolves(root, act).status, 0);
      }
      const s = t22State(root);
      assert.deepEqual([s.pipeline_status, s.completed_by], ["completed", "gate.mjs"], act);
      assert.deepEqual([s.current_step, s.completed_at], [was.current_step, was.completed_at], `${act}: the run did not move`);
      const want = act === "design-review" ? "DESIGN_REVIEW" : act === "self-review" ? "SELF_REVIEW" : "BRIEF_SCOPE";
      // A brief escalation writes two rows (the --brief-check ESCALATE row, then the --resolve decision row);
      // a DESIGN_REVIEW or SELF_REVIEW writes one. Every new row is the out-of-chain step, none a chain step.
      const added = want === "BRIEF_SCOPE" ? 2 : 1;
      assert.equal(s.step_history.length, was.step_history.length + added, `${act}: exactly ${added} row(s) recorded`);
      assert.deepEqual(s.step_history.slice(-added).map((h) => h.step), Array(added).fill(want), act);
    });
  }
  // An escalated (not completed) run still moves on an out-of-chain row: the status arm of the predicate. This is the
  // unchanged pre-3.1.3 behaviour, not a new rule; the test only guards that narrowing the predicate kept it.
  withRoot("gate-313-u2-escalated-", {}, (root) => {
    chainUpTo(root, "AR_DESIGN");
    const s = t22State(root); s.pipeline_status = "escalated"; writeFileSync(t22StatePath(root), JSON.stringify(s));
    assert.equal(rec(root, "DESIGN_REVIEW", "DONE").status, 0);
    const after = t22State(root);
    assert.deepEqual([after.pipeline_status, after.current_step], ["running", s.current_step], "the row un-sticks the escalated run and keeps its next step");
  });
  withRoot("gate-313-u2-mid-", {}, (root) => {
    withSurfaceCap(root);
    chainUpTo(root, "AR_DESIGN");
    const draft = join(root, "draft.md");
    writeFileSync(draft, THREE_SURFACES);
    assert.equal(runGate(["--brief-check", draft], root).status, 2);
    assert.equal(userResolves(root, "abort: split it").status, 0);
    assert.equal(t22State(root).pipeline_status, "aborted");
    assert.equal(rec(root, "AR_DESIGN", "DONE").status, 3, "the aborted run takes no more steps");
  });
});

test("3.1.3 U4: a dual review passes only when both reviewers pass; legacy merges as before T22", async (t) => {
  // WHY: the merged verdict was `a.verdict ?? b.verdict`, so one reviewer's PASS passed a dual PHASE_GATE
  // the other reviewer gave no verdict for; and the carried verdict changed legacy PHASE_GATE decisions.
  // One subtest per table, so a regression reports every table it breaks, not only the first.
  const dual = (root, a, b) => runGate(["--step", "PHASE_GATE", "--scores", JSON.stringify(a), "--scores-b", JSON.stringify(b)], root);
  await t.test("enforced dual PHASE_GATE table", () => {
    const enforced = [
      [{ overall: 9, verdict: "PASS" }, { overall: 9, verdict: "PASS" }, 0],
      [{ overall: 9, verdict: "PASS" }, { overall: 9 }, 1],
      [{ overall: 9.8, verdict: "PASS" }, { verdict: "FAIL" }, 1],
      [{ verdict: "FAIL" }, { overall: 9.8, verdict: "PASS" }, 1],
      // A dead second reviewer ({}) is absent = same as omitting --scores-b (mergeReviews VERDICT note);
      // dual-required enforcement is 3.1.4 D1.
      [{ overall: 9, verdict: "PASS" }, {}, 0],
      // "No" and "yes" in every spelling decide() reads as a pass/fail (passed, can_proceed), not only verdict.
      [{ overall: 9.8, verdict: "PASS" }, { can_proceed: false }, 1],
      [{ overall: 9.8, verdict: "PASS" }, { passed: false }, 1],
      [{ overall: 9, verdict: "PASS" }, { overall: 9, can_proceed: true }, 0],
      // Mirror: the veto must win over every PASS spelling on the scored side too.
      [{ overall: 9.8, can_proceed: true }, { verdict: "FAIL" }, 1],
      [{ overall: 9.8, passed: true }, { passed: false }, 1],
      [{ overall: 9.8, can_proceed: true }, { overall: 9.8, passed: false }, 1],
      // PHASE_GATE needs no number: verdict-only reviews merge by the same rule, or a dual gate could never pass.
      [{ verdict: "PASS" }, { verdict: "PASS" }, 0],
      [{ verdict: "PASS" }, { can_proceed: true }, 0],
      [{ verdict: "PASS" }, { verdict: "FAIL" }, 1],
      [{ can_proceed: true }, { passed: false }, 1],
      [{ verdict: "PASS" }, {}, 0],
      // A reviewer that gave a number is present and must say PASS itself, whichever side carries the verdict:
      // the same rule as [{overall:9, verdict:PASS}, {overall:9}] above. Only a reviewer with neither is absent.
      [{ overall: 9 }, { verdict: "PASS" }, 1],
      // A malformed number is still an answer: that reviewer is present and silent, never absent.
      [{ verdict: "PASS" }, { overall: "9" }, 1],
      [{ overall: 9, verdict: "PASS" }, { overall: null }, 1],
      [{ overall: 9, verdict: "PASS" }, { overall: "9", verdict: "FAIL" }, 1],
      // WHY: an unreadable number beside an explicit PASS is an answer, not silence;
      // both reviewers said PASS, so the dual gate passes (DESIGN.md U4 amendments). Both orderings, and the verdict-only path.
      [{ overall: 9, verdict: "PASS" }, { overall: "9", verdict: "PASS" }, 0],
      [{ overall: "9", verdict: "PASS" }, { overall: 9, verdict: "PASS" }, 0],
      [{ verdict: "PASS" }, { overall: "9", verdict: "PASS" }, 0],
      // The silent reviewer removes the survivor's PASS in every spelling decide() reads, not only `verdict`.
      [{ overall: 9, can_proceed: true }, { overall: null }, 1],
      [{ overall: 9, passed: true }, { overall: "9" }, 1],
      // Both sides of the dual rule: the FIRST reviewer must say PASS too, not only the second.
      [{ overall: 9 }, { overall: 9, verdict: "PASS" }, 1],
      // Two reviewers that said nothing carry nothing: no PASS out of zero answers.
      [{}, {}, 1],
      // A JSON null second review is absent (solo merge), not a crash.
      [{ overall: 9.6, verdict: "PASS" }, null, 0],
    ];
    for (const [a, b, want] of enforced) {
      withRoot("gate-313-u4-", {}, (root) => {
        chainUpTo(root, "PHASE_GATE");
        assert.equal(dual(root, a, b).status, want, `enforced ${JSON.stringify([a, b])}`);
      });
    }
  });
  await t.test("dual VISUAL_QA: either reviewer's no vetoes", () => {
    // VISUAL_QA is the step whose veto reads the merged verdict, so it is where a dual "no" in any spelling
    // must show as FIX (on PHASE_GATE a merged FAIL and a missing verdict both exit 1 and cannot tell).
    for (const no of [{ passed: false }, { can_proceed: false }, { verdict: "FAIL" }]) {
      // Either side's "no" vetoes: the first reviewer's as well as the second's.
      for (const noFirst of [false, true]) {
        withRoot("gate-313-u4-vqa-", {}, (root) => {
          chainUpTo(root, "VISUAL_QA");
          const [a, b] = [{ overall: 9.9, verdict: "PASS" }, { overall: 9.9, ...no }];
          const r = runGate(["--step", "VISUAL_QA", "--scores", JSON.stringify(noFirst ? b : a),
            "--scores-b", JSON.stringify(noFirst ? a : b)], root);
          assert.equal(r.status, 1, `dual VISUAL_QA ${JSON.stringify(no)} first=${noFirst}: ${r.out}`);
        });
      }
    }
  });
  await t.test("mergeReviews and decide units", () => {
    // Solo merge with a number-less FAIL: the returned scores must not say yes and no at once. mergeReviews
    // is exported and its object reaches step_history, so every pass spelling is cleared, not just verdict.
    const soloVeto = mergeReviews([{ overall: 9.8, can_proceed: true, passed: true }, { verdict: "FAIL" }], { carryVerdict: true });
    assert.deepEqual([soloVeto.verdict, soloVeto.passed, soloVeto.can_proceed], ["FAIL", false, false]);
    // Two verdict-only reviews decided the merge, so the record says two reviewers, not 0 (step_history and the log line).
    const verdictOnly = mergeReviews([{ verdict: "PASS" }, { verdict: "PASS" }], { carryVerdict: true });
    assert.deepEqual([verdictOnly.verdict, verdictOnly.reviewers_used], ["PASS", 2]);
    assert.equal(mergeReviews([{ verdict: "PASS" }, {}], { carryVerdict: true }).reviewers_used, 1, "a silent reviewer is not counted");
    // WHY: an unreadable second number removes the survivor's pass spellings as keys,
    // not as undefined values; an in-process reader that checks `"verdict" in merged` must not see a cleared key.
    const silentSolo = mergeReviews([{ overall: 9, verdict: "PASS", passed: true, can_proceed: true }, { overall: "9" }], { carryVerdict: true });
    assert.deepEqual(["verdict", "passed", "can_proceed"].filter((k) => k in silentSolo), [], "no pass key left behind");
    // Legacy merge carries no verdict, solo or dual (pre-T22).
    assert.equal(mergeReviews([{ overall: 9, verdict: "PASS" }, { overall: 9, verdict: "FAIL" }], { carryVerdict: false }).verdict, undefined);
    assert.equal(mergeReviews([{ overall: 9, verdict: "PASS" }, { verdict: "FAIL" }], { carryVerdict: false }).verdict, "PASS", "solo keeps the survivor's own verdict");
    // An importer that omits the option gets the legacy merge, not the enforce_order one.
    assert.equal(mergeReviews([{ overall: 9, verdict: "PASS" }, { verdict: "FAIL" }]).verdict, "PASS", "default is the legacy merge");
    // What the merge writes to step_history must say what decided: a verdict-only FAIL is a FAIL
    // in every spelling; legacy counts no reviewers when it carries nothing; each note names its own rule.
    const vFail = mergeReviews([{ verdict: "FAIL" }, { verdict: "PASS" }], { carryVerdict: true });
    assert.deepEqual([vFail.verdict, vFail.passed, vFail.can_proceed], ["FAIL", false, false]);
    assert.equal(mergeReviews([{ verdict: "PASS" }, { verdict: "PASS" }]).reviewers_used, 0, "legacy carries nothing, so no reviewer decided");
    assert.match(verdictOnly.merge_note, /merged by verdict only: PASS/);
    assert.match(mergeReviews([{ overall: "9" }, {}], { carryVerdict: true }).merge_note, /ERROR/, "no reviewer answered PASS or FAIL: an error, not a silent number");
    // The decision fields first (they cannot pass vacuously on a reworded note), then the note's wording.
    const pinned = (m) => [m.verdict, m.passed, m.can_proceed, m.reviewers_used];
    const vetoBadNum = mergeReviews([{ overall: 9, verdict: "PASS" }, { overall: "9", verdict: "FAIL" }], { carryVerdict: true });
    assert.deepEqual(pinned(vetoBadNum), ["FAIL", false, false, 1], "the unreadable-number reviewer's FAIL vetoes");
    assert.doesNotMatch(vetoBadNum.merge_note, /cannot read/, "a FAIL veto is not blamed on the unreadable number");
    // The case above has no silent reviewer (its unreadable-number reviewer said FAIL); keep the rule pinned
    // where it applies: the scored reviewer vetoes and the other is silent, and the note names the veto, not the number.
    const vetoSilent = mergeReviews([{ overall: 9, verdict: "FAIL" }, { overall: "9" }], { carryVerdict: true });
    assert.deepEqual(pinned(vetoSilent), ["FAIL", false, false, 1], "the scored reviewer's FAIL vetoes beside a silent number");
    assert.doesNotMatch(vetoSilent.merge_note, /cannot read/, "a veto beside a silent number is not blamed on the number");
    const plainSolo = mergeReviews([{ overall: 9 }, null], { carryVerdict: true });
    assert.deepEqual(pinned(plainSolo), [undefined, undefined, undefined, 1], "a plain solo merge carries no verdict it was not given");
    assert.doesNotMatch(plainSolo.merge_note, /cannot read/, "a plain solo merge has no unreadable number");
    // The verdict veto is VISUAL_QA's only: a CODE_REVIEW reviewer's `verdict` means something else (T22 C5).
    assert.equal(decide({ step: "CODE_REVIEW", scores: { overall: 9.8, verdict: "FAIL" }, config: { ...CONFIG, enforce_order: true }, iterationsUsed: 0 }).result, "PASS");
  });
  await t.test("solo VISUAL_QA", () => {
    // Solo VISUAL_QA reads the same one yes/no reader: the decision must not depend on whether a
    // second reviewer ran. Legacy keeps T22 C5's "enforce_order only".
    const solo = [
      [{ overall: 9.9, passed: false }, true, 1],
      [{ overall: 9.9, can_proceed: false }, true, 1],
      [{ overall: 9.9, verdict: "PASS" }, true, 0],
      [{ overall: 9.9, passed: false }, false, 0],
    ];
    for (const [s, enforce, want] of solo) {
      withRoot("gate-313-u4-vqa-solo-", { enforce }, (root) => {
        if (enforce) chainUpTo(root, "VISUAL_QA");
        const r = runGate(["--step", "VISUAL_QA", "--scores", JSON.stringify(s)], root);
        assert.equal(r.status, want, `solo VISUAL_QA enforce=${enforce} ${JSON.stringify(s)}: ${r.out}`);
      });
    }
  });
  await t.test("legacy dual table", () => {
    // Legacy: the decisions pre-T22 gave (no verdict is carried through the merge).
    const legacy = [
      [{ overall: 9, verdict: "PASS" }, { overall: 9 }, 1],
      [{ overall: 9.8, verdict: "PASS" }, { verdict: "FAIL" }, 0],
      [{ verdict: "FAIL" }, { overall: 9.8, verdict: "PASS" }, 0], // the same pair reversed: order does not matter
      [{ overall: 9.8, verdict: "PASS" }, { overall: 9.8, verdict: "FAIL" }, 1], // both numbered: a dual merge, no verdict carried
      // Pre-T22 quirk kept on purpose (owner-acknowledged): legacy carries no verdict, so PASS+PASS is FIX.
      [{ overall: 9, verdict: "PASS" }, { overall: 9, verdict: "PASS" }, 1],
      [{ verdict: "PASS" }, { verdict: "PASS" }, 1],
      // "Present and silent" is the enforce_order rule only: legacy keeps the survivor's own PASS, as pre-3.1.3.
      [{ verdict: "PASS", overall: 9 }, { overall: "9" }, 0],
    ];
    for (const [a, b, want] of legacy) {
      withRoot("gate-313-u4-legacy-", { enforce: false }, (root) => {
        assert.equal(dual(root, a, b).status, want, `legacy ${JSON.stringify([a, b])}`);
      });
    }
  });
  await t.test("notices and merge lines", () => {
    // The legacy dual PHASE_GATE that can never pass says why (an agent would otherwise loop on a bare exit 1);
    // enforced dual PHASE_GATE, which can pass, prints no such notice.
    withRoot("gate-313-u4-legacy-notice-", { enforce: false }, (root) => {
      const r = runGateBoth(["--step", "PHASE_GATE", "--scores", JSON.stringify({ verdict: "PASS" }), "--scores-b", JSON.stringify({ verdict: "PASS" })], root);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /dual PHASE_GATE.*one reviewer/, r.out);
    });
    // Not on a passing gate, and not on a failing one either: enforced dual PHASE_GATE can pass, so the notice is false there.
    for (const [b, want] of [[{ verdict: "PASS" }, "PASS"], [{ verdict: "FAIL" }, "FIX"]]) {
      withRoot("gate-313-u4-enforced-notice-", {}, (root) => {
        chainUpTo(root, "PHASE_GATE");
        const r = runGateBoth(["--step", "PHASE_GATE", "--scores", JSON.stringify({ verdict: "PASS" }), "--scores-b", JSON.stringify(b)], root);
        assert.equal(r.status, want === "PASS" ? 0 : 1, r.out);
        assert.match(r.out, new RegExp(`PHASE_GATE → ${want}`), r.out); // positive marker: the run printed its decision, so the next check is not vacuous
        assert.doesNotMatch(r.out, /one reviewer/, r.out);
      });
    }
    // A legacy dual scored step is not a PHASE_GATE: no PHASE_GATE notice, and the merge line shows the spread.
    withRoot("gate-313-u4-legacy-cr-", { enforce: false }, (root) => {
      const r = runGateBoth(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall: 9.6 }), "--scores-b", JSON.stringify({ overall: 9.4 })], root);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /merged 2 reviewer\(s\), spread 0\.2/, r.out);
      assert.doesNotMatch(r.out, /dual PHASE_GATE/, r.out);
    });
    // The merge line must name the rule that decided, never contradict the decision: an unreadable second number is
    // what removed the PASS (not "used as-is", not "ERROR" on a FIX), and a legacy lone PASS is not told it cannot pass.
    const notes = [
      [{}, { overall: 9, verdict: "PASS" }, { overall: null }, 1, /cannot read/, /used as-is/],
      [{}, { verdict: "PASS" }, { overall: "9" }, 1, /cannot read/, /ERROR/],
      [{ enforce: false }, { overall: 9, verdict: "PASS" }, {}, 0, /PHASE_GATE → PASS/, /cannot pass/],
    ];
    for (const [opts, a, b, want, says, never] of notes) {
      withRoot("gate-313-u4-note-", opts, (root) => {
        if (opts.enforce !== false) chainUpTo(root, "PHASE_GATE");
        const r = runGateBoth(["--step", "PHASE_GATE", "--scores", JSON.stringify(a), "--scores-b", JSON.stringify(b)], root);
        assert.equal(r.status, want, r.out);
        assert.match(r.out, says, r.out);
        assert.doesNotMatch(r.out, never, r.out);
      });
    }
    // A scored step still needs a number: verdict-only dual reviews there are ERROR, whatever the verdicts say.
    withRoot("gate-313-u4-scored-", {}, (root) => {
      chainUpTo(root, "CODE_REVIEW");
      const r = runGate(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ verdict: "PASS" }), "--scores-b", JSON.stringify({ verdict: "PASS" })], root);
      assert.equal(r.status, 3, r.out);
    });
  });
});

test("3.1.3 R12: a single PHASE_GATE review that says both yes and no fails under enforce_order, as a dual one does", () => {
  // WHY: the solo branch read only the "yes" spellings, so {can_proceed:true, verdict:"FAIL"} passed PHASE_GATE
  // while the same review beside a dead second reviewer was FIX: the gate failed open on a contradiction.
  const mixed = { can_proceed: true, verdict: "FAIL" };
  withRoot("gate-313-r12-", {}, (root) => {
    chainUpTo(root, "PHASE_GATE");
    const r = runGate(["--step", "PHASE_GATE", "--scores", JSON.stringify(mixed)], root);
    assert.equal(r.status, 1, `enforced solo: ${r.out}`);
  });
  withRoot("gate-313-r12-dual-", {}, (root) => {
    chainUpTo(root, "PHASE_GATE");
    const r = runGate(["--step", "PHASE_GATE", "--scores", JSON.stringify(mixed), "--scores-b", "{}"], root);
    assert.equal(r.status, 1, `enforced with a dead second reviewer decides as solo: ${r.out}`);
  });
  const enforcedConfig = { ...CONFIG, enforce_order: true };
  const cap = enforcedConfig.max_iterations.phase_gate_reexamine;
  assert.equal(decide({ step: "PHASE_GATE", scores: mixed, config: enforcedConfig, iterationsUsed: cap }).result, "ESCALATE",
    "at the re-examine cap the contradiction escalates instead of passing");
  // Legacy (no enforce_order) keeps the pass-only reading it had before 3.1.3.
  withRoot("gate-313-r12-legacy-", { enforce: false }, (root) => {
    const r = runGate(["--step", "PHASE_GATE", "--scores", JSON.stringify(mixed)], root);
    assert.equal(r.status, 0, `legacy solo: ${r.out}`);
  });
});

test("3.1.3 U1: a resumed task gets its own round counters back; a new task starts at 0", () => {
  // WHY: counters were one slot per project, so starting task B and returning to task A reset A's
  // outer caps (phase_gate_reexamine, ar_acceptance_rounds, visual_qa) and A could loop past them.
  for (const enforce of [true, false]) {
    withRoot("gate-313-u1-", { enforce }, (root) => {
      assert.equal(rec(root, "DEVELOP").status, 0);
      setIterations(root, { phase_gate_reexamine: 2 });
      assert.equal(runGate(["--record", "DEVELOP", "--task", "t23"], root).status, 0);
      assert.equal(t22State(root).iterations.phase_gate_reexamine ?? 0, 0, "the new task starts at 0");
      assert.equal(runGate(["--record", "DEVELOP", "--task", "t22"], root).status, 0);
      if (enforce) for (const [name, run] of CHAIN.slice(1, 7)) assert.equal(run(root).status, 0, name);
      const r = scored(root, "PHASE_GATE", { verdict: "FAIL" });
      assert.equal(r.status, 1, r.out);
      assert.equal(t22State(root).iterations.phase_gate_reexamine, 3, `enforce=${enforce}: 2 restored + this FAIL`);
    });
  }
});

test("3.1.3 U1: a task named only as task_id keeps its counters when started by the same id", () => {
  // WHY: identity is taskOf (current_task_id, else task_id); restarting the SAME task must not reset its caps.
  withRoot("gate-313-u1-taskid-keep-", { state: { task_id: "t22", pipeline_status: "running", iterations: { phase_gate_reexamine: 2 } } }, (root) => {
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t22"], root).status, 0);
    assert.equal(t22State(root).iterations.phase_gate_reexamine, 2);
  });
});

test("3.1.3 U1: a stamped state that names no task still counts rounds, so the review cap fires", () => {
  // WHY: a guard that left a task-less state's counters with their old owner made
  // iterationsFor read 0 rounds used forever, so the cap never escalated (legacy fail-open). Pre-T22 and
  // 3.1.2 escalate at round cap+1; this pins that.
  withRoot("gate-313-u1-nocap-", { enforce: false, state: { pipeline_status: "running", iterations_task_id: "t22", iterations: { phase_gate_reexamine: 2 } } }, (root) => {
    const codes = Array.from({ length: T22_CONFIG.max_iterations.code_review + 1 }, () => scored(root, "CODE_REVIEW", { overall: 7 }).status);
    assert.deepEqual(codes, [...Array(T22_CONFIG.max_iterations.code_review).fill(1), 2]);
  });
});

test("3.1.3 U1: legacy hand switch through --step only (no --record): each task keeps its own counters", () => {
  // WHY: most legacy projects never call --record; they edit current_task_id by hand and run --step. That
  // path parks and restores through recordDecision's switchCounters, not startTask (DESIGN.md U1 case E).
  const handSet = (root, task) => { const s = t22State(root); s.current_task_id = task; writeFileSync(t22StatePath(root), JSON.stringify(s)); };
  const state = { current_task_id: "t22", pipeline_status: "running", iterations_task_id: "t22", iterations: { phase_gate_reexamine: 2 } };
  withRoot("gate-313-u1-case-e-", { enforce: false, state }, (root) => {
    handSet(root, "t23");
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.8 }).status, 0);
    assert.equal(t22State(root).iterations.phase_gate_reexamine ?? 0, 0, "t23 does not inherit t22's rounds");
    handSet(root, "t22");
    const r = scored(root, "PHASE_GATE", { verdict: "FAIL" });
    assert.equal(r.status, 1, r.out);
    assert.equal(t22State(root).iterations.phase_gate_reexamine, 3, "2 restored + this FAIL");
  });
  // WHY: SKILL.md (3.1.3 Round counters) promises the opposite for a state with no iterations_task_id stamp:
  // one shared counter set, as before 3.1.2. A --step that stamped or parked would split it silently.
  const unstamped = { current_task_id: "t22", pipeline_status: "running", iterations: { phase_gate_reexamine: 2 } };
  withRoot("gate-313-u1-case-e-unstamped-", { enforce: false, state: unstamped }, (root) => {
    handSet(root, "t23");
    assert.equal(scored(root, "CODE_REVIEW", { overall: 9.8 }).status, 0);
    const s = t22State(root);
    assert.equal(s.iterations.phase_gate_reexamine, 2, "t23 shares the one counter set");
    assert.equal("iterations_by_task" in s || "iterations_task_id" in s, false, "--step neither parks nor stamps");
  });
});

test("3.1.3 U1: a task id like __proto__ is a plain key: its counters park and restore, nothing is polluted", () => {
  // WHY: PLAIN_NAME accepts "__proto__"; on a plain object its parked counters would vanish into the prototype.
  withRoot("gate-313-u1-proto-", {}, (root) => {
    assert.equal(rec(root, "DEVELOP").status, 0);
    setIterations(root, { phase_gate_reexamine: 2 });
    assert.equal(runGate(["--record", "DEVELOP", "--task", "__proto__"], root).status, 0);
    setIterations(root, { visual_qa: 1 });
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t22"], root).status, 0);
    const s = t22State(root);
    assert.equal(s.iterations.phase_gate_reexamine, 2);
    assert.deepEqual(Object.keys(s.iterations_by_task), ["__proto__"], "parked as an own key, not lost to the prototype");
    assert.equal(runGate(["--record", "DEVELOP", "--task", "__proto__"], root).status, 0);
    assert.equal(t22State(root).iterations.visual_qa, 1);
  });
});

test("3.1.3 U1: a corrupt parked set is reported once per gate run, and a corrupt iterations is not parked as is", () => {
  // WHY: one --step reads the parked set twice (iterationsFor, then switchCounters), so the warning printed
  // twice; and a hand-corrupted `iterations` was parked unchecked, to resurface later against its owner.
  withRoot("gate-313-u1-once-", { enforce: false, state: { current_task_id: "t22", pipeline_status: "running", iterations_task_id: "t23", iterations: {}, iterations_by_task: 5 } }, (root) => {
    const r = runGateBoth(["--step", "CODE_REVIEW", "--scores", JSON.stringify({ overall: 9.8 })], root);
    assert.equal(r.status, 0, r.out);
    assert.equal((r.out.match(/iterations_by_task\b(?!\[).*\bnumber\b/g) ?? []).length, 1, r.out);
  });
  withRoot("gate-313-u1-park-", { enforce: false, state: { current_task_id: "t22", pipeline_status: "running", iterations_task_id: "t23", iterations: [1] } }, (root) => {
    const r = runGateBoth(["--record", "DEVELOP"], root);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(t22State(root).iterations_by_task.t23, {}, "a non-object iterations parks as no counters");
    // The loss is reported, as the corrupt parked-set paths report theirs; a silent reset hid lost outer caps.
    assert.match(r.out, /iterations\b(?!_by_task).*\barray\b.*"t23"/, r.out);
  });
});

test("3.1.3 U1: a task started from a task-less state takes back its own parked counters", () => {
  // WHY: the task-less branch of startTask cleared the counters, so a task whose set was parked (after a
  // hand edit dropped the task id) restarted at 0 and its outer caps no longer held (T22 C4 fail-open).
  for (const enforce of [true, false]) {
    const state = { pipeline_status: "running", iterations: { code_review: 1 }, iterations_by_task: { t22: { phase_gate_reexamine: 2 }, t9: { visual_qa: 1 } } };
    withRoot("gate-313-u1-taskless-", { enforce, state }, (root) => {
      assert.equal(runGate(["--record", "DEVELOP", "--task", "t22"], root).status, 0);
      const s = t22State(root);
      assert.equal(s.iterations.phase_gate_reexamine, 2, "t22's outer bound is back");
      assert.deepEqual(Object.keys(s.iterations_by_task), ["t9"], "restored, not copied; other tasks stay parked");
    });
  }
});

test("3.1.3 U1: a task-less state never takes or drops the parked set of a task named \"null\"", () => {
  // WHY: a null task id indexed the parked map as the key "null", so a task-less --step was judged on task
  // "null"'s counters and then deleted them; that task restarted with fresh outer caps (T22 C4 fail-open).
  const cap = T22_CONFIG.max_iterations.code_review;
  const state = { pipeline_status: "running", iterations_task_id: "t23", iterations: {}, iterations_by_task: { null: { code_review: cap } } };
  withRoot("gate-313-u1-nullkey-", { enforce: false, state }, (root) => {
    const r = scored(root, "CODE_REVIEW", { overall: 7 });
    assert.equal(r.status, 1, r.out); // judged on its own (no) counters, not task "null"'s cap
    assert.deepEqual(t22State(root).iterations_by_task.null, { code_review: cap }, "task \"null\" keeps its parked set");
  });
});

test("3.1.3 U1: unstamped (pre-3.1.2) counters belong to the task the state names, or to nobody", () => {
  // WHY: a state written before 3.1.2 has counters but no iterations_task_id. Pre-T22 a new task started
  // at 0; that must hold, and counters of a named task must come back when it is resumed.
  for (const enforce of [true, false]) {
    withRoot("gate-313-u1-unstamped-none-", { enforce, state: { pipeline_status: "running", iterations: { phase_gate_reexamine: 2 } } }, (root) => {
      assert.equal(runGate(["--record", "DEVELOP", "--task", "t23"], root).status, 0);
      assert.equal(t22State(root).iterations.phase_gate_reexamine ?? 0, 0, `enforce=${enforce}: nobody's counters are not inherited`);
    });
    withRoot("gate-313-u1-unstamped-named-", { enforce, state: { current_task_id: "t22", pipeline_status: "running", iterations: { phase_gate_reexamine: 2 } } }, (root) => {
      assert.equal(runGate(["--record", "DEVELOP", "--task", "t23"], root).status, 0);
      assert.equal(t22State(root).iterations.phase_gate_reexamine ?? 0, 0, `enforce=${enforce}: t23 starts at 0`);
      assert.equal(runGate(["--record", "DEVELOP", "--task", "t22"], root).status, 0);
      assert.equal(t22State(root).iterations.phase_gate_reexamine, 2, `enforce=${enforce}: t22 gets its counters back`);
    });
  }
});

test("3.1.3 U1: a hand-corrupted parked set is reported, then read as no counters (never used as the counter object)", () => {
  // WHY: a non-object iterations_by_task or entry fell back to {} silently, or (an array entry) became
  // state.iterations itself. The task's outer bounds are lost either way; the gate must say so.
  const cases = [
    // The stable parts only: which key is corrupt and what type it held.
    [5, /iterations_by_task\b(?!\[).*\bnumber\b/],
    [[{ visual_qa: 2 }], /iterations_by_task\b(?!\[).*\barray\b/], // an array set is corrupt too, not read as task "0"
    [{ t22: 3 }, /iterations_by_task\["t22"\].*\bnumber\b/],
    [{ t22: [1] }, /iterations_by_task\["t22"\].*\barray\b/],
    ["abc", /iterations_by_task\b(?!\[).*\bstring\b/], // a string set would copy as {0:"a",1:"b",2:"c"}
  ];
  for (const [parked, warning] of cases) {
    const state = { current_task_id: "t22", pipeline_status: "running", iterations_task_id: "t23", iterations: { visual_qa: 1 }, iterations_by_task: parked };
    withRoot("gate-313-u1-corrupt-", { enforce: false, state }, (root) => {
      const r = runGateBoth(["--record", "DEVELOP"], root);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, warning, JSON.stringify(parked));
      const s = t22State(root);
      assert.equal(Object.getPrototypeOf(s.iterations), Object.prototype, "an array entry is never the counter object");
      assert.deepEqual(Object.entries(s.iterations).filter(([, n]) => n !== 0), [], "the current task starts with every counter at 0");
      assert.deepEqual(s.iterations_by_task.t23, { visual_qa: 1 }, "the previous owner's set is still parked");
      // Nothing from the corrupt set is written back: an array's or string's indexes would become task ids "0", "1".
      assert.deepEqual(Object.keys(s.iterations_by_task), ["t23"], `${JSON.stringify(parked)}: no junk keys written`);
    });
  }
});

test("3.1.3 U4: a refused dual round prints no merge line (the merge runs only for a round that is recorded)", () => {
  // WHY: the --scores-b merge moved after the config, state and order refusals; before, a refused round first
  // printed "merged N reviewer(s)" for a review that was never recorded.
  withRoot("gate-313-u4-refused-merge-", {}, (root) => {
    assert.equal(rec(root, "DEVELOP").status, 0);
    const before = t22Bytes(root);
    const r = runGateBoth(["--step", "PHASE_GATE", "--scores", JSON.stringify({ verdict: "PASS" }), "--scores-b", JSON.stringify({ verdict: "PASS" })], root);
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /out of order: .*Nothing was recorded/, r.out); // positive marker: it was the order refusal
    assert.doesNotMatch(r.out, /merged \d+ reviewer/, r.out);
    assert.equal(t22Bytes(root), before, "the refused round wrote nothing");
  });
});

test("3.1.3 U1: a task whose counters are parked is judged on them before any switch is written", () => {
  // WHY: iterationsFor reads the parked set when iterations belong to another task; reading 0 there let a
  // task at its review cap get fresh rounds (T22 C4 fail-open).
  const cap = T22_CONFIG.max_iterations.code_review;
  const state = { current_task_id: "t22", pipeline_status: "running", iterations_task_id: "t23", iterations: {}, iterations_by_task: { t22: { code_review: cap } } };
  withRoot("gate-313-u1-parked-read-", { enforce: false, state }, (root) => {
    const r = scored(root, "CODE_REVIEW", { overall: 7 });
    assert.equal(r.status, 2, r.out);
  });
});

test("3.1.3 U1: the task-switch warning prints only once the switch is written",
  ROOT_SKIP, () => {
  // WHY: the "starting <task>" warning printed before the refusals and the write, so a refused or
  // dry-run switch announced a task start that never happened.
  withRoot("gate-313-u1-warn-", {}, (root) => {
    assert.equal(rec(root, "DEVELOP").status, 0);
    const SWITCH_WARNING = /left unfinished .*starting t23/; // one regex for the positive and every negative check
    const dry = runGate(["--record", "DEVELOP", "--task", "t23", "--dry-run"], root);
    assert.equal(dry.status, 0, dry.out);
    assert.doesNotMatch(dry.out, SWITCH_WARNING);
    chmodSync(t22StatePath(root), 0o444);
    const ro = runGate(["--record", "DEVELOP", "--task", "t23"], root);
    assert.equal(ro.status, 3, ro.out);
    assert.doesNotMatch(ro.out, SWITCH_WARNING);
    chmodSync(t22StatePath(root), 0o644);
    writeFileSync(join(root, ".aid/pipeline/ESCALATION.json"), "{ corrupt");
    const esc = runGate(["--record", "DEVELOP", "--task", "t23"], root);
    assert.equal(esc.status, 2, esc.out);
    assert.doesNotMatch(esc.out, SWITCH_WARNING);
    rmSync(join(root, ".aid/pipeline/ESCALATION.json"));
    assert.match(runGate(["--record", "DEVELOP", "--task", "t23"], root).out, SWITCH_WARNING);
  });
});

test("3.1.3 U1: a state that names its task only as task_id is a task (DEVELOP needs no --task)", () => {
  // WHY: recordStep read current_task_id while every other reader uses taskOf, so this state was refused.
  withRoot("gate-313-u1-taskid-", { state: { task_id: "t22", pipeline_status: "running" } }, (root) => {
    const r = rec(root, "DEVELOP");
    assert.equal(r.status, 0, r.out);
    assert.equal(t22State(root).step_history.at(-1).task_id, "t22");
    // The same reading holds for the switch warning: leaving this unfinished task for another one is announced,
    // as it is for a state that names its task as current_task_id.
    const next = runGate(["--record", "DEVELOP", "--task", "t23"], root);
    assert.equal(next.status, 0, next.out);
    assert.match(next.out, /task t22 is left unfinished .*starting t23/, next.out);
  });
});

test("3.1.3 U4: a malformed --scores-b exits 3 and writes nothing, enforced or legacy", () => {
  // WHY: the --scores-b parse moved after the config, state and order checks (U4 needs `enforced`); its own
  // error path must still refuse the round, not merge a phantom second review.
  for (const enforce of [true, false]) {
    withRoot("gate-313-u4-badb-", { enforce }, (root) => {
      if (enforce) chainUpTo(root, "PHASE_GATE");
      const before = t22Bytes(root);
      const r = runGateBoth(["--step", "PHASE_GATE", "--scores", JSON.stringify({ verdict: "PASS" }), "--scores-b", "not json"], root);
      assert.equal(r.status, 3, `enforce=${enforce}: ${r.out}`);
      assert.match(r.out, /--scores-b is not JSON/, `enforce=${enforce}`);
      assert.equal(t22Bytes(root), before, `enforce=${enforce}: nothing written`);
    });
  }
});

test("3.1.3 U1: an ordinary task switch parks counters with no false corruption warning", () => {
  // WHY: each guard in parkedOf/parkedEntry/switchCounters has a clause that keeps a VALID
  // or absent set from being reported as lost; a false alarm on every switch teaches the agent to ignore the real one.
  const LOST = /must be an object/;
  const base = { current_task_id: "t22", pipeline_status: "running", iterations_task_id: "t23" };
  const cases = [
    [{ iterations: { visual_qa: 1 } }, { visual_qa: 1 }], // no parked set yet (first switch)
    [{ iterations: { visual_qa: 1 }, iterations_by_task: { t9: {} } }, { visual_qa: 1 }], // a valid parked set
    [{ iterations: null }, {}], // nothing to lose: parks no counters, never a null
    [{}, {}], // iterations absent
  ];
  for (const [extra, parkedT23] of cases) {
    withRoot("gate-313-u1-nofalse-", { enforce: false, state: { ...base, ...extra } }, (root) => {
      const r = runGateBoth(["--record", "DEVELOP"], root);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /DEVELOP → DONE/, r.out); // positive marker
      assert.doesNotMatch(r.out, LOST, JSON.stringify(extra));
      assert.deepEqual(t22State(root).iterations_by_task.t23, parkedT23, JSON.stringify(extra));
    });
  }
  // A number is corrupt too (not only an array): reported, and parked as no counters.
  withRoot("gate-313-u1-num-", { enforce: false, state: { ...base, iterations: 5 } }, (root) => {
    const r = runGateBoth(["--record", "DEVELOP"], root);
    assert.match(r.out, /iterations\b(?!_by_task).*\bnumber\b.*"t23"/, r.out);
    assert.deepEqual(t22State(root).iterations_by_task.t23, {});
  });
  // The current task's own counters are not a switch: nothing parked, nothing written to iterations_by_task.
  withRoot("gate-313-u1-same-", { enforce: false, state: { current_task_id: "t22", pipeline_status: "running", iterations_task_id: "t22", iterations: { code_review: 1 } } }, (root) => {
    assert.equal(scored(root, "CODE_REVIEW", { overall: 7 }).status, 1);
    assert.equal("iterations_by_task" in t22State(root), false);
  });
  withRoot("gate-313-u1-fresh-", { enforce: false, state: { pipeline_status: "running", iterations: { code_review: 1 } } }, (root) => {
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t22"], root).status, 0);
    assert.equal("iterations_by_task" in t22State(root), false, "no parked set to take back, so none is written");
  });
});

test("3.1.3 U1: a parked task's fail counter is read from its parked set, and a stamped owner keeps its set", () => {
  // WHY: a parked task with no entry must read 0 fix cycles (not crash or lose the cap), and
  // startTask must not overwrite a stamp it did not write: t23's re-examine rounds come back when t23 resumes.
  withRoot("gate-313-u1-failcap-", { enforce: false, state: { current_task_id: "t22", pipeline_status: "running", iterations_task_id: "t23", iterations: { test_fix: 2 } } }, (root) => {
    const r = rec(root, "TDD", "FAIL");
    assert.equal(r.status, 1, r.out);
    assert.equal(t22State(root).iterations.test_fix, 1, "t22's own first fix cycle, not t23's 2");
  });
  withRoot("gate-313-u1-stamped-", { enforce: false, state: { pipeline_status: "running", iterations_task_id: "t23", iterations: { phase_gate_reexamine: 2 } } }, (root) => {
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t22"], root).status, 0);
    assert.equal(runGate(["--record", "DEVELOP", "--task", "t23"], root).status, 0);
    assert.equal(t22State(root).iterations.phase_gate_reexamine, 2);
  });
});

test("3.1.3 U1: the task-switch warning is enforce_order only, needs a running task, and nothing prints without one", () => {
  // WHY: each clause of the warning's guard keeps it off a case where it would be false.
  const SWITCH = /left unfinished/;
  const cases = [
    ["legacy", { enforce: false }],
    ["paused", { state: { current_task_id: "t22", pipeline_status: "paused" } }],
    ["task-less", { state: { pipeline_status: "running", step_history: [{ recorded_by: "gate.mjs", step: "DEVELOP", result: "PASS" }] } }],
  ];
  for (const [name, opts] of cases) {
    withRoot("gate-313-u1-switch-", opts, (root) => {
      // A recorded row first: with no row in the order window the warning never fires, and the case would be vacuous.
      if (name !== "task-less") assert.equal(rec(root, "DEVELOP").status, 0, name);
      const r = runGateBoth(["--record", "DEVELOP", "--task", "t23"], root);
      assert.equal(r.status, 0, `${name}: ${r.out}`);
      assert.match(r.out, /DEVELOP → DONE/, name);
      assert.doesNotMatch(r.out, SWITCH, name);
    });
  }
  // A record with no switch prints the decision only: no stray line before it.
  withRoot("gate-313-u1-nostray-", {}, (root) => {
    const r = runGateBoth(["--record", "DEVELOP"], root);
    const lines = r.out.split("\n").filter((l) => l.trim());
    assert.equal(lines.length, 1, r.out);
    assert.match(lines[0], /DEVELOP → DONE/, r.out);
    assert.doesNotMatch(r.out, SWITCH, r.out);
  });
  // Only DEVELOP needs a task: a legacy task-less AR_DESIGN row is still recorded, as pre-3.1.3.
  withRoot("gate-313-u1-notask-", { enforce: false, state: { pipeline_status: "running" } }, (root) => {
    const r = rec(root, "AR_DESIGN", "DONE");
    assert.equal(r.status, 0, r.out);
    assert.equal(t22State(root).step_history.length, 1);
  });
});

test("3.1.3 U7: the order check reads the whole chain, not only the step just before", () => {
  // WHY: a re-run CODE_REVIEW after TEST_REVIEW must not let PHASE_GATE through on a stale TEST_REVIEW pass.
  withRoot("gate-313-u7-", {}, (root) => {
    chainUpTo(root, "PHASE_GATE");
    const again = scored(root, "CODE_REVIEW", { overall: 9.6 });
    assert.equal(again.status, 0, again.out);
    const before = t22Bytes(root);
    const r = scored(root, "PHASE_GATE", { verdict: "PASS" });
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /TEST_REVIEW/, "refused by the order check, which names the stale step");
    assert.equal(t22Bytes(root), before, "a refused step writes nothing");
    // Running the later steps again is what clears it: the refusal was about the chain, not PHASE_GATE itself.
    for (const [name, run] of CHAIN.slice(2, 7)) assert.equal(run(root).status, 0, name);
    assert.equal(scored(root, "PHASE_GATE", { verdict: "PASS" }).status, 0);
  });
});

test("3.1.3 U7: --brief-check reads a value that starts with -- as a file name (pre-T22 argument reading)", () => {
  // WHY: --brief-check reads its path with arg(), not argNoFlag(); switching it to argNoFlag would turn a brief named
  // "--draft.md" into a missing argument, a silent regression from pre-T22 argument reading.
  for (const enforce of [true, false]) {
    withRoot("gate-313-u7-arg-", { enforce, state: null }, (root) => {
      withSurfaceCap(root, enforce);
      writeFileSync(join(root, "--draft.md"), brief(["surfaces:", SURFACE("a", "a/")].join("\n")));
      // spawnSync + an exit assertion, not execFileSync: a wrong exit must fail as an assertion that says so,
      // not as a thrown "Command failed" that any other crash would also produce.
      const r = spawnSync(process.execPath, [GATE_MJS, "--brief-check", "--draft.md", "--dry-run", "--root", root],
        { cwd: root, encoding: "utf8", env: gateEnv() });
      assert.equal(r.status, 0, `enforce=${enforce}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /BRIEF_SCOPE -> PASS/);
      assert.equal(existsSync(t22StatePath(root)), false, "a dry run writes nothing");
    });
  }
});
