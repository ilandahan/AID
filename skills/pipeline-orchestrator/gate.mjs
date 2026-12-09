#!/usr/bin/env node
// gate.mjs — the pipeline gate, in CODE: scores the reviewed steps, owns the step ORDER (T22),
// records every step (--step / --record), and is the only writer of a completed run.
//
// @file skills/pipeline-orchestrator/gate.mjs
// @description Decides scored reviews, enforces the step order, records every step, certifies a run.
// @related hooks/dev-pipeline-gate.sh (Stop hook: calls --check-complete, blocks on ESCALATION.json)
// @related hooks/plan-execution-pipeline.sh (tells the agent which gate commands to run)
// @related skills/pipeline-orchestrator/SKILL.md "Known limits (T22)"
//
// WHY THIS EXISTS: the gate used to be prose in SKILL.md ("compare scores.overall against
// config.thresholds.code_review_pass; after N cycles still below threshold → ESCALATE"), executed by
// an agent. It was not followed. Two reviews in this workspace's own history were logged PASS at
// 7.9 and 7.6 against a threshold of 9.5, and nothing escalated — so the quality gate silently
// wasn't one, and the number in config.json was decorative.
//
// Now the decision is a pure function with exit codes, and an ESCALATE writes an escalation file
// that the Stop hook blocks on. An agent can no longer label a sub-threshold score "PASS", and a
// turn cannot end quietly while an escalation is open.
//
// Usage:
//   node gate.mjs --step CODE_REVIEW --scores '{"overall":9.6,...}' [--root <repo>] [--dry-run]
//                 [--usage '{"input_tokens":N,"output_tokens":M}']   # T17-20: recorded in cost
//                 (without --usage the 4000/2000 estimate is recorded, marked estimated)
//   node gate.mjs --check-escalation [--root <repo>]     # exit 2 if one is open
//   node gate.mjs --resolve "<how it was resolved>" [--root <repo>]   # the USER runs this, as a `!`
//                                                                     # line; an agent never does (E4)
//   node gate.mjs --should-spawn-dual --step CODE_REVIEW [--round N] [--prev-score X] [--root <repo>]
//   node gate.mjs --record <STEP> [--result R] [--reason "<why>"] [--root <repo>]   # T22: unscored steps
//   node gate.mjs --record DEVELOP --task <id> [--session <sid>]                     # T22: start a task
//   node gate.mjs --check-complete [--before <STEP>] [--if-enforced] [--root <repo>] # T22: read-only
//
// Exit codes (the contract the orchestrator and the hook rely on):
//   0 = PASS      advance to the next step
//   1 = FIX       below threshold, iterations remain → run the fix step and re-review
//   2 = ESCALATE  below threshold with iterations exhausted → STOP and ask the human
//   3 = usage/data error, or (enforce_order) refused out of order; nothing written, never a pass
//   4 = (--check-complete only) no DEVELOP recorded for this task yet
//
// --should-spawn-dual has its OWN exit contract (0 = spawn two reviewers, 1 = spawn one, 3 = usage
// error) — never conflate with the PASS/FIX/ESCALATE/ERROR contract above.
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, realpathSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

// The command a human is told to run names THIS file (R-03): the copy that ships in the plugin,
// absolute, forward slashes. Never ~/.claude/skills, which the plugin does not install.
export const GATE_PATH = fileURLToPath(import.meta.url).replaceAll("\\", "/");
// T16-21 (E4, I-13): resolving is the user's decision. The text hands the user a `!` line (run at the
// Claude Code prompt) and tells the agent to show it and never run it itself.
const RESOLVE_LINE = `! node "${GATE_PATH}" --resolve "<what was decided>"`;
const RESOLVE_CMD =
  `The user records the decision by running this line at the Claude Code prompt: ${RESOLVE_LINE} ` +
  "Show this line to the user. Never run it yourself and never resolve the escalation on the user's behalf. ";

// T22: how the user's note is read (classifyResolve). Shown in every text the user decides from.
const DECISION_KEYWORDS =
  "Start the note with \"accept\" to continue past this step, or with \"abort\" or \"stop\" to end the run; " +
  "any other note keeps working, with a fresh set of rounds for the step (a cost brake keeps its round count). ";

export const STEP_CONFIG = {
  CODE_REVIEW: { threshold: "code_review_pass", counter: "code_review" },
  TEST_REVIEW: { threshold: "test_review_pass", counter: "test_review" },
  VISUAL_QA: { threshold: "visual_qa_pass", counter: "visual_qa" },
  PHASE_GATE: { threshold: null, counter: "phase_gate_reexamine" },
};

// ── T22: the step ORDER, in code ──
// WHY: the order lived in SKILL.md prose and decide() never read step_history, so PHASE_GATE passed on
// an empty history and a cooperating agent could skip, reorder or finish early with nothing noticing.
// These are state checks for that agent (a C control): hand-forged rows are out of scope (K1-K3).
// Active only when the project config says `enforce_order: true` (config.default.json does). Configs
// and fixtures without the key get no order checks; the few deliberate changes that also reach them
// are listed in SKILL.md, "Also changed for projects WITHOUT enforce_order".
export const ORDER = [
  "DEVELOP", "CODE_REVIEW", "AR_DESIGN", "TDD", "AR_FUNCTION", "VISUAL_QA", "TEST_REVIEW",
  "PHASE_GATE", "AR_ACCEPTANCE", "API_TESTS", "E2E_TESTS", "CERTIFICATION",
];
export const SKIPPABLE = new Set(["VISUAL_QA", "E2E_TESTS"]);
// Results that let the NEXT step run. GAP, FAIL, FIX, ESCALATE and ERROR do not.
const SATISFIES = new Set(["PASS", "DONE", "SKIPPED", "RESOLVED_ACCEPT"]);
// Where a FIX/FAIL sends the work (SKILL.md step table); each fix step returns to its key.
export const FIX_OF = {
  CODE_REVIEW: "FIX_CODE", TDD: "FIX_TESTS", VISUAL_QA: "FIX_VISUAL", TEST_REVIEW: "FIX_TEST_CODE",
  API_TESTS: "FIX_API_TESTS", E2E_TESTS: "FIX_E2E_TESTS",
};
// A re-review of these after a FIX needs its fix row first (review -> fix -> review).
const ALTERNATES = new Set(["CODE_REVIEW", "TEST_REVIEW", "VISUAL_QA"]);
// Results after which a scored review must be fixed (FIX_*) before it is scored again.
const NEEDS_FIX_RESULTS = ["FIX", "RESOLVED_RETRY"];
// Results that mean a step was attempted: after one, the step can no longer be SKIPPED.
const ATTEMPT_RESULTS = ["FAIL", "FIX", "ESCALATE", "RESOLVED_RETRY"];
// --record vocabularies. Scored steps go through --step; VISUAL_QA only records a reasoned skip.
export const RECORD_RESULTS = {
  // AR_* ESCALATE (with --reason): a halted autoresearch run (restore failed, rubric tampered, round cap)
  // opens an escalation for the user instead of being recorded as done.
  DEVELOP: ["DONE"], AR_DESIGN: ["DONE", "ESCALATE"], AR_FUNCTION: ["DONE", "ESCALATE"],
  AR_ACCEPTANCE: ["PASS", "GAP", "ESCALATE"],
  TDD: ["PASS", "FAIL"], API_TESTS: ["PASS", "FAIL"], E2E_TESTS: ["PASS", "FAIL", "SKIPPED"],
  VISUAL_QA: ["SKIPPED"], CERTIFICATION: ["PASS"],
  // No FAIL: both have no fail branch (SKILL.md), so a FAIL would be a failure recorded with exit 0.
  SELF_REVIEW: ["PASS", "DONE"], DESIGN_REVIEW: ["PASS", "DONE"],
  ...Object.fromEntries(Object.values(FIX_OF).map((f) => [f, ["DONE"]])),
};
export const FAIL_COUNTER = { TDD: "test_fix", API_TESTS: "api_fix", E2E_TESTS: "e2e_fix" };
// AR_ACCEPTANCE GAPs count toward max_acceptance_rounds: the outer bound on GAP -> DEVELOP -> ... loops.
// Not an inner counter, so a new DEVELOP keeps it (that is what makes it a bound).
const GAP_COUNTER = { AR_ACCEPTANCE: "ar_acceptance_rounds" };
// Reset by every --record DEVELOP (SKILL.md "Update State on Transitions"); phase_gate_reexamine and visual_qa persist.
const INNER_COUNTERS = ["code_review", "test_fix", "test_review", "ar_design"];

/** A task id or session id that may become a path segment or be compared: a plain name, no "..". */
export const PLAIN_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

/** The task a row belongs to: the same expression recordDecision stamps rows with. */
export const taskOf = (state) => state?.current_task_id ?? state?.task_id ?? null;

const warned = new Set();
/** A corrupt-state warning is read on several paths of one call (iterationsFor, then switchCounters): say it once.
 * The dedupe is process-wide: right for the CLI (one call per process); an in-process importer sees each message once. */
const warnOnce = (msg) => { if (!warned.has(msg)) { warned.add(msg); console.error(msg); } };

/** Parked counters of tasks that are not current, keyed by task id (null prototype: an id like "__proto__" is a plain key). */
// ponytail: never pruned, one small object per task id ever started; drop certified tasks' sets if state.json size ever matters.
function parkedOf(state) {
  const p = state?.iterations_by_task;
  const ok = p != null && typeof p === "object" && !Array.isArray(p);
  if (p != null && !ok) {
    // Not silent: falling back to {} drops every parked task's outer bounds (T22 C4), so say so.
    warnOnce(`gate: iterations_by_task in state.json must be an object, got ${Array.isArray(p) ? "array" : typeof p} - parked task counters are lost`);
  }
  return Object.assign(Object.create(null), ok ? p : {});
}

/** One task's parked set. A non-object entry (a hand edit) is reported, then read as {}: its outer bounds are lost (T22 C4). */
function parkedEntry(parked, task) {
  if (task == null) return {}; // a task-less state owns no parked set; parked[null] would read task "null"
  const e = parked[task];
  if (e != null && (typeof e !== "object" || Array.isArray(e))) {
    warnOnce(`gate: iterations_by_task[${JSON.stringify(task)}] in state.json must be an object, got ${Array.isArray(e) ? "array" : typeof e} - that task's counters are lost`);
    return {};
  }
  return e ?? {};
}

/** Counters of THIS task: `iterations` when stamped with it (a missing stamp is the same task), else its parked set, else 0. */
export function iterationsFor(state) {
  const it = state?.iterations && typeof state.iterations === "object" ? state.iterations : {};
  const stamp = state?.iterations_task_id;
  return stamp != null && stamp !== taskOf(state) ? parkedEntry(parkedOf(state), taskOf(state)) : it;
}

/** Make `iterations` the current task's: park the stamped owner's set, restore this task's (T22 C4: the outer bounds survive a task switch). */
function switchCounters(state) {
  const task = taskOf(state);
  const owner = state.iterations_task_id;
  if (owner == null || owner === task) return;
  const parked = parkedOf(state);
  const it = state.iterations;
  const ok = it && typeof it === "object" && !Array.isArray(it);
  // A hand-corrupted set is not parked as is, and like its siblings in parkedOf/parkedEntry the loss is said out loud.
  if (!ok && it != null) warnOnce(`gate: iterations in state.json must be an object, got ${Array.isArray(it) ? "array" : typeof it} - task ${JSON.stringify(owner)}'s counters are lost`);
  parked[owner] = ok ? it : {};
  state.iterations = parkedEntry(parked, task);
  if (task != null) delete parked[task];
  state.iterations_by_task = parked;
  state.iterations_task_id = task;
}

/** Gate-stamped, non-ERROR rows of this task from its latest DEVELOP (inclusive). No DEVELOP -> []. */
export function orderWindow(state) {
  const task = taskOf(state);
  const rows = (Array.isArray(state?.step_history) ? state.step_history : []).filter(
    (h) => h?.recorded_by === "gate.mjs" && (h.task_id ?? null) === task && h.result !== "ERROR",
  );
  const dev = rows.map((h) => h.step).lastIndexOf("DEVELOP");
  return dev === -1 ? [] : rows.slice(dev);
}

const lastIndexOfStep = (rows, step) => rows.map((h) => h.step).lastIndexOf(step);

/**
 * Row index of each ORDER step that counts, walking the chain: a step counts only when its LAST row
 * satisfies AND comes after its predecessor's row. So re-running an upstream step (a re-review after
 * CERTIFICATION) invalidates every step after it instead of leaving stale PASS rows that still count.
 */
