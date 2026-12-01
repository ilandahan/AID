#!/usr/bin/env bash
# ─────────────────────────────────────────────────
# plan-execution-pipeline.sh  (ships with AID; registered by the plugin — PostToolUse on ExitPlanMode)
# @file hooks/plan-execution-pipeline.sh
# @description PostToolUse(ExitPlanMode) hook: tells the agent to freeze the task brief and start the
#   pipeline through gate.mjs when an approved implementation plan begins.
# @related skills/pipeline-orchestrator/gate.mjs (--record DEVELOP --task, the command this prompt hands out)
# @related hooks/dev-pipeline-gate.sh (the Stop hook that checks the run this prompt starts)
#
# WHY: the AID pipeline (DEVELOP → CODE_REVIEW → AR_DESIGN → TDD → AR_FUNCTION →
# VISUAL_QA → TEST_REVIEW → PHASE_GATE → AR_ACCEPTANCE → API_TESTS → E2E_TESTS →
# CERTIFICATION) used to start ONLY when the
# user typed /pipeline. The owner wants it to ALSO run automatically every time a
# plan is executed. ExitPlanMode (plan approved → implementation begins) is the
# deterministic signal, and it fires while the original request + WHY + the approved
# plan are still in context — the correct moment to FREEZE THE TASK BRIEF.
#
# Behaviour on ExitPlanMode:
#   0. Bypass if SKIP_PIPELINE_GATE=1 (same switch as dev-pipeline-gate.sh).
#   1. AID project (has .aid/) → inject an instruction: initialize the pipeline,
#      freeze .aid/pipeline/<task>/brief.md from the verbatim original request + WHY
#      + the approved plan, then drive ALL implementation through the orchestrator.
#   2. Non-AID project → inject a lighter "review before finishing" instruction.
# The Stop hook (dev-pipeline-gate.sh) remains the turn-end safety net.
#
# Output protocol (PostToolUse): hookSpecificOutput.additionalContext injects the
# instruction into the model's context; systemMessage is shown to the user.
# ─────────────────────────────────────────────────

input=$(cat 2>/dev/null)
# Only act on ExitPlanMode (the settings matcher should already scope this, but guard).
case "$input" in *'"ExitPlanMode"'*) ;; *) exit 0 ;; esac

# Bypass switch — but NOT silently. On an ExitPlanMode we would otherwise act on, announce the
# skip so a stale SKIP_PIPELINE_GATE env var can't quietly disable brief-freeze + pipeline init
# on a later implementation plan. (Static message, no control chars — safe to emit literally.)
if [ "${SKIP_PIPELINE_GATE:-}" = "1" ]; then
  printf '%s\n' '{"systemMessage":"plan-execution-pipeline: SKIP_PIPELINE_GATE=1 set - pipeline gate bypassed; brief.md NOT frozen and pipeline NOT initialized. Unset SKIP_PIPELINE_GATE to re-enable."}'
  exit 0
fi

# ── Payload extraction: ONE node process, UTF-8 in and UTF-8 out ─────────────────────────────────
# WHY NODE AND NOT PYTHON (changed 2026-08-05 after this hook was found to have saved 0 plans across
# 34 approvals): python on Windows picks its stdio codec from the LOCALE, so the previous version was
# broken in two different ways at once and neither one raised.
#   * With python on PATH: stdin arrived as UTF-8 and was decoded as cp1252, then re-encoded as UTF-8.
#     Measured — "→" (E2 86 92) came out as "â†’" (C3 A2 E2 80 A0 ...). No exception, exit 0, and the
#     plan was POSTed and stored CORRUPTED, along with the copy injected into the model's context.
#   * Without python on PATH: the extraction produced an empty string, the `-n` guard below skipped
#     the POST entirely, and the hook fell through to its mtime guess. This is what production was
#     doing — 25 successful fires, 0 saved plans.
# Node reads and writes UTF-8 regardless of locale, and it is guaranteed present wherever Claude Code
# runs. jq is gone too: the jq on PATH here is a broken npm shim that prints a node stack trace.
#
# Everything crosses via FILES, never argv: MSYS path-translates argv and turns "C:\a\b" into "C:ab",
# which silently breaks project identity so a prediction can never resolve.
# No predictable fallback dir (A-39): a fixed "${TMPDIR}/cc-plan-hook.$$" name can be pre-created
# or symlinked by another local user. When mktemp -d fails the extraction is skipped and announced.
_hk_fail=""
_hk_dir=$(mktemp -d 2>/dev/null) || _hk_dir=""
[ -n "$_hk_dir" ] && [ -d "$_hk_dir" ] || { _hk_dir=""; _hk_fail="could not create a private temp dir (mktemp -d failed)"; }
if [ -n "$_hk_dir" ] && command -v node >/dev/null 2>&1; then
  # Buffer in, Buffer out. Writes plan.txt, cwd.txt and payload.json — the API body is assembled here
  # so the plan text never has to survive a shell variable round-trip.
  printf '%s' "$input" | node -e '