function chainIndex(rows) {
  const at = {};
  let prev = -1;
  for (const step of ORDER) {
    const i = lastIndexOfStep(rows, step);
    const h = rows[i];
    if (!h || i < prev || !SATISFIES.has(h.result) || (h.result === "SKIPPED" && !SKIPPABLE.has(step))) break;
    at[step] = i;
    prev = i;
  }
  return at;
}

/**
 * Why `step` may not run now, or null. The predecessor must count in chainIndex, which walks the whole
 * chain from DEVELOP: a step counts only when every step before it counts and its own last row comes
 * after theirs, so re-running an earlier step (a re-review after TEST_REVIEW) makes every later step run
 * again. DEVELOP restarts the chain; steps outside ORDER are not checked.
 */
export function orderViolation(state, step) {
  const i = ORDER.indexOf(step);
  if (i <= 0) return null;
  const rows = orderWindow(state);
  const pred = ORDER[i - 1];
  if (!(pred in chainIndex(rows))) {
    if (pred === "DEVELOP") return `${step} needs a DEVELOP recorded for task ${taskOf(state)} first`;
    return `${step} needs ${pred} passed since the last DEVELOP of task ${taskOf(state)} ` +
      "(after the steps before it: re-running an earlier step means the later ones run again)";
  }
  // A FIX of PHASE_GATE or a GAP of AR_ACCEPTANCE sends the work back to DEVELOP: no re-score first.
  const own = lastIndexOfStep(rows, step);
  if (own !== -1 && nextStep(step, rows[own].result) === "DEVELOP") {
    return `${step} needs a new DEVELOP after its ${rows[own].result}`;
  }
  if (ALTERNATES.has(step)) {
    const last = own;
    // A retry after a capped or cost-braked review follows a below-threshold score: fixes first, too.
    if (last !== -1 && NEEDS_FIX_RESULTS.includes(rows[last].result) && lastIndexOfStep(rows, FIX_OF[step]) < last) {
      return `${step} needs ${FIX_OF[step]} recorded after its last ${rows[last].result}`;
    }
  }
  return null;
}

/** What is still missing for this task: steps of ORDER (the first `upTo`) and the frozen brief. */
export function incompleteItems(root, state, upTo = ORDER.length) {
  const rows = orderWindow(state);
  const at = chainIndex(rows);
  const out = ORDER.slice(0, upTo).filter((s) => !(s in at));
  const task = taskOf(state);
  // Same rule as the Stop hook: no "..", no hidden or odd names in a path segment.
  const safe = task != null && PLAIN_NAME.test(String(task));
  if (!safe || !existsSync(join(root, ".aid/pipeline", String(task), "brief.md"))) {
    out.push(`brief.md missing (.aid/pipeline/${task ?? "<no task id>"}/brief.md)`);
  }
  return out;
}

/** The step the gate writes as current_step after this result, or null to leave it unchanged. */
export function nextStep(step, result) {
  if (result === "ESCALATE") return "ESCALATED";
  // "keep working": PHASE_GATE and AR_ACCEPTANCE are reworked through a new DEVELOP; the rest re-run.
  if (result === "RESOLVED_RETRY") {
    if (step === "PHASE_GATE" || step === "AR_ACCEPTANCE") return "DEVELOP";
    return ORDER.includes(step) ? step : null;
  }
  if (step.startsWith("FIX_")) return Object.keys(FIX_OF).find((k) => FIX_OF[k] === step) ?? null;
  if (result === "FIX" || result === "FAIL") return step === "PHASE_GATE" ? "DEVELOP" : FIX_OF[step] ?? null;
  if (result === "GAP") return "DEVELOP";
  const i = ORDER.indexOf(step);
  if (i === -1 || !SATISFIES.has(result)) return null;
  return ORDER[i + 1] ?? "DONE";
}

/**
 * Is there a CRITICAL security finding anywhere in this review?
 *
 * DERIVED, NOT TRUSTED (2026-09-04). decide() used to read `scores.critical_security` alone, and the
 * reviewer agents' JSON contract never emits that key: code-review-agent.md returns
 * {security, code_quality, documentation, architecture, overall} and nothing more. So the
 * auto_fail_on_critical_security branch had NEVER fired in the life of this file, while reading in
 * config.json as though it were an active control. One real transcript hand-added
 * `"critical_security": false`, which is worse than the key being absent because it makes the flag
 * look wired.
 *
 * So compute it from what reviewers DO report. An explicit boolean is still honoured for callers that
 * set it deliberately; otherwise any issue marked CRITICAL in a security context counts. Shapes are
 * accepted liberally because two agent definitions and several hand-written transcripts disagree
 * about nesting, and a guard that only understands one of them is the same silent no-op again.
 */
export function hasCriticalSecurity(scores) {
  if (typeof scores?.critical_security === "boolean") return scores.critical_security;

  const isCritical = (sev) => String(sev ?? "").trim().toUpperCase() === "CRITICAL";
  const inSecurity = (obj, inherited) => {
    const cat = String(obj?.category ?? obj?.area ?? inherited ?? "").toLowerCase();
    return cat.includes("security");
  };

  // Flat list: [{severity, category}, ...] under any of the names in use.
  for (const key of ["issues", "findings", "critical", "criticals"]) {
    const list = scores?.[key];
    if (!Array.isArray(list)) continue;
    for (const f of list) {
      // A bare string inside a `critical` array is already a critical finding by position.
      if (typeof f === "string") {
        if (key === "critical" || key === "criticals") {
          if (f.toLowerCase().includes("security")) return true;
        }
        continue;
      }
      if (isCritical(f?.severity) && inSecurity(f)) return true;
    }
  }

  // Nested: categories.security.issues[] — the shape code-review-agent.md's response format uses.
  const sec = scores?.categories?.security;
  for (const key of ["issues", "findings"]) {
    const list = sec?.[key];
    if (!Array.isArray(list)) continue;
    for (const f of list) {
      if (typeof f === "string") continue;
      if (isCritical(f?.severity)) return true;
    }
  }
  return false;
}

/** A review's yes / no in every spelling its producers write (verdict, passed, can_proceed; see decide's PHASE_GATE note). */
const saysPass = (r) => r?.passed === true || r?.verdict === "PASS" || r?.can_proceed === true;
const saysFail = (r) => r?.passed === false || r?.verdict === "FAIL" || r?.can_proceed === false;

/**
 * The whole gate, as a pure function. No I/O, so a test can cover every branch.
 *
 * `iterationsUsed` counts review→fix cycles already spent on THIS step.
 * A step at or past its cap that still misses the threshold escalates — it never advances, which is
 * the exact bug this replaces.
 */
export function decide({ step, scores, config, iterationsUsed = 0 }) {
  const spec = STEP_CONFIG[step];
  if (!spec) return { result: "ERROR", exit: 3, why: `unknown scored step "${step}"` };

  const cap = config?.max_iterations?.[spec.counter];
  if (!Number.isFinite(cap)) {
    return { result: "ERROR", exit: 3, why: `config.max_iterations.${spec.counter} is missing` };
  }

  // PHASE_GATE is pass/fail, not scored: it carries a boolean rather than a number.
  //
  // Three accepted spellings, because NOTHING in this skill emits `passed`. The QA validator contract is
  // `verdict: "PASS"` (SKILL.md) or `can_proceed: true` (SKILL.extended.md), so reading `passed` alone
  // meant a diligent `--step PHASE_GATE` call turned a PASSING phase gate into FIX and sent the work
  // back to DEVELOP — the gate inverting the decision it exists to protect. It went unnoticed because
  // the SKILL never told anyone to run the gate for this step, so the branch was only reachable by an
  // agent that invented the call. Accept what the producers actually write.
  // A review that says both yes and no (can_proceed:true with verdict FAIL) is a FAIL under enforce_order, as it is
  // in a merged dual review (judge R12): the gate must not fail open on its own contradiction. Legacy keeps pass-only.
  if (spec.threshold === null) {
    const passed = saysPass(scores) && !(config?.enforce_order === true && saysFail(scores));
    if (passed) return { result: "PASS", exit: 0, why: `${step} passed`, cap, iterationsUsed };
    if (iterationsUsed >= cap) {
      return { result: "ESCALATE", exit: 2, cap, iterationsUsed,
        why: `${step} failed and all ${cap} re-examine round(s) are spent` };
    }
    return { result: "FIX", exit: 1, cap, iterationsUsed,
      why: `${step} failed; ${cap - iterationsUsed} re-examine round(s) left` };
  }

  const threshold = config?.thresholds?.[spec.threshold];
  if (!Number.isFinite(threshold)) {
    return { result: "ERROR", exit: 3, why: `config.thresholds.${spec.threshold} is missing` };
  }
  // typeof check BEFORE Number(): Number(null) is 0, which is finite, so a null score silently
  // became a 0 and reported FIX instead of ERROR. A review that produced no score has not scored
  // badly — it has not run, and burning a fix cycle on a phantom 0 hides that.
  const overall = scores?.overall;
  if (typeof overall !== "number" || !Number.isFinite(overall)) {
    return { result: "ERROR", exit: 3, why: `scores.overall must be a number (got ${JSON.stringify(overall)})` };
  }

  // Critical-security auto-fail outranks the composite: a 9.6 average cannot buy a critical finding.
  if (config?.thresholds?.auto_fail_on_critical_security && hasCriticalSecurity(scores)) {
    return { result: "ESCALATE", exit: 2, cap, iterationsUsed, overall, threshold,
      why: `critical security finding — auto_fail_on_critical_security is set, so this escalates regardless of the ${overall} composite` };
  }

  // T22 C5: a visual reviewer's verdict FAIL vetoes a passing number (SKILL.md, VISUAL_QA exit-code table), through the normal
  // below-threshold path so it ends in ESCALATE at the cap. VISUAL_QA only: CODE_REVIEW reviewers send
  // `verdict` with another meaning. Under enforce_order only, so old configs keep their behaviour.
  // saysFail: the one yes/no reader (3.1.3 judge R4), shared with the PHASE_GATE branch above and mergeReviews.
  const veto = step === "VISUAL_QA" && config?.enforce_order === true && saysFail(scores);
  if (overall >= threshold && !veto) {
    return { result: "PASS", exit: 0, cap, iterationsUsed, overall, threshold,
      why: `${overall} >= ${threshold}` };
  }
  const below = veto ? `verdict FAIL (the ${overall} composite does not override it)` : `${overall} < ${threshold}`;
  if (iterationsUsed >= cap) {
    return { result: "ESCALATE", exit: 2, cap, iterationsUsed, overall, threshold,
      why: `${below} after ${iterationsUsed} of ${cap} fix cycle(s) — iterations exhausted, this is NOT a pass` };
  }
  return { result: "FIX", exit: 1, cap, iterationsUsed, overall, threshold,
    why: `${below}; ${cap - iterationsUsed} fix cycle(s) left` };
}

/**
 * Append one Loop 2 event to the machine-level loop log.
 *
 * ONE home-level file on purpose, never <repo>/.aid/pipeline/events.jsonl: that directory's EXISTENCE
 * is the Stop gate's branch selector, so writing there would create it in every repo and silently
 * reroute 216 of 267 blocks onto the AID-freshness branch. The monitor must not rewire the loop it
 * monitors.
 *
 * Never fatal, and never on stdout: stdout is the gate's exit-code contract with the orchestrator.
 */
export function logLoopEvent(payload, root = process.cwd()) {
  try {
    const home = process.env.USERPROFILE || process.env.HOME;
    if (!home) return false;
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ ts: new Date().toISOString(), project: root, ...payload });
    appendFileSync(join(dir, "loop-events.jsonl"), `${line}\n`);
    return true;
  } catch {
    return false; // instrumentation must never become a new failure mode for the gate
  }
}

/**
 * T22: `--record DEVELOP --task <id> [--session <sid>]` starts a task. The gate, not a hand edit, sets
 * current_task_id and session_id. A new task id starts at 0; a task resumed by id gets its own counters
 * back (recordDecision's switchCounters parks and restores them in iterations_by_task). Unstamped
 * pre-3.1.2 counters belong to the task the state names, or to nobody when it names none.
 * @param {object} state  the state.json object, changed in place
 * @param {{task: string, session?: string|null}} start
 */
function startTask(state, { task, session }) {
  // Unstamped counters (pre-3.1.2) belong to the task the state names; with none named they are nobody's,
  // and the starting task takes back its own parked set, if it has one.
  if (state.iterations_task_id == null) {
    if (taskOf(state) == null) {
      const parked = parkedOf(state);
      state.iterations = parkedEntry(parked, task);
      if (task in parked) { delete parked[task]; state.iterations_by_task = parked; }
    }
    state.iterations_task_id = taskOf(state) ?? task;
  }
  state.current_task_id = task; // recordDecision's switchCounters parks the old task's counters
  // A task (re)started without --session must not keep an older session id: the Stop hook would read
  // the run as "another session's" and skip the order check for the session doing the work (a task
  // resumed after /clear or the next day records DEVELOP without the new id).
  if (session) state.session_id = session;
  else delete state.session_id;
  state.pipeline_status = "running";
}

/** A changed run no longer matches a CERTIFICATION stamp: drop it so the Stop hook re-checks. */
function clearCompletionStamp(state) {
  delete state.completed_by;
  delete state.completed_at;
}

/**
 * T22: the status and counter rules one recorded row applies, in order. Pure on `state`.
 * WHY one function: recordDecision is the single writer of state.json; keeping these rules here
 * keeps that writer short and puts every T22 status transition in one place.
 */
function applyTransitions(state, { step, decision, enforced, task, counter }) {
  // "keep working" after an escalation: fresh rounds for the step (a cost brake keeps its counter).
  if (decision.result === "RESOLVED_RETRY" && counter && !decision.keep_counter) state.iterations[counter] = 0;
  if (step === "DEVELOP" && decision.result === "DONE") {
    for (const k of INNER_COUNTERS) state.iterations[k] = 0;
    state.iterations_task_id = task;
    // A new DEVELOP starts a new run: a previous CERTIFICATION's stamp or an abort no longer describes it.
    if (state.pipeline_status === "completed" || state.pipeline_status === "aborted") state.pipeline_status = "running";
    clearCompletionStamp(state);
  }
  // An ERROR row (unusable input, e.g. `--step CODE_REVIEW --scores '{}'`) is not an event of the run: the
  // order window reads it as "has not run", so it must not re-open a certified run or change its status.
  // A step outside the chain (BRIEF_SCOPE, DESIGN_REVIEW, SELF_REVIEW) runs before or beside a task's
  // DEVELOP, so it leaves a COMPLETED (certified) run as it is: an ESCALATE there opens ESCALATION.json but keeps
  // pipeline_status "completed", and the open file (not the status) is what the gate and the Stop hook refuse on
  // (hooks/dev-pipeline-gate.sh step 0b). On a running or escalated run it still moves current_step and status:
  // a mid-run BRIEF_SCOPE abort must stop the run.
  const movesRun = ORDER.includes(step) || step.startsWith("FIX_") || state.pipeline_status !== "completed";
  if (enforced && decision.result !== "ERROR" && movesRun) {
    if (step === "PHASE_GATE" && (decision.result === "PASS" || decision.result === "RESOLVED_ACCEPT")) Object.assign(state.iterations, { api_fix: 0, e2e_fix: 0 });
    const next = nextStep(step, decision.result);
    if (next) state.current_step = next;
    // Anything recorded after CERTIFICATION means the run changed: the stamp no longer describes it.
    if (step !== "CERTIFICATION" && state.pipeline_status === "completed") {
      state.pipeline_status = "running";
      clearCompletionStamp(state);
    }
    if (decision.result === "ESCALATE") state.pipeline_status = "escalated";
    // C3 refuses every write while an escalation is open, so a write here comes after the user's decision.
    else if (state.pipeline_status === "escalated") state.pipeline_status = "running";
    if (decision.result === "RESOLVED_ABORT") state.pipeline_status = "aborted";
  }
  // T22 C6: the only writer of `completed` (main() refuses CERTIFICATION unless the chain is complete).
  if (step === "CERTIFICATION" && decision.result === "PASS") {
    Object.assign(state, { pipeline_status: "completed", completed_by: "gate.mjs", completed_at: new Date().toISOString() });
  }
}

/**
 * Record a gate decision in state.json so the round count is owned by the gate, not the agent.
 *
 * WHY: the SKILL.md prose told the agent to "increment the code_review counter on FIX". In demo/saas
 * the counter stayed at 1 across two FIX verdicts, so gate.mjs kept reporting "4 fix cycle(s) left"
 * and ESCALATE-by-exhaustion could never fire; step_history had zero entries for the task. A cap the
 * agent must count toward is decorative. Now the gate increments on FIX and appends a step_history
 * row for every non-ERROR decision. Never fatal: a bookkeeping failure must not change the exit code.
 */
export function recordDecision(root, { step, decision, scores, review = null, costLimits = null, enforced = false, reason = null, start = null }) {
  try {
    // T21 fix-1: charge the ledger FIRST, before state.json is read, so no shape of state.json
    // (null, 5, unparsable) can make a later throw skip the charge.
    let charged = null;
    if (review) {
      const prev = readLedger(root);
      charged = {
        estimated_cost_usd: prev.estimated_cost_usd + reviewUsd(review.usage, review.pricing),
        total_input_tokens: prev.total_input_tokens + review.usage.input_tokens,
        total_output_tokens: prev.total_output_tokens + review.usage.output_tokens,
      };
      writeLedger(root, charged);
    }
    const statePath = join(root, ".aid/pipeline/state.json");
    let state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
    if (!state || typeof state !== "object" || Array.isArray(state)) state = {};
    if (start) startTask(state, start);
    // T17-20 (I-23, G5-X1): the review result and its cost are written by the gate, in this same
    // write, never by an agent. `review` is null for steps that are not scored reviews.
    if (review) {
      // T21: the running total is max(ledger, state.cost) after this review, written to both.
      applyReview(state, { step, decision, ...review });
      const c = state.cost;
      c.estimated_cost_usd = Math.max(c.estimated_cost_usd, charged.estimated_cost_usd);
      c.total_input_tokens = Math.max(c.total_input_tokens, charged.total_input_tokens);
      c.total_output_tokens = Math.max(c.total_output_tokens, charged.total_output_tokens);
      writeLedger(root, c);
      // T21 fix-2: the brake verdict is decided BEFORE the records are written, so state.json,
      // step_history and the exit code all say ESCALATE (they used to say the original PASS/FIX).
      const why = costLimits && costBrakeWhy(c.estimated_cost_usd, costLimits);
      if (why) {
        decision = { ...decision, result: "ESCALATE", exit: 2, why };
        state.last_review_result.result = "ESCALATE";
      }
    }
    // T22 C4: `iterations` becomes this task's own set: its parked counters when it ran before, else 0
    // (a missing stamp = same task).
    const task = taskOf(state);
    switchCounters(state);
    const counter = STEP_CONFIG[step]?.counter ?? FAIL_COUNTER[step] ?? GAP_COUNTER[step];
    state.iterations ??= {};
    if ((decision.result === "FIX" || decision.result === "FAIL" || decision.result === "GAP") && counter) {
      state.iterations[counter] = Number(state.iterations[counter] ?? 0) + 1;
    }
    applyTransitions(state, { step, decision, enforced, task, counter });
    state.step_history ??= [];
    state.step_history.push({
      step,
      // T22: only rows stamped by the gate count toward the order checks; hand-written rows do not.
      recorded_by: "gate.mjs",
      ...(reason ? { reason } : {}),
      // WHICH TASK PRODUCED THIS (2026-09-06). step_history is one accumulating array per project and
      // carried no per-entry identity, so the dashboard loader could only attribute the WHOLE array to
      // whatever task_id state.json named at ingest time. Measured consequence: demo/saas's 36 entries
      // were rewritten under each new task in turn, leaving 259 surplus rows — 34% of pipeline_steps —
      // with four task_ids holding the identical series at identical timestamps. Same expression main()
      // already passes to logLoopEvent, deliberately, so there is one source of identity and not two.
      task_id: taskOf(state),
      result: decision.result,
      scores: scores ?? {},
      timestamp: new Date().toISOString(),
      // ONE MEANING, ALL RESULTS: the 1-based number of the review this row records. iterationsUsed
      // rounds were spent BEFORE it, so this one is the next.
      //
      // It used to be the post-increment counter on FIX and the pre-increment iterationsUsed on
      // everything else, which is two different numbers under one name. Measured in breather's live
      // state.json: a CODE_REVIEW PASS carried iteration 1 and so did the FIRST CODE_REVIEW FIX. So
      // `iteration = 1` never meant "round 1", and a round-1 PASS — the runs that went WELL — could not
      // be selected at all. On FIX rows the value here is byte-identical to the old rule
      // (iterationsUsed + 1 === state.iterations[counter] after the increment above), so no row already
      // on disk changes meaning; only PASS and ESCALATE move, and they move to the truth.
      iteration: (decision.iterationsUsed ?? 0) + 1,
      cap: decision.cap ?? null,
      threshold: decision.threshold ?? null,
      note: `gate.mjs: ${decision.why}`,
    });
    state.last_updated = new Date().toISOString();
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}
`);
    return state;
  } catch (err) {
    // Bookkeeping must never become a new failure mode for the gate, but its cause is never hidden.
    console.error(`gate: recordDecision failed: ${err?.message ?? err}`);
    return null;
  }
}

// T17-20 (I-23): the documented per-review estimate, used when the caller has no real usage.
export const ESTIMATED_USAGE = { input_tokens: 4000, output_tokens: 2000 };
export const MAX_TOKENS_PER_CALL = 5_000_000;

/**
 * Parse `--usage '{"input_tokens":N,"output_tokens":M}'`. Returns { usage, estimated } or
 * { error }. Absent -> the documented estimate, marked estimated. A non-object, a missing or
 * negative or non-integer count is an error (exit 3, nothing written).
 */
export function parseUsage(raw) {
  if (raw === undefined) return { usage: { ...ESTIMATED_USAGE }, estimated: true };
  let u;
  try {
    u = JSON.parse(raw);
  } catch (err) {
    return { error: `--usage is not JSON: ${err.message}` };
  }
  if (!u || typeof u !== "object" || Array.isArray(u)) return { error: "--usage must be a JSON object" };
  const out = {};
  for (const k of ["input_tokens", "output_tokens"]) {
    const v = u[k];
    if (!Number.isInteger(v) || v < 0) {
      return { error: `--usage.${k} must be a non-negative integer (got ${JSON.stringify(v)})` };
    }
    // #10: self-reported, so it may not go below the estimate (a 0 would freeze the $ brake) or
    // above a sane per-call ceiling (1e308 summed to Infinity, which JSON writes as null -> read as 0).
    out[k] = Math.max(ESTIMATED_USAGE[k], Math.min(v, MAX_TOKENS_PER_CALL));
  }
  return { usage: out, estimated: false };
}

/** Pricing from the project config's cost_limits.pricing, else config.default.json's. */
export function pricingFor(config) {
  const ok = (p) => p && Number.isFinite(p.input_per_mtok) && Number.isFinite(p.output_per_mtok);
  if (ok(config?.cost_limits?.pricing)) return config.cost_limits.pricing;
  try {
    const def = JSON.parse(readFileSync(join(dirname(GATE_PATH), "config.default.json"), "utf8"));
    if (ok(def?.cost_limits?.pricing)) return def.cost_limits.pricing;
  } catch {
    // fall through
  }
  return { input_per_mtok: 5, output_per_mtok: 25 };
}

export function reviewUsd(usage, pricing) {
  return (usage.input_tokens / 1e6) * pricing.input_per_mtok + (usage.output_tokens / 1e6) * pricing.output_per_mtok;
}

// T21: the cost ledger. A control file (aid_guard denies agent writes); only gate.mjs writes it.
const LEDGER_FILE = ".aid/pipeline/cost-ledger.json";

/**
 * T21b: inside a git repo the ledger lives in the git directory (`<git-dir>/aid/<key>/`, key =
 * sha1 of the lowercased real project path, first 12 hex), where
 * checkout, restore, stash, reset and clean never reach, so ordinary cleanup cannot roll the total
 * back. The project path stays the fallback (no git) and is still read, so an upgrade keeps its total.
 */
function ledgerPaths(root) {
  const legacy = join(root, LEDGER_FILE);
  try {
    // --git-dir is per worktree; the key is per project folder, so worktrees and sibling AID
    // projects in one repo keep separate budgets and one project's resolve sticks (T21b cycle 2).
    const r = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: root, encoding: "utf8", timeout: 5000 });
    const dir = r.status === 0 ? r.stdout.trim() : "";
    if (dir) {
      // .native expands Windows 8.3 short names, so both spellings of one folder share a key
      let real;
      try {
        real = realpathSync.native(root);
      } catch {
        real = realpathSync(root);
      }
      const key = createHash("sha1").update(real.toLowerCase()).digest("hex").slice(0, 12);
      return [resolve(root, dir, "aid", key, "cost-ledger.json"), legacy];
    }
  } catch {
    // no git: the project path only
  }
  return [legacy];
}

function readOne(p) {
  if (!existsSync(p)) return { estimated_cost_usd: 0, total_input_tokens: 0, total_output_tokens: 0 };
  let l;
  try {
    l = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    l = null;
  }
  const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
  if (!l || typeof l !== "object" || Array.isArray(l) || !Number.isFinite(l.estimated_cost_usd) || l.estimated_cost_usd < 0) {
    return { estimated_cost_usd: Number.MAX_VALUE, total_input_tokens: 0, total_output_tokens: 0, corrupt: true };
  }
  return { estimated_cost_usd: l.estimated_cost_usd, total_input_tokens: num(l.total_input_tokens), total_output_tokens: num(l.total_output_tokens) };
}

/** Absent -> a fresh run (all 0). Corrupt (unparsable, non-object, bad total) -> MAX_VALUE, never 0. Max over both paths. */
export function readLedger(root) {
  return ledgerPaths(root).map(readOne).reduce((a, b) => (b.estimated_cost_usd > a.estimated_cost_usd ? b : a));
}

function writeLedger(root, { estimated_cost_usd, total_input_tokens, total_output_tokens }, all = false) {
  const paths = ledgerPaths(root);
  const body = `${JSON.stringify({ estimated_cost_usd, total_input_tokens, total_output_tokens }, null, 2)}\n`;
  const put = (p) => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  };
  if (all) {
    // --resolve: reset every home that exists; if the git dir cannot be written, the project path
    // must still be reset, else the user's resolve crashes and the escalation never closes.
    let ok = false;
    for (const p of paths) {
      if (p !== paths[0] && !existsSync(p) && ok) continue;
      try {
        put(p);
        ok = true;
      } catch (e) {
        if (p === paths[paths.length - 1] && !ok) throw e;
      }
    }
    return;
  }
  try {
    put(paths[0]);
  } catch (e) {
    // T21b cycle 2: a git dir we cannot write must not lose the charge; fall back to the project path.
    if (paths.length < 2) throw e;
    put(paths[1]);
  }
}

/**
 * T21 fix-1: the only reset of the running total. Called from `--resolve` (user-only; aid_guard asks)
 * when the open escalation is a cost brake, so the user's decision to continue starts a new budget.
 * Zeroes both halves of max(ledger, state.cost), else the stale state.cost would re-trip the brake.
 */
function resetCost(root) {
  writeLedger(root, { estimated_cost_usd: 0, total_input_tokens: 0, total_output_tokens: 0 }, true);
  const sp = join(root, ".aid/pipeline/state.json");
  try {
    const s = JSON.parse(readFileSync(sp, "utf8"));
    if (s?.cost && typeof s.cost === "object") {
      Object.assign(s.cost, { estimated_cost_usd: 0, total_input_tokens: 0, total_output_tokens: 0 });
      writeFileSync(sp, `${JSON.stringify(s, null, 2)}\n`);
    }
  } catch {
    // absent or unparsable state.json: nothing to zero; the ledger alone is then the total
  }
}

/** cost_limits from the project config, else config.default.json; non-finite or <= 0 -> the default. */
export function costLimitsFor(config) {
  let def = {};
  try {
    def = JSON.parse(readFileSync(join(dirname(GATE_PATH), "config.default.json"), "utf8"))?.cost_limits ?? {};
  } catch {
    // fall through to the hard defaults
  }
  const pick = (k, hard) => [config?.cost_limits?.[k], def[k], hard].find((v) => Number.isFinite(v) && v > 0);
  return { warn: pick("warn_at_usd", 25), max: pick("max_per_run_usd", 50) };
}

/**
 * T21 fix-2: the brake's `why` for a running total, or null below the limit. One source for
 * recordDecision and main(). The total is cumulative: it spans tasks and resets only when the user
 * resolves a cost-brake escalation (resetCost), so the text says so.
 */
export function costBrakeWhy(total, lim) {
  return total >= lim.max
    ? `cost brake: $${total.toFixed(2)} >= $${lim.max} (running total across tasks since the last cost-brake resolve)`
    : null;
}

/** I-23: last_review_result and the accumulated cost, applied to a state object in place. */
export function applyReview(state, { step, decision, usage, estimated, pricing }) {
  const now = new Date().toISOString();
  state.last_review_result = {
    step,
    result: decision.result,
    overall: decision.overall ?? null,
    threshold: decision.threshold ?? null,
    round: (decision.iterationsUsed ?? 0) + 1,
    timestamp: now,
  };
  const n = usage.input_tokens;
  const m = usage.output_tokens;
  const usd = reviewUsd(usage, pricing);
  const costIsObj = state.cost && typeof state.cost === "object" && !Array.isArray(state.cost);
  const cost = costIsObj ? state.cost : {};
  // T20 audit: a cost key that is present but not an object, or an object without its running
  // total, is corruption too - never a fresh start at 0 (an absent key is a fresh run).
  const costCorrupt = Object.prototype.hasOwnProperty.call(state, "cost")
    && (!costIsObj || !Object.prototype.hasOwnProperty.call(cost, "estimated_cost_usd"));
  const num = (v) => (Number.isFinite(v) ? v : 0);
  cost.total_input_tokens = num(cost.total_input_tokens) + n;
  cost.total_output_tokens = num(cost.total_output_tokens) + m;
  // #10: a present but corrupted running cost (null, string, negative) is treated as at-or-over any
  // brake, never as 0. MAX_VALUE is finite, so it survives JSON and stays there after the addition.
  const prevUsd = cost.estimated_cost_usd;
  const prevOk = !costCorrupt && (prevUsd === undefined || (Number.isFinite(prevUsd) && prevUsd >= 0));
  cost.estimated_cost_usd = prevOk ? (prevUsd ?? 0) + usd : Number.MAX_VALUE;
  cost.per_step = cost.per_step && typeof cost.per_step === "object" ? cost.per_step : {};
  const prev = cost.per_step[step] && typeof cost.per_step[step] === "object" ? cost.per_step[step] : {};
  cost.per_step[step] = {
    input_tokens: num(prev.input_tokens) + n,
    output_tokens: num(prev.output_tokens) + m,
    cost_usd: num(prev.cost_usd) + usd,
    timestamp: now,
    estimated: prev.estimated === true || estimated === true,
  };
  state.cost = cost;
  return state;
}

const ESCALATION_FILE = ".aid/pipeline/ESCALATION.json";

export function escalationPath(root) {
  return join(root, ESCALATION_FILE);
}

/**
 * The one reader of ESCALATION.json. A corrupt (unparseable) file counts as OPEN: failing open would let a
 * parse error dismiss a quality escalation, the one direction that must never happen silently.
 * @param {string} root project root
 * @param {boolean} nonObjectIsCorrupt also treat valid JSON that is not an object (null, [], "x") as corrupt
 *   and open (T22, enforce_order paths); false keeps the pre-T22 reading (such a file is closed)
 * @returns {object|null} the open (or corrupt-open) escalation, or null when nothing is open
 */
function readEscalation(root, nonObjectIsCorrupt) {
  const p = escalationPath(root);
  if (!existsSync(p)) return null;
  let e;
  try {
    e = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return { status: "open", step: "?", why: "escalation file is unreadable — treating as open", corrupt: true };
  }
  if (nonObjectIsCorrupt && (!e || typeof e !== "object" || Array.isArray(e))) {
    return { status: "open", step: "?", why: "escalation file is not a JSON object — treating as open", corrupt: true };
  }
  return e?.status === "open" ? e : null;
}

/** Is there an unresolved escalation? Pre-T22 reading (legacy --check-escalation, callers that predate T22). */
export function openEscalation(root) {
  return readEscalation(root, false);
}

function writeEscalation(root, payload) {
  const p = escalationPath(root);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(payload, null, 2)}\n`);
  return p;
}