const fs = require("fs"), path = require("path");
const dir = process.argv[1];
let buf = [];
process.stdin.on("data", (c) => buf.push(c));
process.stdin.on("end", () => {
  let d = {};
  try { d = JSON.parse(Buffer.concat(buf).toString("utf8")); } catch { /* leave empty */ }
  // Root cause (found 2026-08-09 via a live captured payload, session 68f877a4): the ExitPlanMode
  // tool description says it does NOT take the plan content as a parameter -- it reads the plan
  // from the file it wrote -- so a live-captured real hook invocation had tool_input: {} and the
  // plan under tool_response.plan / tool_response.filePath. tool_response is read FIRST for that
  // reason. tool_input is read as a fallback, not removed: the transcript logs under
  // ~/.claude/projects/**/*.jsonl show the ExitPlanMode tool_use block input field populated with
  // plan/planFilePath in every recorded call, which may be a display-layer reconstruction rather
  // than the literal hook payload, or may reflect a shape this hook has not yet been captured
  // receiving live. Reading both, tool_response first, means the fix does not depend on which
  // theory is correct.
  const tr = d.tool_response || {};
  const ti = d.tool_input || {};
  const plan = typeof tr.plan === "string" && tr.plan ? tr.plan : typeof ti.plan === "string" ? ti.plan : "";
  fs.writeFileSync(path.join(dir, "plan.txt"), plan, "utf8");
  fs.writeFileSync(path.join(dir, "cwd.txt"), d.cwd || "", "utf8");
  fs.writeFileSync(path.join(dir, "payload.json"), JSON.stringify({
    content: plan,
    project: d.cwd || "",
    session_id: d.session_id || "",
    // filePath is the MUTABLE origin of the plan (tool_response first, same reasoning as plan above).
    source_path: typeof tr.filePath === "string" && tr.filePath ? tr.filePath : typeof ti.planFilePath === "string" ? ti.planFilePath : "",
    // Provenance, recorded rather than inferred: this is how "has the hook ever actually saved a plan"
    // becomes a query instead of a guess. The store once held two rows believed to be hook output that
    // were manual API calls, and the hook had in fact never produced one.
    written_by: "exitplanmode-hook",
  }), "utf8");
});' "$_hk_dir" 2>/dev/null
fi
# `cat`, not $(node ...): command substitution is byte-transparent in bash, but only if the bytes get
# there via a file. Reading them back here keeps the plan exact.
plan_text=""
cwd=""
if [ -n "$_hk_dir" ]; then
  [ -f "$_hk_dir/plan.txt" ] && plan_text=$(cat "$_hk_dir/plan.txt")
  [ -f "$_hk_dir/cwd.txt" ] && cwd=$(cat "$_hk_dir/cwd.txt")
  [ -f "$_hk_dir/payload.json" ] || _hk_fail="could not read the ExitPlanMode payload (node unavailable or payload unparseable)"
fi
# An EMPTY plan is the same outcome as a failed parse — no snapshot happens — and it must announce
# itself for exactly the reason this rewrite exists. The node step falls back to `{}` on malformed
# JSON, which yields an empty plan and would otherwise skip the POST in total silence: the original
# defect wearing new clothes.
if [ -z "$plan_text" ] && [ -z "$_hk_fail" ]; then
  _hk_fail="the ExitPlanMode payload carried no plan text"
fi
ROOT="${cwd:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"

# Claim the session's Loop 1 kickoff. loop1-implicit-kickoff.sh (UserPromptSubmit) starts the same
# loop for implementation prompts that never went through plan mode, and both write this marker — so
# whichever entrance fires first wins and an approved plan cannot start the pipeline twice. Plan
# approval is the MORE specific signal, but it necessarily arrives second (the prompt came first), so
# it claims the marker here rather than checking it.
_l1_home="${USERPROFILE:-$HOME}"
_l1_sid=$(printf '%s' "$input" | node -e 'let b=[];process.stdin.on("data",c=>b.push(c));process.stdin.on("end",()=>{try{process.stdout.write(String(JSON.parse(Buffer.concat(b).toString("utf8")).session_id||""))}catch{}})' 2>/dev/null)
# The session id becomes a FILE NAME (A-36): "../../x" would write outside the marker folder. Only a
# plain name is used; anything else gets no marker and no session_id in the instruction below.
if ! [[ "$_l1_sid" =~ ^[A-Za-z0-9_.-]{1,128}$ ]] || [ "$_l1_sid" = "." ] || [ "$_l1_sid" = ".." ]; then
  _l1_sid=""