/**
 * How many SURFACES does this brief declare, and is that within the run's cap?
 *
 * WHY THIS EXISTS. Every task that ever reached 9.5 was one surface. The two that never reached it
 * carried six each. That is not a correlation to admire — there is a mechanism: one MAJOR finding
 * anywhere caps the whole review at 6, and MAJOR-eligible defect count scales with the number of
 * surfaces in the diff. So a wide slice cannot pass a 9.5 gate no matter how many fix rounds it is
 * given, and the rounds get spent proving that.
 *
 * WHY IT IS A DECLARATION RATHER THAN A JUDGEMENT. Do not ask an agent to assess width; width is the
 * thing being policed, and the party that wants to advance is the wrong one to rule on it. The brief
 * DECLARES its surfaces, and step 2 of the CODE_REVIEW spawn falsifies the declaration against
 * `git diff --name-only HEAD`. A claim with a mechanical consequence, not a guess.
 *
 * A surface is one thing a user can point at and say "this changed": a route, page or tab, a CLI
 * command or flag, an API endpoint, a background job, an instrumentation tier, a file format.
 * Refactors, helpers, types, tests and config plumbing are NOT surfaces.
 *
 * Pure, and separate from decide(): decide() correctly returns ERROR for a step it does not judge,
 * and BRIEF_SCOPE is deliberately not in STEP_CONFIG (it is not scored, so it has no counter and no
 * threshold key of the usual shape).
 *
 * An absent or empty `surfaces:` block is ERROR, not PASS. An undeclared brief has not been checked,
 * and "cannot tell" is never a pass — the same rule as a missing score at line ~130.
 */
export function checkBriefScope({ text, config }) {
  const max = config?.thresholds?.max_surfaces;
  if (!Number.isFinite(max) || max < 1) {
    return { result: "ERROR", exit: 3, surfaces: null, declared: [],
      why: `config.thresholds.max_surfaces must be a number >= 1 (got ${JSON.stringify(max)})` };
  }
  if (typeof text !== "string" || !text.trim()) {
    return { result: "ERROR", exit: 3, surfaces: null, declared: [], max,
      why: "the brief is empty — there is nothing to check" };
  }

  // Deliberately a small parser rather than a YAML dependency: the gate has no node_modules and must
  // run from any project. It reads exactly the shape the brief template writes.
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^surfaces:\s*$/.test(l));
  if (start === -1) {
    // An inline `surfaces: []` or `surfaces: 3` is a declaration that skipped the naming, which is
    // where the honesty lives. Name it as a distinct error rather than reporting "no block".
    const inline = lines.find((l) => /^surfaces:\s*\S/.test(l));
    return { result: "ERROR", exit: 3, surfaces: null, declared: [], max,
      why: inline
        ? `surfaces: must be a block list of named entries, not inline (${inline.trim()})`
        : "the brief declares no `surfaces:` block — an undeclared brief has not been scope-checked" };
  }

  const declared = [];
  const malformed = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\S/.test(line)) break; // next top-level key, or the front-matter terminator
    const item = /^\s*-\s*(.*)$/.exec(line);
    if (item) {
      declared.push({ raw: item[1], name: null, path: null });
      // `- name: x` on the item line itself
      const inlineName = /^name:\s*(.+)$/.exec(item[1].trim());
      if (inlineName) declared[declared.length - 1].name = inlineName[1].trim();
      continue;
    }
    const kv = /^\s*(name|path):\s*(.+)$/.exec(line);
    if (kv && declared.length) declared[declared.length - 1][kv[1]] = kv[2].trim();
  }

  if (declared.length === 0) {
    return { result: "ERROR", exit: 3, surfaces: 0, declared, max,
      why: "the `surfaces:` block is empty — an undeclared brief has not been scope-checked" };
  }
  for (const d of declared) {
    if (!d.name || !d.path) malformed.push(d.name ?? d.path ?? d.raw ?? "<blank>");
  }
  if (malformed.length) {
    // A surface with no path cannot be falsified against the diff, so it is not a declaration — it is
    // a label. Refusing it here is what stops "one surface: the dashboard" from working.
    return { result: "ERROR", exit: 3, surfaces: declared.length, declared, max,
      why: `every surface needs both a name and a path; ${malformed.length} missing one: ${malformed.join(", ")}` };
  }

  // `raw` is parser scaffolding used only for the malformed-entry message; it must not reach the
  // recorded artifact, where it would be a second, drifting copy of name.
  const clean = declared.map(({ name, path }) => ({ name, path }));

  if (declared.length > max) {
    return { result: "ESCALATE", exit: 2, surfaces: declared.length, declared: clean, max,
      why: `${declared.length} surfaces declared against a cap of ${max} — split the task, or resolve this ` +
        `escalation with the reason the slice cannot be split` };
  }
  return { result: "PASS", exit: 0, surfaces: declared.length, declared: clean, max,
    why: `${declared.length} surface(s) within the cap of ${max}` };
}

/**
 * Round 1, or a previous score within `reviewers.dual_within_of_threshold` of the step's threshold →
 * spawn two independent reviewers instead of one (SKILL.md "Two reviewers, and exactly when").
 *
 * PURE ARITHMETIC ON PURPOSE, NOT A CLASSIFIER CALL. The rule this replaces was already fully
 * deterministic prose (round === 1, or |prevScore - threshold| <= dual_within_of_threshold) — there is
 * no judgement here for a model to make, only a comparison the orchestrator already has every input
 * for. This file's whole reason to exist is turning a prose decision an agent could talk itself past
 * into "a pure function with exit codes" (see the file header) — routing an already-deterministic
 * decision through a network call would trade a zero-dependency, zero-latency, testable answer for a
 * slower and non-deterministic one, in the one file that explicitly has no node_modules and no I/O in
 * its decision functions. So: no classifier here, by design.
 */
/**
 * Most recent recorded score for `step`, scoped to the CURRENT task only.
 *
 * WHY task-scoped (CODE_REVIEW cr-20260923-gate-should-spawn-dual MAJOR): step_history is meant to
 * reset per task at pipeline init, but recordDecision's own doc comment above records a REAL,
 * REPRODUCED failure where that reset did not happen — one project's 36 entries were rewritten under
 * four different task_ids at identical timestamps. Filtering only by step name would let a later
 * round of a NEW task silently pick up an unrelated task's score, with no error surfaced anywhere.
 */
export function mostRecentScore({ stepHistory, step, taskId }) {
  const match = [...(stepHistory ?? [])].reverse().find(
    (h) => h.step === step && (h.task_id ?? null) === (taskId ?? null) && typeof h.scores?.overall === "number",
  );
  return match?.scores?.overall;
}

export function shouldSpawnDual({ round, prevScore, threshold, config }) {
  if (!Number.isFinite(round) || round < 1) {
    return { dual: false, why: `invalid round (${JSON.stringify(round)})` };
  }
  if (round === 1) return { dual: true, why: "round 1 — defect set is largest" };

  const within = config?.reviewers?.dual_within_of_threshold ?? 1.0;
  if (
    typeof prevScore !== "number" || !Number.isFinite(prevScore) ||
    typeof threshold !== "number" || !Number.isFinite(threshold)
  ) {
    return { dual: false, why: "no previous score to compare against — not round 1, defaulting to single" };
  }
  const spread = Math.abs(prevScore - threshold);
  const boundary = spread <= within;
  return {
    dual: boundary,
    why: boundary
      ? `boundary round: |${prevScore} - ${threshold}| = ${spread} <= ${within}`
      : `mid-band: |${prevScore} - ${threshold}| = ${spread} > ${within} — cap-dominated, a second sample changes nothing`,
  };
}

export const REVIEW_WEIGHTS = { security: 30, code_quality: 30, architecture: 25, documentation: 15 };

/**
 * Every finding a review reported, flattened, whatever shape it arrived in.
 *
 * Liberal on input for the same reason hasCriticalSecurity is: two agent definitions and several
 * hand-written transcripts disagree about nesting, and a merge that understands one shape would
 * silently drop the other reviewer's findings — which is exactly the failure the second reviewer was
 * added to prevent.
 */
export function collectFindings(scores) {
  const out = [];
  const push = (f, inheritedCategory) => {
    if (!f) return;
    if (typeof f === "string") {
      out.push({ file: "", pattern: f, severity: "", category: inheritedCategory ?? "" });
      return;
    }
    out.push({
      file: String(f.file ?? f.path ?? f.at ?? ""),
      pattern: String(f.pattern ?? f.issue ?? f.note ?? f.title ?? f.description ?? ""),
      severity: String(f.severity ?? ""),
      category: String(f.category ?? f.area ?? inheritedCategory ?? ""),
    });
  };
  for (const key of ["issues", "findings", "action_required"]) {
    if (Array.isArray(scores?.[key])) for (const f of scores[key]) push(f);
  }
  const cats = scores?.categories;
  if (cats && typeof cats === "object") {
    for (const [name, cat] of Object.entries(cats)) {
      for (const key of ["issues", "findings"]) {
        if (Array.isArray(cat?.[key])) for (const f of cat[key]) push(f, name);
      }
    }
  }
  return out;
}

const severityRank = (sev) => {
  const s = String(sev ?? "").trim().toUpperCase();
  if (s === "CRITICAL") return 3;
  if (s === "MAJOR") return 2;
  if (s === "MINOR") return 1;
  return 0;
};

/**
 * Merge two independent reviews of the same diff.
 *
 * WHAT THIS IS FOR, and what it is NOT for. Two reviewers do NOT make a 9.5 gate stable: averaging
 * two samples of the same prompt cuts the standard deviation by only about 1/sqrt(2), so against the
 * measured 1.5-point dimension spread the residual is still roughly 1.06. What they buy is the UNION
 * of defects in one round instead of across two. That is the whole case for the change, and stability
 * is not part of it.
 *
 * MEAN-OF-OVERALLS ALONE WOULD BE A DEFECT-LAUNDERING MACHINE. `overall` is a step function of the
 * worst severity found: any CRITICAL caps it at 4, any MAJOR at 6. So averaging a clean 9.6 with a
 * 6.0 that carries one real MAJOR yields 7.8 — which is still FIX at a 9.5 bar today, and becomes a
 * pass the moment anyone moves a threshold. Instead: take the cap from the UNION of findings, then
 * take the mean only underneath it. The mean therefore operates only where nothing blocks, which is
 * precisely where noise rather than a defect decides the outcome.
 *
 * MERGED IN CODE, NOT IN THE ORCHESTRATOR'S JUDGEMENT. The orchestrator is the party that wants to
 * advance; asking it to arbitrate two disagreeing reviews is asking the interested party to rule.
 *
 * VERDICT (enforce_order only, `carryVerdict`): PASS only when both reviewers say PASS, FAIL when either
 * says FAIL. A reviewer with no number is absent (the solo path keeps the other's result, e.g. a dead
 * reviewer's `{}`) unless it says FAIL, which still vetoes. `carryVerdict` defaults to false, the legacy
 * (pre-T22) merge: an importer that forgets the option gets the behaviour that changes no legacy decision.
 *
 * @param {object[]} reviews  the two reviewers' score objects (either may be null, {} or verdict-only)
 * @param {{carryVerdict?: boolean}} [opts]  carryVerdict true = the enforce_order merge (verdict carried);
 *   default false = the legacy merge. 3.1.2's mergeReviews took no options and always carried the verdict.
 */
export function mergeReviews(reviews, { carryVerdict = false } = {}) {
  // A review that sent an `overall` it could not make a number of ({overall:"9"}, {overall:null}) did answer: it is
  // present and silent, so under carryVerdict it can never stand in for a PASS (only a review with no number is absent).
  // It is silent only when it also gives no verdict: one that says PASS or FAIL beside an unreadable number has
  // answered, and its own verdict counts (DESIGN fix-23/26: a present reviewer must say PASS itself).
  const list = Array.isArray(reviews) ? reviews : [];
  const hasNumber = (r) => r && typeof r === "object" && typeof r.overall === "number" && Number.isFinite(r.overall);
  const badNumber = (r) => r && typeof r === "object" && "overall" in r && !hasNumber(r);
  const silentNumber = carryVerdict && list.some((r) => badNumber(r) && !saysPass(r) && !saysFail(r));
  const present = list.filter(hasNumber);

  if (present.length === 0) {
    // Same principle as a missing score in decide(): a review that produced nothing has not scored
    // badly, it has not run. Never average against a phantom. A pass/fail step (PHASE_GATE) needs no
    // number, so with carryVerdict verdict-only reviews merge by the same rule as numbered ones: FAIL when
    // either says FAIL, PASS when every reviewer that answered says PASS (one that said nothing is absent).
    // A scored step still reads the missing overall as ERROR in decide(), whatever verdict is carried.
    const answered = list.filter((r) => saysPass(r) || saysFail(r));
    const carried = !carryVerdict || answered.length === 0 ? null
      : answered.some(saysFail) ? { verdict: "FAIL", passed: false, can_proceed: false }
      : silentNumber ? null : { verdict: "PASS" };
    return { ...carried, overall: undefined, reviewers_used: carried ? answered.length : 0, reviewers: [], spread: null, findings: [],
      critical_security: false, cap: null,
      merge_note: carried ? `no reviewer produced a score — merged by verdict only: ${carried.verdict}`
        : carryVerdict && answered.length && silentNumber
          ? "no readable score; a reviewer sent a number the gate cannot read, so it is present and silent: no PASS is carried"
          : "no reviewer produced a score — this is ERROR, not a low score" };
  }

  if (present.length === 1) {
    const only = present[0];
    // T22 C5: a reviewer with a FAIL verdict but no number still vetoes; dropping it would lose the veto.
    const anyFail = carryVerdict && reviews.some(saysFail);
    const soloCap = minCap(capFromFindings(collectFindings(only)), capFromSummary(only));
    // The veto also clears every pass spelling saysPass reads, so the merged object never says yes and no at once
    // (decide's own saysFail check already rules FAIL; this keeps the returned scores self-consistent for any reader).
    // A silent second number removes the pass spellings outright (not set to undefined), so `"verdict" in merged` is false too.
    const base = { ...only };
    if (silentNumber && !anyFail) { delete base.verdict; delete base.passed; delete base.can_proceed; }
    return { ...base, ...(anyFail ? { verdict: "FAIL", passed: false, can_proceed: false } : {}), overall: Math.min(only.overall, soloCap ?? 10), reviewers_used: 1,
      reviewers: [{ overall: only.overall }], spread: null,
      findings: collectFindings(only), critical_security: hasCriticalSecurity(only),
      cap: soloCap,
      // The note names the rule that decided: an unreadable second number removes the PASS, and saying "used as-is"
      // there would leave the agent with an unexplained FIX.
      merge_note: silentNumber && !anyFail
        ? "one reviewer scored; the other sent a number the gate cannot read, so it is present and silent: no PASS is carried"
        : "one reviewer only — used as-is, never averaged against a phantom" };
  }

  const [a, b] = present;
  const findings = unionFindings(collectFindings(a), collectFindings(b));
  // T18: a reviewer may report a blocking severity only in its summary counts (no findings list).
  const cap = minCap(capFromFindings(findings), capFromSummary(a), capFromSummary(b));

  const dims = {};
  for (const d of Object.keys(REVIEW_WEIGHTS)) {
    const av = Number(a?.[d]);
    const bv = Number(b?.[d]);
    const both = [av, bv].filter((v) => Number.isFinite(v));
    if (both.length) dims[d] = Math.round((both.reduce((x, y) => x + y, 0) / both.length) * 100) / 100;
  }

  let weighted = 0;
  let weightUsed = 0;
  for (const [d, w] of Object.entries(REVIEW_WEIGHTS)) {
    if (!Number.isFinite(dims[d])) continue;
    weighted += dims[d] * w;
    weightUsed += w;
  }
  // No per-dimension numbers at all: fall back to the mean of the two composites, which is the only
  // thing actually reported. Still capped below.
  const mean = weightUsed > 0
    ? weighted / weightUsed
    : (a.overall + b.overall) / 2;

  const overall = Math.round(Math.min(mean, cap ?? 10) * 100) / 100;

  // T22 C5: a verdict survives the merge, FAIL if either reviewer says FAIL, else a dual VISUAL_QA
  // round would escape the verdict veto.
  const verdict = saysFail(a) || saysFail(b) ? "FAIL" : saysPass(a) && saysPass(b) ? "PASS" : undefined;

  return {
    ...dims,
    ...(carryVerdict && verdict !== undefined ? { verdict } : {}),
    overall,
    cap,
    critical_security: hasCriticalSecurity(a) || hasCriticalSecurity(b),
    findings,
    reviewers_used: 2,
    reviewers: [{ overall: a.overall }, { overall: b.overall }],
    spread: Math.round(Math.abs(a.overall - b.overall) * 100) / 100,
    merge_note: cap === null
      ? "no blocking severity in the union; composite is the weighted mean of both reviewers"
      : `capped at ${cap} by the UNION of findings and summary counts — one reviewer's blocking finding caps the merged review`,
  };
}

/** 4 if any CRITICAL anywhere, 6 if any MAJOR, else no cap. Same step function the rubric applies. */
export function capFromFindings(findings) {
  let worst = 0;
  for (const f of findings ?? []) worst = Math.max(worst, severityRank(f?.severity));
  if (worst === 3) return 4;
  if (worst === 2) return 6;
  return null;
}

/** T18: the same step function on a review's summary counts ({critical, major}). */
export function capFromSummary(review) {
  const s = review?.summary;
  if (!s || typeof s !== "object") return null;
  if (Number(s.critical) > 0) return 4;
  if (Number(s.major) > 0) return 6;
  return null;
}