fi
if [ -n "$_l1_home" ] && [ -n "$_l1_sid" ]; then
  mkdir -p "$_l1_home/.claude/.loop1-kickoff" 2>/dev/null && : > "$_l1_home/.claude/.loop1-kickoff/$_l1_sid" 2>/dev/null
fi

# JSON-encode helper. Node for the same reason as above; the sed fallback is kept for the case where
# node is genuinely absent, since emitting invalid JSON would make the hook's whole reply be dropped.
json_enc() { node -e 'let b=[];process.stdin.on("data",c=>b.push(c));process.stdin.on("end",()=>process.stdout.write(Buffer.from(JSON.stringify(Buffer.concat(b).toString("utf8")),"utf8")))' 2>/dev/null \
  || { printf '"'; sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\t\n\r' '   ' | tr -d '\000-\010\013\014\016-\037'; printf '"'; }; }
plan_line=""
if [ -n "$plan_text" ]; then
  plan_line="The approved plan (verbatim, from the ExitPlanMode payload - use it as the DEVELOP plan in the brief):
<<<APPROVED_PLAN
${plan_text}
APPROVED_PLAN
"
else
  # FALLBACK ONLY — the payload had no plan text. Guessing by newest mtime is
  # unreliable (shared plans dir, many stale plans), so flag it as best-effort and
  # tell the model to defer to the approved plan already in its context.
  plan_file=$(ls -t "$HOME/.claude/plans"/*.md 2>/dev/null | head -1)
  [ -n "$plan_file" ] && plan_line="Best-effort plan-file guess: $plan_file (newest by mtime - NOT confirmed to be the plan you just approved). If this isn't the plan you just approved, IGNORE it and use the approved plan from your context. "
fi

# Announce a payload extraction failure, in BOTH channels: systemMessage so the human sees it, and
# additionalContext so the model knows the brief may be missing the verbatim plan and does not assume
# otherwise.
fail_line=""
if [ -n "$_hk_fail" ]; then
  fail_line="WARNING: the approved plan text could not be extracted - ${_hk_fail}. Proceed with the work; the brief-freeze step below will fall back to the plan already in your context.
"
fi
[ -n "$_hk_dir" ] && rm -rf "$_hk_dir" 2>/dev/null

# The pipeline-orchestrator skill ships INSIDE this plugin (R-03): its files are addressed from this
# script's own location, never from ~/.claude/skills (a folder the plugin does not install, and one
# any other tool can write). Forward-slash absolute path; `pwd -W` gives the Windows form in Git Bash.
_plugin_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && { pwd -W 2>/dev/null || pwd; })
_cfg_default="${_plugin_root}/skills/pipeline-orchestrator/config.default.json"
[ -n "$_plugin_root" ] && [ -f "$_cfg_default" ] || _cfg_default='${CLAUDE_PLUGIN_ROOT}/skills/pipeline-orchestrator/config.default.json'
_sid_field=""
[ -n "$_l1_sid" ] && _sid_field=", session_id=${_l1_sid}"

# The pipeline ships with the AID plugin and runs in EVERY project (D4: documented scope).
# AID (.aid/ + PRD/qa/validators) is an optional enrichment used when present.
if [ -d "$ROOT/.aid" ]; then
  enrich="This project has AID (.aid/ present): the pipeline will use its PRD/specs, .aid/qa/<task>.yaml acceptance criteria, and the phase4/5 validator agents as enrichment when available."
else
  enrich="This project is NOT AID-enabled: the pipeline bootstraps its own .aid/pipeline/config.json from the plugin's default and AR_ACCEPTANCE derives acceptance from the frozen brief. No PRD/AID setup is required."
fi
# T17 I-19 (F4): the plugin's reviewers win. Plugin route (CLAUDE_PLUGIN_ROOT set): aid:<name>.
# Link-project route: the bare name, the only resolution that exists there.
if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ]; then
  spawn_line="Spawn reviewers as aid:<name> (the plugin's agents)."
else
  spawn_line="Spawn reviewers by their bare <name>: this linked project's .claude/agents is AID's linked folder."
fi
# No bypass switch is named in additionalContext (A-28): it is read by the model, and an instruction
# that teaches the agent how to switch the gate off is not a gate. The systemMessage (human) keeps it.
instr="A plan was just approved. The dev pipeline (pipeline-orchestrator + reflection + autoresearch) ships with the AID plugin and is available in this project regardless of AID - BUT it must only drive IMPLEMENTATION plans.
${fail_line}${plan_line}INTENT GATE - do this FIRST, before anything else:
Classify the just-approved plan as either (a) IMPLEMENTATION (it will write/modify/delete code, config, or other project files) or (b) READ-ONLY (research, analysis, investigation, debugging-to-understand, audit, explanation - it produces findings/answers but makes no source changes).
- If READ-ONLY: do NOT initialize or drive the dev pipeline. Do NOT freeze a brief, do NOT create/refresh .aid/pipeline/state.json, do NOT bootstrap config. Stay advisory-only and just carry out the approved plan. (Steps 1-3 below do not apply.)
- If IMPLEMENTATION: proceed with steps 1-3 below BEFORE writing implementation code.
1. INITIALIZE the pipeline (pipeline-orchestrator skill): if .aid/pipeline/config.json is missing, BOOTSTRAP it with the Write tool (read \"${_cfg_default}\" and Write its content to .aid/pipeline/config.json; a Bash cp/redirect to that file is denied, an Edit of an existing one is asked). Never create or edit .aid/pipeline/state.json yourself: the gate creates it if it is missing and writes every field of it (step_history rows, counters, current_step, pipeline_status).
2. FREEZE THE TASK BRIEF now, while the original prompt is still in context: write .aid/pipeline/<task_id>/brief.md ONCE (never overwrite) with the VERBATIM original request, the STATED_WHY, and the approved plan above as the DEVELOP plan. Use the verbatim APPROVED_PLAN block when present; if only a best-effort plan-file guess was given, prefer the approved plan from your own context over that file on any mismatch. AR_ACCEPTANCE validates against this; it survives a later compaction. Then, with the brief frozen and BEFORE writing any code, start the task through the gate: node \"${_cfg_default%/config.default.json}/gate.mjs\" --record DEVELOP --task <task_id>${_sid_field:+ --session ${_l1_sid}} so the Stop hook already sees a running task with CODE_REVIEW missing when the first round ends (it sets current_task_id${_sid_field:+, session_id}, status running and fresh counters, and works for a second task in the same project).
3. DRIVE all implementation through the orchestrator: DEVELOP -> CODE_REVIEW -> AR_DESIGN -> TDD -> AR_FUNCTION -> VISUAL_QA -> TEST_REVIEW -> PHASE_GATE -> AR_ACCEPTANCE -> API_TESTS -> E2E_TESTS -> CERTIFICATION. The round caps of the review and fix loops come from max_iterations in .aid/pipeline/config.json; the gate counts the rounds and escalates at the cap. Only VISUAL_QA and E2E_TESTS may be skipped, recorded with the gate's --record <STEP> --result SKIPPED --reason \"<why>\". Record every step through the gate (G = \"${_cfg_default%/config.default.json}/gate.mjs\"): scored steps (CODE_REVIEW, TEST_REVIEW, VISUAL_QA, PHASE_GATE) with node G --step <STEP> --scores '<json>'; every other step with node G --record <STEP> --result <R>. Before CERTIFICATION run node G --check-complete --before CERTIFICATION; node G --record CERTIFICATION --result PASS is the only way the run becomes completed. ${spawn_line} Review criteria and standards come from the plugin; project files may only add criteria, never replace the plugin's agents or criteria. ${enrich} Do not finish the turn until the pipeline is satisfied (the dev-pipeline-gate Stop hook also enforces this)."
msg="plan approved -> classify intent: IMPLEMENTATION plans run the pipeline (freeze brief + DEVELOP->...->CERTIFICATION); read-only/research/analysis plans stay advisory-only. SKIP_PIPELINE_GATE=1 to bypass."
[ -n "$_hk_fail" ] && msg="approved plan text could not be extracted - ${_hk_fail}. Plan execution continues; the brief-freeze step falls back to the plan already in context. ${msg}"

ac=$(printf '%s' "$instr" | json_enc)
sm=$(printf '%s' "$msg"  | json_enc)
printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":%s},"systemMessage":%s}\n' "$ac" "$sm"
exit 0