const minCap = (...caps) => {
  const set = caps.filter((c) => c !== null);
  return set.length ? Math.min(...set) : null;
};

/**
 * Union of two finding lists, deduped on file + pattern and NEVER on line number.
 *
 * Measured: in the real incident the two reviewers reported the SAME defect at different lines. A
 * line-keyed dedupe would have counted it twice, which inflates nothing important — but it would also
 * have made the two reports look disjoint, hiding the agreement. The kept copy is the one with the
 * higher severity, because a merge must never soften a severity either reviewer assigned.
 */
export function unionFindings(a, b) {
  const key = (f) => `${String(f?.file ?? "").toLowerCase()}:${String(f?.pattern ?? "").toLowerCase().trim()}`;
  const seen = new Map();
  for (const f of [...(a ?? []), ...(b ?? [])]) {
    const k = key(f);
    const prev = seen.get(k);
    if (!prev || severityRank(f?.severity) > severityRank(prev?.severity)) seen.set(k, f);
  }
  return [...seen.values()];
}


/**
 * enforce_order from a loaded config, without exiting: "on" (true), "off" (absent or false) or "err" (any
 * other value: "true", 1, null). The same three answers as _enforce_mode in hooks/dev-pipeline-gate.sh.
 * WHY one reader: enforcedOf and --check-escalation must not disagree on what a non-boolean flag means.
 */
function enforceModeOf(config) {
  const v = config?.enforce_order;
  if (v === true) return "on";
  return v === undefined || v === false ? "off" : "err";
}

/** enforce_order from a loaded config. A non-boolean ("true", 1) is a config error, not "off". */
function enforcedOf(config) {
  const mode = enforceModeOf(config);
  if (mode === "err") {
    console.error(`gate: enforce_order must be true or false in .aid/pipeline/config.json, got ${JSON.stringify(config?.enforce_order)}`);
    process.exit(3);
  }
  return mode === "on";
}

// ── CLI ──
function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}
/**
 * arg() for the flags T22 added (--record, --result, --reason, --task, --session, --before): a value that is
 * itself a flag counts as absent, so `--reason --root X` does not store "--root" as the reason.
 * WHY not in arg(): the flags older than T22 keep their reading (`--round "--2"` is a usage error, exit 3;
 * `--root "--x"` is a path), because behaviour without enforce_order must not change.
 */
function argNoFlag(name) {
  const v = arg(name);
  return typeof v === "string" && v.startsWith("--") ? undefined : v;
}
const has = (name) => process.argv.includes(`--${name}`);

function main() {
  const root = arg("root") ?? process.cwd();

  if (has("check-escalation")) {
    // With enforce_order, agree with the order guard (a non-object file is open). Only a legacy project (no
    // config.json, or the flag absent or false) keeps the pre-T22 answer. A config that cannot be read or
    // carries a non-boolean flag is "err" and read strictly, as the Stop hook's _enforce_mode does (W1-5).
    // This verb only answers the question, so it does not exit 3 on "err" the way enforcedOf does.
    const cfgPath = join(root, ".aid/pipeline/config.json");
    let mode = "off";
    if (existsSync(cfgPath)) {
      try {
        mode = enforceModeOf(JSON.parse(readFileSync(cfgPath, "utf8")));
      } catch {
        mode = "err";
      }
    }
    const e = mode === "off" ? openEscalation(root) : guardEscalation(root);
    if (!e) {
      console.log("gate: no open escalation");
      process.exit(0);
    }
    console.error(`gate: ESCALATION OPEN — ${e.step} ${e.overall ?? "?"} < ${e.threshold ?? "?"}: ${e.why}`);
    process.exit(2);
  }

  // C1: scope-check a brief BEFORE it is frozen. Deliberately its own verb rather than a --step, and
  // deliberately not in STEP_CONFIG: BRIEF_SCOPE is not scored, so it has no counter and no threshold
  // of the usual shape, and decide() correctly returns ERROR for a step it does not judge.
  //
  // Order matters upstream: draft to brief.draft.md, run this, and only on exit 0 write brief.md. The
  // hook records brief.sha256 on first freeze, so a check that ran AFTER the freeze would be demanding
  // edits to an immutable, hash-pinned file.
  if (has("brief-check")) {
    const briefPath = arg("brief-check");
    if (!briefPath) {
      console.error("gate: --brief-check needs a path to the draft brief");
      process.exit(3);
    }
    if (!existsSync(briefPath)) {
      console.error(`gate: no brief at ${briefPath} — nothing to scope-check`);
      process.exit(3);
    }
    const cfgPath = join(root, ".aid/pipeline/config.json");
    if (!existsSync(cfgPath)) {
      console.error(`gate: no config at ${cfgPath}`);
      process.exit(3);
    }
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    if (enforcedOf(cfg)) refuseIfEscalated(root);   // never overwrite an open escalation (e.g. a cost brake)
    const r = checkBriefScope({ text: readFileSync(briefPath, "utf8"), config: cfg });
    console.log(`gate: BRIEF_SCOPE -> ${r.result} (${r.why})`);

    // No `overall` key on purpose: the dashboard's pickScore yields NULL, so a scope row can never be
    // read as a review score. gateKind("BRIEF_SCOPE") is null too, so it renders as an unscored step
    // and needs no dashboard change.
    const scopeScores = { surfaces: r.surfaces, max_surfaces: r.max ?? null, declared: r.declared ?? [] };
    if (!has("dry-run")) recordDecision(root, { step: "BRIEF_SCOPE", decision: r, scores: scopeScores });
    if (r.result === "ESCALATE" && !has("dry-run")) {
      const p = writeEscalation(root, {
        status: "open",
        step: "BRIEF_SCOPE",
        why: r.why,
        surfaces: r.surfaces,
        max_surfaces: r.max,
        declared: r.declared,
        opened_at: new Date().toISOString(),
        how_to_resolve:
          "Decide as the human: split the task into one brief per surface, raise " +
          "thresholds.max_surfaces in .aid/pipeline/config.json, or accept this width. " +
          RESOLVE_CMD +
          "The Stop hook blocks while this is open.",
      });
      console.error(`gate: wrote ${p} — the Stop hook will block until it is resolved.`);
    }
    process.exit(r.exit);
  }

  // C: "should this round spawn one reviewer or two?" — see shouldSpawnDual's own doc comment for
  // why this is arithmetic, not a classifier call. Exit 0 = dual, 1 = single, 3 = usage error — a
  // distinct contract from decide()'s PASS/FIX/ESCALATE/ERROR, so it never gets read as a score gate.
  if (has("should-spawn-dual")) {
    const step = arg("step");
    const spec = STEP_CONFIG[step];
    if (!step || !spec || spec.threshold === null) {
      console.error("gate: --should-spawn-dual needs --step <a scored step: CODE_REVIEW | TEST_REVIEW | VISUAL_QA>");
      process.exit(3);
    }
    const configPath = join(root, ".aid/pipeline/config.json");
    if (!existsSync(configPath)) {
      console.error(`gate: no config at ${configPath}`);
      process.exit(3);
    }
    // Unguarded JSON.parse here would let a corrupt file throw uncaught -> Node's default exit
    // code 1, which THIS verb's own contract reads as "spawn one reviewer" (a normal decision),
    // silently downgrading review rigor on a data-corruption event instead of hitting exit 3 —
    // exactly the failure the --scores/--scores-b parsing below already guards against.
    let config;
    try {
      config = JSON.parse(readFileSync(configPath, "utf8"));
    } catch (err) {
      console.error(`gate: config.json is not valid JSON: ${err.message}`);
      process.exit(3);
    }
    const statePath = join(root, ".aid/pipeline/state.json");
    let state = {};
    if (existsSync(statePath)) {
      try {
        state = JSON.parse(readFileSync(statePath, "utf8"));
      } catch (err) {
        console.error(`gate: state.json is not valid JSON: ${err.message}`);
        process.exit(3);
      }
    }
    const iterationsUsed = Number(iterationsFor(state)?.[spec.counter] ?? 0);
    const roundArg = arg("round");
    // An explicitly-supplied, malformed --round is a usage error, not "invalid round -> spawn
    // one" — those must stay distinguishable so `$?` alone tells a caller which one happened.
    if (roundArg !== undefined && !Number.isFinite(Number(roundArg))) {
      console.error(`gate: --round must be a number (got ${JSON.stringify(roundArg)})`);
      process.exit(3);
    }
    const round = roundArg !== undefined ? Number(roundArg) : iterationsUsed + 1;
    // Explicit --prev-score wins; otherwise the most recently recorded score for this step,
    // scoped to THIS task (see mostRecentScore's own doc comment for why that scoping matters).
    const prevScoreArg = arg("prev-score");
    const prevScore = prevScoreArg !== undefined
      ? Number(prevScoreArg)
      : mostRecentScore({
          stepHistory: state.step_history,
          step,
          taskId: taskOf(state),
        });
    const threshold = config?.thresholds?.[spec.threshold];
    const r = shouldSpawnDual({ round, prevScore, threshold, config });
    console.log(`gate: ${step} round ${round} -> ${r.dual ? "DUAL" : "SINGLE"} (${r.why})`);
    process.exit(r.dual ? 0 : 1);
  }

  if (has("resolve")) resolveEscalation(root, arg("resolve"));

  // T22 C6: read-only. Exit 0 = every step since the last DEVELOP and the brief are in place.
  // T22 C7 (the Stop hook's call): --before <STEP> checks only the steps ahead of STEP;
  // --if-enforced exits 0 when the project config does not set enforce_order (legacy projects);
  // exit 4 = no DEVELOP recorded for this task yet, so there is no work to validate.
  if (has("check-complete")) checkComplete(root);

  if (has("record")) recordStep(root);

  const step = arg("step");
  const rawScores = arg("scores");
  if (!step || !rawScores) {
    console.error("usage: gate.mjs --step CODE_REVIEW --scores '{\"overall\":9.6}' [--root DIR] [--dry-run]");
    process.exit(3);
  }
  let scores;
  try {
    scores = JSON.parse(rawScores);
  } catch (err) {
    console.error(`gate: --scores is not JSON: ${err.message}`);
    process.exit(3);
  }
  // T17-20 (I-23): validated before anything is written; a bad --usage is a usage error.
  const usageArg = parseUsage(arg("usage"));
  if (usageArg.error) {
    console.error(`gate: ${usageArg.error}`);
    process.exit(3);
  }

  const configPath = join(root, ".aid/pipeline/config.json");
  const statePath = join(root, ".aid/pipeline/state.json");
  if (!existsSync(configPath)) {
    console.error(`gate: no config at ${configPath}`);
    process.exit(3);
  }
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (e) {
    // T21b: an uncaught throw exits 1 (= FIX) before any charge: a free loop past the $ brake.
    console.error(`gate: unparsable config at ${configPath}: ${e.message}`);
    process.exit(3);
  }
  // T21 fix-1: an unparsable state.json used to crash here (exit 1 = FIX) before any charge.
  let state = {};
  let stateError = null;
  try {
    state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
  } catch (err) {
    stateError = err;   // legacy: treated as empty, and recordDecision still charges the ledger
    console.error(`gate: state.json is not valid JSON (${err.message})`);
  }
  // T22 C1/C3: refused before anything is charged or written, so a refusal never refreshes state.json.
  const enforced = enforcedOf(config);
  // A state.json that parses but is not an object is as unreadable as one that does not parse.
  if (enforced && !stateError && (!state || typeof state !== "object" || Array.isArray(state))) {
    stateError = new Error("state.json is not an object");
  }
  if (enforced && stateError) {
    // The order check would read an empty history and blame a missing DEVELOP: say the real cause.
    console.error("gate: refused: the step order cannot be checked against an unreadable state.json. Nothing was recorded.");
    process.exit(3);
  }
  if (enforced) {
    refuseIfNotActive(root, state, step);
    refuseIfOutOfOrder(state, step);
  }
  // C5: a second independent review of the same diff. Merged HERE, in code, rather than by the
  // orchestrator: the orchestrator is the party that wants to advance, so asking it to arbitrate two
  // disagreeing reviews is asking the interested party to rule. It must pass both verbatim and must
  // not show one reviewer's output to the other.
  const rawScoresB = arg("scores-b");
  if (rawScoresB !== undefined) {
    let scoresB;
    try {
      scoresB = JSON.parse(rawScoresB);
    } catch (err) {
      console.error(`gate: --scores-b is not JSON: ${err.message}`);
      process.exit(3);
    }
    // T22 C5: the merged verdict exists for enforce_order only (the VISUAL_QA veto is enforced-only, and a
    // carried verdict PASS changed legacy PHASE_GATE decisions, no waiver row). Legacy merges as pre-T22.
    const merged = mergeReviews([scores, scoresB], { carryVerdict: enforced });
    console.log(
      `gate: merged ${merged.reviewers_used} reviewer(s)` +
        (merged.spread === null ? "" : `, spread ${merged.spread}`) +
        ` — ${merged.merge_note}`,
    );
    // Legacy merges carry no verdict, so a dual PHASE_GATE can never pass there (pre-T22 behaviour, kept). Say so,
    // or an agent loops to the re-examine cap on an exit 1 that gives no reason. Output only: the decision is unchanged.
    // Only when the merge did not pass: a lone survivor's own PASS (a dead {} second reviewer) still passes there.
    if (!enforced && step === "PHASE_GATE" && !saysPass(merged)) {
      console.error(
        "gate: without enforce_order a dual PHASE_GATE carries no merged verdict and cannot pass" +
          " - run PHASE_GATE with one reviewer (SKILL.md, changes for projects without enforce_order)",
      );
    }
    scores = merged;
  }
  const counter = STEP_CONFIG[step]?.counter;
  const iterationsUsed = Number(iterationsFor(state)?.[counter] ?? 0);

  let d = decide({ step, scores, config, iterationsUsed });
  // RECORD FIRST, THEN EXIT (2026-09-04). These two lines used to be the other way round, so an
  // ERROR left step_history untouched and a dead or malformed reviewer was invisible in the record:
  // `SELECT count(*) FROM pipeline_steps WHERE result='ERROR'` returned 0 by construction, not by
  // absence of the event. That is why "3 of 4 spawned agents produced nothing this session" could not
  // be counted, and why those rounds were being charged to FIX_CODE instead.
  //
  // recordDecision is already correct for ERROR with no change: result !== "FIX" so no counter
  // increments, and with no `overall` key the dashboard's pickScore yields NULL, so an ERROR row can
  // never pollute a score average.
  const review = STEP_CONFIG[step]
    ? { usage: usageArg.usage, estimated: usageArg.estimated, pricing: pricingFor(config) }
    : null;
  let costBrake = false;
  if (!has("dry-run")) {
    const lim = costLimitsFor(config);
    const recorded = recordDecision(root, { step, decision: d, scores, review, costLimits: lim, enforced });
    if (!recorded) {
      console.error("gate: could not write state.json - no step_history row for this decision; " +
        "the next step will be refused as out of order");
    }
    // T21: the $ brake, in code. total = max(ledger, state.cost), the same total recordDecision used
    // to write ESCALATE into state.json (T21 fix-2); recomputed here so a failed state write still
    // brakes from the ledger. At or over max_per_run_usd the run ESCALATES through the escalation file.
    if (review) {
      const total = Math.max(readLedger(root).estimated_cost_usd, recorded?.cost?.estimated_cost_usd ?? 0);
      const why = costBrakeWhy(total, lim);
      if (why) {
        costBrake = true;
        d = { ...d, braked_result: d.result, result: "ESCALATE", exit: 2, why };
      } else if (total >= lim.warn) {
        console.log(`gate: cost warning: $${total.toFixed(2)} >= warn $${lim.warn} (brake at $${lim.max})`);
      }
    }
    // Enforced, a lost row is never reported as a pass: exit 3 like --record (the ledger is already charged).
    // After the brake, so spend over the limit still opens the escalation that stops the next charge.
    if (!recorded && enforced && !costBrake) process.exit(3);
  } else if (review) {
    // T21 audit: a dry run charges and writes nothing, but must not report PASS past the brake.
    const sc = state?.cost?.estimated_cost_usd;
    const total = Math.max(readLedger(root).estimated_cost_usd, typeof sc === "number" ? sc : 0);
    const why = costBrakeWhy(total, costLimitsFor(config));
    if (why) d = { ...d, result: "ESCALATE", exit: 2, why };
  }
  // T21 fix-2: printed and logged once, after the brake, so every record of one decision agrees.
  console.log(`gate: ${step} → ${d.result} (${d.why})`);
  // Instrument every decision, including ERROR: a gate that could not decide is exactly the event a
  // loops view needs to show, and it is invisible in state.json.
  logLoopEvent({
    loop: 2,
    event: "gate",
    task_id: taskOf(state),
    step,
    result: d.result,
    score: d.overall ?? null,
    threshold: d.threshold ?? null,
    // Same expression recordDecision uses, so the two records of one decision stop disagreeing.
    // Measured before the fix: the event said iteration 1 and the step_history entry said 2 for the
    // same FIX, written 1 ms apart. Historical loop_events rows are 0-based; rows from here on are
    // 1-based and match step_history.
    iteration: (d.iterationsUsed ?? 0) + 1,
    cap: d.cap ?? null,
    problem: d.result === "PASS" ? null : d.why,
  }, root);
  if (d.result === "ERROR") process.exit(3);

  if (d.result === "ESCALATE" && !has("dry-run")) openStepEscalation(root, { step, d, scores, costBrake, enforced });
  process.exit(d.exit);
}

/** The ESCALATION.json for a --step or --record ESCALATE. */
function openStepEscalation(root, { step, d, scores, costBrake = false, enforced = false }) {
  const p = writeEscalation(root, {
    status: "open",
    step,
    result: d.result,
    overall: d.overall ?? null,
    threshold: d.threshold ?? null,
    iterations_used: d.iterationsUsed,
    cap: d.cap,
    why: d.why,
    scores,
    opened_at: new Date().toISOString(),
    ...(costBrake ? { cost_brake: true, braked_result: d.braked_result ?? null } : {}),
    how_to_resolve:
      (costBrake
        ? "Decide as the human: stop here (a note starting with \"abort\" or \"stop\"), or continue with a new budget. " +
          (d.braked_result && d.braked_result !== "PASS"
            ? "This review scored below its threshold: \"accept\" would also skip past it; any other note keeps working with the new budget. "
            : "") +
          "Resolving this cost brake " +
          "resets the running total (cost-ledger.json and state.cost) to $0. The total is cumulative " +
          "across tasks: it resets only here, never when a new task starts. "
        : "Decide as the human: raise the code to clear the threshold, lower the threshold in " +
          ".aid/pipeline/config.json, or accept this result. ") +
      RESOLVE_CMD +
      (enforced
        ? DECISION_KEYWORDS + "Until it is resolved " +
          "the gate refuses every --step and --record, so re-running the review cannot clear it. "
        : "") +
      "The Stop hook blocks while this is open.",
  });
  console.error(`gate: wrote ${p} — the Stop hook will block until it is resolved.`);
}

/**
 * T22: the one status rule, checked before anything is charged or written (enforce_order on).
 * - an open escalation: nothing is recorded until the user decides (exit 2);
 * - an aborted run: nothing but a new DEVELOP, which starts a new run (exit 3).
 * WHY one function: the status was set in several places but guarded in one, so an aborted run could
 * keep recording steps up to CERTIFICATION. Every non-active status is now refused here.
 */
function refuseIfNotActive(root, state, step) {
  refuseIfEscalated(root);
  if (state?.pipeline_status === "aborted" && step !== "DEVELOP") {
    console.error(`gate: the run was aborted by the user — ${step} is refused. Record a new DEVELOP to start a new run. Nothing was recorded.`);
    process.exit(3);
  }
}

/**
 * The escalation enforce_order paths must respect: a non-object file is corrupt and open, as in the Stop
 * hook and the resolve path.
 * @param {string} root project root
 * @returns {object|null}
 */
function guardEscalation(root) {
  return readEscalation(root, true);
}

/** T22 C3: with enforce_order, nothing is recorded while an escalation is open (exit 2, no write). */
function refuseIfEscalated(root) {
  // Every caller of this function is enforce_order only, so the stricter reading changes no legacy path.
  const e = guardEscalation(root);
  if (!e) return;
  console.error(`gate: ESCALATION OPEN on ${e.step ?? "?"} — nothing is recorded until the user decides. ${RESOLVE_CMD}`);
  process.exit(2);
}

/** T22 C1: exit 3 with nothing written when `step` is out of ORDER for this task. */
function refuseIfOutOfOrder(state, step) {
  const why = orderViolation(state, step);
  if (!why) return;
  console.error(`gate: out of order: ${why}. Nothing was recorded.`);
  process.exit(3);
}

/**
 * T22: a skip is decided BEFORE the first attempt, never as a way out of one. After a FAIL/FIX/ESCALATE
 * (or a retry) of VISUAL_QA or E2E_TESTS since the last DEVELOP, SKIPPED is refused (exit 3, nothing
 * written): otherwise a failing suite could be skipped past its cap and the run still certified.
 * @param {object} state  state.json
 * @param {string} step
 * @param {string} result  the --result being recorded
 */
function refuseSkipAfterAttempt(state, step, result) {
  if (result !== "SKIPPED") return;
  const tried = orderWindow(state).find((h) => h.step === step && ATTEMPT_RESULTS.includes(h.result));
  if (!tried) return;
  console.error(`gate: ${step} already ran and got ${tried.result} since the last DEVELOP — it can be fixed or ` +
    "escalated, not skipped. Nothing was recorded.");
  process.exit(3);
}

/** Config and state for --record: either one unreadable is a usage error, never a guess. */
function loadForRecord(root) {
  const configPath = join(root, ".aid/pipeline/config.json");
  const statePath = join(root, ".aid/pipeline/state.json");
  let config;
  let state = {};
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (e) {
    console.error(`gate: no readable config at ${configPath}: ${e.message}`);
    process.exit(3);
  }
  try {
    if (existsSync(statePath)) state = JSON.parse(readFileSync(statePath, "utf8"));
  } catch (e) {
    console.error(`gate: state.json is not valid JSON: ${e.message}`);
    process.exit(3);
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    console.error("gate: state.json is not an object");
    process.exit(3);
  }
  return { config, state };
}

/** The --record arguments, validated: step, result and reason, or exit 3 with nothing read or written. */
function parseRecordArgs() {
  const step = argNoFlag("record");
  // Own keys only: `--record constructor` must get the usage message, not an inherited Object method.
  const allowed = typeof step === "string" && Object.hasOwn(RECORD_RESULTS, step) ? RECORD_RESULTS[step] : undefined;
  if (!allowed) {
    console.error(`gate: --record takes one of ${Object.keys(RECORD_RESULTS).join(", ")} ` +
      "(scored steps go through --step)");
    process.exit(3);
  }
  const result = argNoFlag("result") ?? (allowed.length === 1 && allowed[0] === "DONE" ? "DONE" : undefined);
  if (!allowed.includes(result)) {
    console.error(`gate: --record ${step} takes --result ${allowed.join("|")} (got ${JSON.stringify(result)})`);
    process.exit(3);
  }
  const reason = argNoFlag("reason")?.trim() || null;
  if (result === "SKIPPED" && !reason) {
    console.error(`gate: skipping ${step} needs --reason "<why it does not apply to this task>"`);
    process.exit(3);
  }
  if (result === "ESCALATE" && !reason) {
    console.error(`gate: --record ${step} --result ESCALATE needs --reason "<why the run halted>"`);
    process.exit(3);
  }
  return { step, result, reason };
}

/** A recorded FAIL of TDD/API_TESTS/E2E_TESTS: decide()'s cap rule, FAIL while rounds remain, then ESCALATE. */
function failCapDecision(step, config, state) {
  const counter = FAIL_COUNTER[step];
  const cap = config?.max_iterations?.[counter];
  if (!Number.isFinite(cap)) {
    console.error(`gate: config.max_iterations.${counter} is missing`);
    process.exit(3);
  }
  const used = Number(iterationsFor(state)[counter] ?? 0);
  return used >= cap
    ? { result: "ESCALATE", exit: 2, cap, iterationsUsed: used,
      why: `${step} failed after ${used} of ${cap} fix cycle(s) — iterations exhausted, this is NOT a pass` }
    : { result: "FAIL", exit: 1, cap, iterationsUsed: used, why: `${step} failed; ${cap - used} fix cycle(s) left` };
}

/**
 * A recorded AR_ACCEPTANCE GAP: GAP while acceptance rounds remain, ESCALATE once
 * config.autoresearch.ar_acceptance.max_acceptance_rounds GAPs are spent (the project config, else
 * config.default.json's value: the cap is never "missing" for a project that predates the key).
 */
function gapCapDecision(step, config, state, reason) {
  const counter = GAP_COUNTER[step];
  let cap = config?.autoresearch?.ar_acceptance?.max_acceptance_rounds;
  if (!Number.isFinite(cap)) {
    try {
      cap = JSON.parse(readFileSync(join(dirname(GATE_PATH), "config.default.json"), "utf8"))
        ?.autoresearch?.ar_acceptance?.max_acceptance_rounds;
    } catch {
      cap = undefined;
    }
  }
  if (!Number.isFinite(cap)) {
    console.error("gate: autoresearch.ar_acceptance.max_acceptance_rounds is missing");
    process.exit(3);
  }
  const used = Number(iterationsFor(state)[counter] ?? 0);
  const note = reason ? `: ${reason}` : "";
  return used >= cap
    ? { result: "ESCALATE", exit: 2, cap, iterationsUsed: used,
      why: `${step} still has gaps after ${used} of ${cap} acceptance round(s)${note} — rounds exhausted, this is NOT a pass` }
    : { result: "GAP", exit: 1, cap, iterationsUsed: used, why: `${step} GAP${note}; ${cap - used} acceptance round(s) left` };
}

/**
 * `--task <id> [--session <sid>]` on --record DEVELOP, validated; null when no --task was given.
 * The id becomes a path segment (.aid/pipeline/<id>/brief.md), so it must be a plain name.
 * @param {string} step
 * @returns {{task: string, session: string|null}|null}
 */
function parseTaskStart(step) {
  if (!has("task") && !has("session")) return null;
  const task = argNoFlag("task");
  if (step !== "DEVELOP" || !task) {
    console.error("gate: --task <id> [--session <sid>] go only with --record DEVELOP (they start a task)");
    process.exit(3);
  }
  const session = argNoFlag("session") ?? null;
  for (const [flag, v] of [["--task", task], ["--session", session]]) {
    if (v != null && !PLAIN_NAME.test(v)) {
      console.error(`gate: ${flag} must be a plain name (letters, digits, . _ -), got ${JSON.stringify(v)}`);
      process.exit(3);
    }
  }
  return { task, session };
}

/**
 * Starting another task while the current one is running and unfinished: name what the old task never
 * recorded, so the switch is visible (the start still goes ahead, the user may have rescoped).
 * @returns {string|undefined} the warning; recordStep prints it to stdout (which the agent reads) only
 *   after the start is written, so a refused, failed or dry-run switch announces nothing.
 */
function taskSwitchWarning(root, state, start, enforced) {
  if (!enforced || !start || !taskOf(state) || start.task === taskOf(state)) return;
  if (state.pipeline_status !== "running") return;
  const missing = incompleteItems(root, state, ORDER.length).filter((m) => ORDER.includes(m));
  if (missing.length && orderWindow(state).length) {
    return `gate: WARNING: task ${taskOf(state)} is left unfinished (missing ${missing.join(", ")}); starting ${start.task}.`;
  }
}

/** The decision a --record row carries: the cap rules for FAIL and GAP, else the result as given. */
function decisionFor(step, result, config, state, reason) {
  if (result === "FAIL" && FAIL_COUNTER[step]) return failCapDecision(step, config, state);
  if (result === "GAP" && GAP_COUNTER[step]) return gapCapDecision(step, config, state, reason);
  const exit = result === "ESCALATE" ? 2 : 0;
  return { result, exit, why: `${step} ${result}${reason ? `: ${reason}` : ""}` };
}

/** `--record <STEP> [--result R] [--reason TEXT]`: the unscored steps, written only by the gate. */
function recordStep(root) {
  const { step, result, reason } = parseRecordArgs();
  const start = parseTaskStart(step);
  const { config, state } = loadForRecord(root);
  const enforced = enforcedOf(config);
  if (step === "DEVELOP" && !taskOf(state) && !start) {
    console.error("gate: --record DEVELOP needs a task: pass --task <id> (or current_task_id in state.json); " +
      "every order check and the brief path depend on it");
    process.exit(3);
  }
  if (enforced) {
    refuseIfNotActive(root, state, step);
    refuseIfOutOfOrder(state, step);
    refuseSkipAfterAttempt(state, step, result);
  }
  if (step === "CERTIFICATION") {
    const missing = incompleteItems(root, state, ORDER.length - 1);
    if (missing.length) {
      console.error(`gate: CERTIFICATION refused, the run is incomplete: missing ${missing.join(", ")}`);
      process.exit(3);
    }
  }
  const switchWarning = taskSwitchWarning(root, state, start, enforced); // printed only once the start is written
  const d = decisionFor(step, result, config, state, reason);
  if (!has("dry-run")) {
    if (!recordDecision(root, { step, decision: d, scores: {}, enforced, reason, start })) {
      console.error("gate: could not write state.json — nothing was recorded");
      process.exit(3);
    }
    if (switchWarning) console.log(switchWarning);
    if (d.result === "ESCALATE") openStepEscalation(root, { step, d, scores: {}, enforced });
  }
  console.log(`gate: ${step} → ${d.result} (${d.why})`);
  process.exit(d.exit);
}

/**
 * `--check-complete [--before STEP] [--if-enforced]`, read-only (T22 C6/C7).
 * Exit 0 = every step since the last DEVELOP (up to STEP) and the brief are in place; 1 = something is
 * missing; 3 = bad argument or unreadable file; 4 = no DEVELOP recorded for this task yet. --if-enforced
 * exits 0 when the project config does not set enforce_order (legacy projects).
 */
function checkComplete(root) {
  let upTo = ORDER.length;
  if (has("before")) {
    const i = ORDER.indexOf(argNoFlag("before"));
    if (i < 1) {
      console.error(`gate: --before takes a step of ${ORDER.slice(1).join(", ")} (got ${JSON.stringify(argNoFlag("before"))})`);
      process.exit(3);
    }
    upTo = i;
  }
  if (has("if-enforced")) {
    const cp = join(root, ".aid/pipeline/config.json");
    let config = {};
    try {
      if (existsSync(cp)) config = JSON.parse(readFileSync(cp, "utf8"));
    } catch (err) {
      console.error(`gate: unparsable config at ${cp}: ${err.message}`);
      process.exit(3);
    }
    if (!enforcedOf(config)) {
      console.log("gate: enforce_order is off for this project — step order not checked");
      process.exit(0);
    }
  }
  let state = {};
  try {
    const sp = join(root, ".aid/pipeline/state.json");
    if (existsSync(sp)) state = JSON.parse(readFileSync(sp, "utf8"));
  } catch (err) {
    console.error(`gate: state.json is not valid JSON: ${err.message}`);
    process.exit(3);
  }
  // Valid JSON that is not an object (null, [], "x") is corrupt too: read as "no DEVELOP" it exited 4 and
  // the Stop hook let the turn end. Fail closed like the parse error above (loadForRecord does the same).
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    console.error("gate: state.json is not an object");
    process.exit(3);
  }
  const missing = incompleteItems(root, state, upTo);
  if (missing[0] === "DEVELOP") {
    console.log(`gate: no DEVELOP recorded for task ${taskOf(state)} yet — nothing to validate`);
    process.exit(4);
  }
  if (!missing.length) {
    console.log(`gate: complete — every step of task ${taskOf(state)} is recorded`);
    process.exit(0);
  }
  console.error(`gate: incomplete for task ${taskOf(state)}: missing ${missing.join(", ")}`);
  process.exit(1);
}

/**
 * What the user's note decides, pure (T22). "abort ..." or "stop ..." -> RESOLVED_ABORT; "accept ..." or a cost brake
 * on a passing review -> RESOLVED_ACCEPT; anything else -> RESOLVED_RETRY (a cost brake keeps its counter).
 * Abort is tested first: an explicit stop wins over the cost brake's implicit accept.
 */
export function classifyResolve(how, e) {
  const costBrake = e?.cost_brake === true;
  if (/^\s*(abort(ed)?|stop(ped)?)(?=$|[\s:,.!])/i.test(how)) return { result: "RESOLVED_ABORT", why: `the user aborted: ${how}` };
  if (/^\s*accept(ed)?(?=$|[\s:,.!])/i.test(how) || (costBrake && e.braked_result === "PASS")) {
    return { result: "RESOLVED_ACCEPT", why: `the user accepted: ${how}` };
  }
  return { result: "RESOLVED_RETRY", keep_counter: costBrake, why: `the user chose to keep working: ${how}` };
}

/** True when the last gate row for `step` already records this exact decision (a repeated resolve). */
function alreadyRecorded(root, step, decision) {
  try {
    const s = JSON.parse(readFileSync(join(root, ".aid/pipeline/state.json"), "utf8"));
    const rows = (s?.step_history ?? []).filter((h) => h?.recorded_by === "gate.mjs" && h.step === step);
    const last = rows.at(-1);
    return !!last && last.result === decision.result && last.note === `gate.mjs: ${decision.why}`;
  } catch {
    // WHY: an unreadable state.json means "not recorded yet"; recordDecision then fails loudly on the same
    // file and the escalation stays open, so nothing is lost by not logging here.
    return false;
  }
}

/** After closing a corrupt escalation: an "escalated" status with nothing open goes back to running. */
function unstickEscalated(root) {
  const sp = join(root, ".aid/pipeline/state.json");
  try {
    const s = JSON.parse(readFileSync(sp, "utf8"));
    if (s?.pipeline_status !== "escalated") return;
    s.pipeline_status = "running";
    s.last_updated = new Date().toISOString();
    writeFileSync(sp, `${JSON.stringify(s, null, 2)}\n`);
  } catch (err) {
    console.error(`gate: could not reset the escalated status in state.json (${err.message})`);
  }
}

/**
 * The USER's decision on an open escalation (`--resolve "<note>"`, run as a `!` line; an agent never runs it).
 * Note starting with "abort" -> RESOLVED_ABORT (status aborted); "accept" (or a cost brake on a passing
 * review) -> RESOLVED_ACCEPT (the chain continues past the step); anything else -> RESOLVED_RETRY (fresh
 * rounds; a cost brake keeps its counter). Rows are written only with enforce_order on, BEFORE the file
 * is marked resolved, so a failed write never reports a decision that was not recorded.
 */
function resolveEscalation(root, how) {
  if (!how) {
    console.error("gate: --resolve needs a reason (what changed, or why it is accepted)");
    process.exit(3);
  }
  const p = escalationPath(root);
  if (!existsSync(p)) {
    console.error("gate: nothing to resolve");
    process.exit(3);
  }
  let e;
  try {
    e = JSON.parse(readFileSync(p, "utf8"));
    // Valid JSON that is not an object (null, [], "x") is corrupt too: the Stop hook blocks on it and
    // names this command as the way out, so it must close here rather than crash or say "nothing open".
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error("not a JSON object");
  } catch (err) {
    // A corrupt file counts as OPEN (fail closed) in the Stop hook and, with enforce_order, in the order
    // guard (openEscalation reads a non-object as closed: pre-T22), so this is the user's only way out:
    // close it, record no step row (there is no step to attach the decision to).
    writeEscalation(root, { status: "resolved", corrupt: true, resolved_how: how, resolved_at: new Date().toISOString() });
    unstickEscalated(root);
    console.log(`gate: escalation file was unreadable (${err.message}); closed it, no step row recorded`);
    process.exit(0);
  }
  if (e.status !== "open") {
    console.error(`gate: nothing open to resolve (the escalation is already ${JSON.stringify(e.status)})`);
    process.exit(3);
  }
  let cfg = null;
  try {
    cfg = JSON.parse(readFileSync(join(root, ".aid/pipeline/config.json"), "utf8"));
  } catch (err) {
    // Resolving without the config would close the escalation but record no row, leaving state.json
    // "escalated" and the Stop hook's order check off for this run. Fix the config, then decide.
    console.error(`gate: config unreadable (${err.message}): fix .aid/pipeline/config.json, then resolve again. Still open.`);
    process.exit(3);
  }
  if (enforcedOf(cfg) && typeof e.step === "string" && e.step !== "?") {
    const decision = classifyResolve(how, e);
    // A repeat after a failed file close must not add a second row for the same decision.
    if (!alreadyRecorded(root, e.step, decision) && !recordDecision(root, { step: e.step, decision, scores: {}, enforced: true })) {
      console.error("gate: could not write state.json — the escalation is still open, nothing was recorded");
      process.exit(3);
    }
  }
  if (e.cost_brake === true) resetCost(root);
  writeEscalation(root, { ...e, status: "resolved", resolved_how: how, resolved_at: new Date().toISOString() });
  console.log("gate: escalation resolved");
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("gate.mjs")) {
  // An uncaught throw would exit 1, which callers read as FIX / "steps missing". A crash is exit 3.
  try {
    main();
  } catch (err) {
    // The message only: this text can reach the agent through the Stop hook; the stack stays local.
    console.error(`gate: internal error: ${err?.message ?? err}`);
    if (process.env.AID_GATE_DEBUG) console.error(err?.stack);
    process.exit(3);
  }
}
