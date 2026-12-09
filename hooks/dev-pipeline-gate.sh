#!/usr/bin/env bash
# ─────────────────────────────────────────────────
# dev-pipeline-gate.sh  (ships with AID; registered by the plugin, so it runs in every git repo)
# @file hooks/dev-pipeline-gate.sh
# @description Stop hook: blocks a turn end on an open escalation, a running pipeline task with
#              missing steps, failed language checks, or unvalidated changes.
# @related skills/pipeline-orchestrator/gate.mjs (--check-complete, ESCALATION.json)
#
# WHY: promoted to ~/.claude/hooks from the kuri trial. A Stop hook that makes the
# "don't finish a turn with broken/unvalidated code" loop deterministic instead of
# relying on the agent to remember. Owner chose repo-wide scope.
#
# Behaviour on Stop:
#   0. Bypass if SKIP_PIPELINE_GATE=1, or if this stop was itself triggered by a
#      hook (stop_hook_active) — the loop guard makes every block a ONE-TIME
#      interruption per turn, never an infinite loop.
#   0b. An open .aid/pipeline/ESCALATION.json → BLOCK until the user decides.
#   0c. (T22 C7) enforce_order on and a running pipeline task with a step before API_TESTS
#       missing since the last DEVELOP → BLOCK naming the steps (gate.mjs --check-complete).
#       Stale-run exemptions (here and in the /pipeline freshness loop below) follow _run_stale_why: the pre-T22 session-id rule when
#       enforce_order is off, the own-edits rule otherwise (flag read by _enforce_mode as gate.mjs reads it).
#   1. No changed .ts (vs HEAD + untracked) → allow.
#   2. tsc --noEmit on the changed code (per-function in a monorepo, else a single
#      root pass if a root tsconfig exists). Failures → BLOCK with the errors.
#   3. If the repo has .aid/pipeline/  → enforce the /pipeline freshness loop:
#         source newer than the last /pipeline run → BLOCK asking for /pipeline;
#         otherwise → emit a (non-blocking) commit nudge.
#      If the repo has NO .aid/pipeline/ → one-time generic "validate before
#      finishing" nudge (no /pipeline command exists here to point at).
#
# To narrow this to AID projects only, uncomment the marked line below.
# Output protocol: {"decision":"block","reason":..} blocks; {"systemMessage":..}
# just notifies; empty / exit 0 allows the stop.
# ─────────────────────────────────────────────────

input=$(cat 2>/dev/null)
# This plugin's root, from this script's own location (R-03): the gate.mjs a human is told to run is
# the one that ships next to this hook, never a ~/.claude/skills copy. Captured before any `cd`.
# Forward-slash absolute path; `pwd -W` gives the Windows form under Git Bash.
_plugin_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && { pwd -W 2>/dev/null || pwd; })
GATE_MJS="${_plugin_root}/skills/pipeline-orchestrator/gate.mjs"
[ -n "$_plugin_root" ] && [ -f "$GATE_MJS" ] || GATE_MJS='${CLAUDE_PLUGIN_ROOT}/skills/pipeline-orchestrator/gate.mjs'
# Loop guard. Whitespace is stripped first: this matched the literal
# '"stop_hook_active":true', so any payload serialized WITH a space after the colon
# slipped straight past the guard and the gate could re-block every turn. A loop
# guard must not depend on the sender's JSON formatting.
_sha_probe=$(printf '%s' "$input" | tr -d ' \t\n\r')
case "$_sha_probe" in *'"stop_hook_active":true'*) exit 0 ;; esac
[ "${SKIP_PIPELINE_GATE:-}" = "1" ] && exit 0

# cwd from the payload is the third fallback: outside a git repo `rev-parse` prints nothing, and
# without this the hook exited before doing anything at all in exactly the directories that have no
# other safety net.
#
# CLAUDE_PROJECT_DIR is trusted first but validated: on Windows/git-bash it has been observed
# malformed (an extra drive-letter segment, e.g. "C:\c\..." instead of "C:\..."), which made
# every later `cd`/`npx` call fail with a bogus "Cannot find module tsc" instead of a real type
# error. A path that doesn't exist is never a directory to cd into — fall through instead.
ROOT="${CLAUDE_PROJECT_DIR:-}"
[ -n "$ROOT" ] && [ ! -d "$ROOT" ] && ROOT=""
[ -z "$ROOT" ] && ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
# T17 I-18 (F3): bytes in and out as UTF-8, whatever the console code page (a non-ASCII cwd).
[ -z "$ROOT" ] && ROOT=$(printf '%s' "$input" | python -c 'import json,sys
try: sys.stdout.buffer.write((json.loads(sys.stdin.buffer.read().decode("utf-8-sig")).get("cwd") or "").encode("utf-8"))
except Exception: pass' 2>/dev/null)
[ -n "$ROOT" ] && cd "$ROOT" 2>/dev/null || exit 0

# Is git usable HERE? Not a reason to quit — only a choice of where the changed-file list comes from.
# 877 of this gate's recorded events were "skipped — not a git repo": it ran, found no git, and did
# nothing, in the directories least likely to have any other check. The language checks below never
# needed git, only a list of files.
HAVE_GIT=0
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  HAVE_GIT=1
fi

# ── To restrict the whole gate to AID projects only, uncomment this line: ──
# [ -d "$ROOT/.aid/pipeline" ] || exit 0

# JSON-encode stdin (python preferred; sed fallback). The bytes are decoded as UTF-8 explicitly
# (T16-22): Windows python decodes stdin with the locale codec (cp1252), which turned every
# non-ASCII byte of a file name into mojibake. json.dumps escapes non-ASCII, so the output is ASCII.
json_enc() { python -c 'import json,sys;print(json.dumps(sys.stdin.buffer.read().decode("utf-8","replace")))' 2>/dev/null \
  || { printf '"'; sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\n' ' '; printf '"'; }; }

# Top-level string field $1 of the JSON on stdin (node, else python); prints nothing on any problem.
# A number prints as node's String() does for integers and whole-number floats (1.0 -> "1"); exponent forms
# (1e-7, 1e21) and integers past 2^53 print differently in the two branches, so such ids may not compare alike.
# The fallback stays a bare `python` (not _py): this reader is pre-T22, and switching it would change what a
# legacy project on a node-less python3-only host gets (brief: behaviour unchanged without enforce_order).
_json_str() {
  if command -v node >/dev/null 2>&1; then
    node -e 'let b=[];process.stdin.on("data",c=>b.push(c));process.stdin.on("end",()=>{try{const d=JSON.parse(Buffer.concat(b).toString("utf8"));const v=d&&d[process.argv[1]];if(typeof v==="string")process.stdout.write(v);else if(typeof v==="number"&&Number.isFinite(v))process.stdout.write(String(v))}catch{}})' "$1" 2>/dev/null
  elif command -v python >/dev/null 2>&1; then
    python -c 'import json,sys
try:
    v = json.loads(sys.stdin.buffer.read().decode("utf-8-sig")).get(sys.argv[1])
    import math
    num = isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
    if num and isinstance(v, float) and v.is_integer():
        v = int(v)   # node prints 1.0 as "1"
    sys.stdout.write(v if isinstance(v, str) else (str(v) if num else ""))
except Exception:
    pass' "$1" 2>/dev/null
  fi
}

# The AID project phase (0-5) from .aid/state.json `current_phase` (an integer, or its digit string),
# read as aid_hooks.load_gate_state does. Prints nothing when there is no state, it is unreadable, or
# the phase is missing or out of range. Fed on stdin, never argv (MSYS path translation).
_aid_phase() {
  [ -f ".aid/state.json" ] || return 0
  local out=""
  if command -v node >/dev/null 2>&1; then
    out=$(node -e 'let b=[];process.stdin.on("data",c=>b.push(c));process.stdin.on("end",()=>{try{let t=Buffer.concat(b).toString("utf8");if(t.charCodeAt(0)===0xFEFF)t=t.slice(1);const d=JSON.parse(t);const p=d&&typeof d==="object"&&!Array.isArray(d)?d.current_phase:undefined;const s=typeof p==="number"&&Number.isInteger(p)?String(p):typeof p==="string"?p.trim():"";if(/^[0-5]$/.test(s))process.stdout.write(s)}catch{}})' < ".aid/state.json" 2>/dev/null)
  elif command -v python >/dev/null 2>&1; then
    out=$(python -c 'import json,sys
try:
    d = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))
    p = d.get("current_phase") if isinstance(d, dict) else None
    s = "" if isinstance(p, bool) else (str(p) if isinstance(p, int) else (p.strip() if isinstance(p, str) else ""))
    sys.stdout.write(s if s in ("0","1","2","3","4","5") else "")
except Exception:
    pass' < ".aid/state.json" 2>/dev/null)
  fi
  case "$out" in [0-5]) printf '%s' "$out" ;; esac
}

# enforce_order as gate.mjs reads it (enforcedOf / --if-enforced: existsSync, then JSON.parse of the project
# config.json, no BOM strip, top-level key): "on", "off" (no config.json at all, key absent, or exactly false)
# or "err" (unparsable, non-boolean, a directory or unreadable file). Only "off" is
# legacy; "err" is treated as enforced so a bad config fails closed (waiver W1-5) and gate.mjs reports it.
# With neither node nor python the flag is read by a text match (on only for a literal "enforce_order":true;
# a text match cannot tell nesting, so a nested "enforce_order":true also reads on there: Known limit 15).
# node first (gate.mjs's own parser); without node, python with the same rejections (invalid utf-8 bytes are
# replaced as node does, a BOM is refused, NaN/Infinity raise) so a legacy project on a node-less host keeps
# the pre-T22 rule.
# Computed once per Stop into $enforce_mode (below, before section 0c).
# python if it runs, else python3 (Windows `python` can be the Store stub). Defined before its first user.
# _py_pick sets $PYBIN to that program's name (empty when neither runs), the one copy of the rule: _py calls
# it, and so does _edited_this_session, which needs a program run_bounded can exec, not a shell function.
# Each caller declares PYBIN local, so the answer never outlives the call (no subshell: this runs per Stop).
_py_pick() { if python -c '' >/dev/null 2>&1; then PYBIN=python; elif python3 -c '' >/dev/null 2>&1; then PYBIN=python3; else PYBIN=""; fi; }
_py() { local PYBIN; _py_pick; "${PYBIN:-python3}" "$@"; }
_enforce_mode() {
  local cfg="$ROOT/.aid/pipeline/config.json" m=""
  if [ ! -e "$cfg" ]; then m=off
  elif command -v node >/dev/null 2>&1; then
    m=$(node -e 'let b=[];process.stdin.on("data",c=>b.push(c));process.stdin.on("end",()=>{let m="err";try{const v=JSON.parse(Buffer.concat(b).toString("utf8"))?.enforce_order;m=v===true?"on":(v===undefined||v===false)?"off":"err"}catch{}process.stdout.write(m)})' < "$cfg" 2>/dev/null)
  elif ! _py -c '' >/dev/null 2>&1; then
    # Neither node nor a working python: a text match, as _esc_status does, so a legacy project stays silent
    # as before T22. The order check cannot run on this host anyway (gate.mjs needs node); a bad config reads "off".
    if tr -d ' \t\r\n' < "$cfg" 2>/dev/null | grep -q '"enforce_order":true'; then m=on; else m=off; fi
  else
    m=$(_py -c 'import json,sys
def bad(c): raise ValueError(c)
try:
    d = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"), parse_constant=bad)   # node replaces bad bytes too; a BOM still raises
    v = d.get("enforce_order", bad) if isinstance(d, dict) else bad   # bad = key absent (null is not)
    sys.stdout.write("on" if v is True else ("off" if v is bad or v is False else "err"))
except Exception:
    sys.stdout.write("err")' < "$cfg" 2>/dev/null)
  fi
  case "$m" in on|off) printf '%s' "$m" ;; *) printf err ;; esac
}

# Why a "running" run is STALE, or nothing (G5-02). A stale run never blocks a later Stop; the human is
# told instead. $1 = state.json path, $2 = its mtime (epoch seconds, 0 = unknown).
#
# Without enforce_order (legacy, _enforce_mode "off") the pre-T22 rule, unchanged: a run bound to another
# session is stale; so is a run untouched for more than STALE_SECONDS; a run with no session id is checked.
# That rule is kept by the legacy early return in _load_own_edits (see the comment in the body), not
# by a separate branch here.
#
# With enforce_order (or a config gate.mjs cannot read), SKILL.md Known limits 14-15:
#   - another session's run is stale only while THIS session wrote no source outside .aid/ ($own_edits,
#     from _load_own_edits): a session that writes source is doing the task's work (a resume after /clear);
#   - a run with no session id is stale only while this session's writes are KNOWN to be none (readable
#     transcript) and state.json parses with a pipeline_status (a corrupt file also reads as "no id", and
#     must stay checked: gate.mjs fails closed on it);
#   - a Stop payload with no session id gets neither exemption; the 6 h rule applies throughout.
STALE_SECONDS=21600
_run_stale_why() {
  local pay run other="" unbound_ro=""
  pay=$(printf '%s' "$input" | _json_str session_id)
  run=$(_json_str session_id < "$1")
  # One rule for both modes. Legacy gets the pre-T22 answer because _load_own_edits never runs there
  # (it returns early when enforce_mode is off): $own_edits stays empty and $own_edits_unknown
  # stays 1, so another session's run is stale and a run with no session id is checked.
  if [ -n "$pay" ] && [ "$pay" != "$run" ] && [ -z "${own_edits:-}" ]; then
    if [ -n "$run" ]; then other=1
    elif [ -z "${own_edits_unknown:-}" ] && [ -n "$(_json_str pipeline_status < "$1")" ]; then unbound_ro=1
    fi
  fi
  if [ -n "$other" ]; then printf 'it was started by another session'
  elif [ -n "$unbound_ro" ]; then printf 'it is not bound to a session and this session wrote no source'
  elif [ "${2:-0}" -gt 0 ] && [ $(( $(date +%s) - $2 )) -gt "$STALE_SECONDS" ]; then
    printf 'it was last updated more than %s hours ago' "$((STALE_SECONDS / 3600))"
  fi
}

# Block the stop with $1 as the reason. The bypass hint goes to STDERR only (A-28): the reason is
# read by the agent, and a block that teaches the agent how to switch the gate off is not a gate.
# Claude Code shows a hook's stderr to the human (verbose/transcript view), not to the model.
block() {
  printf '{"decision":"block","reason":%s}\n' "$(printf '%s' "$1" | json_enc)"
  echo "dev-pipeline-gate: a human can bypass this gate by starting Claude Code with SKIP_PIPELINE_GATE=1" >&2
  exit 0
}

# Shared time budget for every external check (A-20). The plugin registers this hook with a 120 s
# timeout, and a hook that times out is cancelled with its output discarded, so an unbounded check
# made the gate fail open SILENTLY. Each check now gets only what is left of one budget well under
# that timeout; a check cut off by it is reported as NOT VERIFIED instead of passing.
# DEV_GATE_BUDGET can only LOWER the budget (tests use it); it is clamped to 90.
GATE_BUDGET=90
case "${DEV_GATE_BUDGET:-}" in ''|*[!0-9]*) ;; *) [ "$DEV_GATE_BUDGET" -lt 90 ] && GATE_BUDGET=$DEV_GATE_BUDGET ;; esac
_gate_start=$SECONDS
TIMEOUT_BIN=$(command -v timeout 2>/dev/null || command -v gtimeout 2>/dev/null)
# DEV_GATE_NO_TIMEOUT_BIN forces the pure-bash watchdog below (tests use it to cover stock
# macOS, which has no timeout binary). It cannot unbound a check, only pick the fallback.
[ -n "${DEV_GATE_NO_TIMEOUT_BIN:-}" ] && TIMEOUT_BIN=""
not_verified=""   # checks the budget cut off, e.g. " mypy js"
c7_note=""; c7_missing=""   # section 0c notices; c7_missing = the run's steps are missing (not just stale)
# Run "$@" bounded by the remaining budget. Returns 124 (as timeout does) when cut off or when
# no budget is left. Without a timeout binary a watchdog kills the check's process group
# (set -m gives each background job its own group, so a check's children die with it).
run_bounded() {
  local left=$((GATE_BUDGET - (SECONDS - _gate_start)))
  [ "$left" -gt 0 ] || return 124
  if [ -n "$TIMEOUT_BIN" ]; then "$TIMEOUT_BIN" -k 2 "$left" "$@"; return; fi
  local pid dog rc
  set -m
  "$@" & pid=$!
  ( sleep "$left"; kill -- -"$pid" ) >/dev/null 2>&1 & dog=$!
  set +m
  wait "$pid"; rc=$?
  if kill -0 "$dog" 2>/dev/null; then kill -- -"$dog" 2>/dev/null; return "$rc"; fi
  return 124
}

# starthook-6: SHA-256 of a file (sha256sum preferred, shasum -a 256 fallback).
# Echoes the bare hash, or empty if neither tool exists / file unreadable.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" 2>/dev/null | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1
  fi
}

# ── 0b) An OPEN pipeline escalation blocks the turn. ──
# This is what makes "ESCALATE" mean something. The gate used to be prose in the orchestrator skill,
# and an agent could log a sub-threshold score as PASS — which happened twice in this workspace
# (7.9 and 7.6 against a threshold of 8.0), so the gate silently was not one. gate.mjs now decides in
# code and writes ESCALATION.json; this branch makes the decision reach the HUMAN by refusing to end
# the turn quietly. Checked before the "no changed source" early exit, because an escalation is open
# regardless of whether this particular turn touched code.
# The file is PARSED (node, else python), so a multi-line "status":\n "open" is seen (Fb3); an
# unparseable file fails closed. Only with neither runtime does it fall back to a grep on the
# whitespace-collapsed file, so the block still never depends on a runtime being installed.
# The file is fed on stdin, never argv (MSYS path translation, see plan-execution-pipeline.sh).
ESC="$ROOT/.aid/pipeline/ESCALATION.json"
# T16-21 (E4, I-13): resolving is the USER's decision. The reason hands the user a `!` line (run
# from the Claude Code prompt) and tells the agent to show it, never to run it.
RESOLVE_LINE="  ! node \"$GATE_MJS\" --resolve \"<what was decided>\""
RESOLVE_TELL="The user records the decision by running this line at the Claude Code prompt:
$RESOLVE_LINE
Show this line to the user. Never run it yourself and never resolve the escalation on the user's behalf."
_esc_status() { # prints open | closed | bad
  local out
  if command -v node >/dev/null 2>&1; then
    out=$(node -e 'let b=[];process.stdin.on("data",c=>b.push(c));process.stdin.on("end",()=>{let d;try{d=JSON.parse(Buffer.concat(b).toString("utf8"))}catch{process.stdout.write("bad");return}if(!d||typeof d!=="object"||Array.isArray(d)){process.stdout.write("bad");return}process.stdout.write(d.status==="open"?"open":"closed")})' < "$ESC" 2>/dev/null)
  elif command -v python >/dev/null 2>&1; then
    out=$(python -c 'import json,sys
try:
    d = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))
except Exception:
    print("bad"); raise SystemExit(0)
print("bad" if not isinstance(d, dict) else ("open" if d.get("status") == "open" else "closed"))' < "$ESC" 2>/dev/null)
  else
    if tr -d ' \t\r\n' < "$ESC" 2>/dev/null | grep -q '"status":"open"'; then out=open; else out=closed; fi
  fi
  case "$out" in open|closed) printf '%s' "$out" ;; *) printf 'bad' ;; esac
}
if [ -f "$ESC" ]; then
  esc_state=$(_esc_status)
  if [ "$esc_state" = "bad" ]; then
    block "Stop blocked: $ESC exists but could not be parsed as a JSON object, so the gate cannot tell whether a pipeline escalation is still open (fail closed). Show the file to the user and let them decide. If the escalation is settled, $RESOLVE_TELL"
  fi
  if [ "$esc_state" = "open" ]; then
    esc_why=$(grep -o '"why"[[:space:]]*:[[:space:]]*"[^"]*"' "$ESC" 2>/dev/null | head -1 | sed 's/.*"why"[[:space:]]*:[[:space:]]*"//; s/"$//')
    esc_step=$(grep -o '"step"[[:space:]]*:[[:space:]]*"[^"]*"' "$ESC" 2>/dev/null | head -1 | sed 's/.*"step"[[:space:]]*:[[:space:]]*"//; s/"$//')
    reason="Stop blocked: the pipeline gate ESCALATED and it is UNRESOLVED (step: ${esc_step:-?}). ${esc_why:-below threshold with iterations exhausted}
This is a decision only the user can make. Present it to them and let them choose: (a) keep working to clear the threshold, (b) lower it in .aid/pipeline/config.json, or (c) accept this result. With enforce_order on, the note decides: one starting with \"accept\" continues past the step, one starting with \"abort\" or \"stop\" ends the run, any other note keeps working with fresh rounds. $RESOLVE_TELL"
    block "$reason"
  fi
fi

# Files this SESSION wrote, read out of the transcript Claude Code hands the hook. The changed-file
# source for a directory git cannot describe.
#
# Only Write/Edit/NotebookEdit count — a Read is not a change. Paths are kept only if they still exist
# and sit inside ROOT, so a file created and later deleted, or edited in some other project during the
# same session, cannot reach the compilers. Fails open (prints nothing) on any parse problem: this runs
# on every Stop in every project, so a bad transcript must cost a check, never the turn; the one
# exception is a run with no session id, which unknown writes keep checked (see _run_stale_why). It then
# exits 2 (unreadable payload or transcript) so _load_own_edits can tell "wrote nothing" from "unknown".
# `python` if it RUNS, else `python3` (stock macOS and many Linux hosts have only python3; on Windows
# `python` can be the Store alias stub, found on PATH but exiting 9009). With neither, the call fails
# and this session's writes are unknown.
# $1 = the interpreter to call; default: the program _py_pick names (python if it runs, else python3),
# as a name run_bounded can exec. _all_changed passes bare `python` for a legacy project (no
# enforce_order): before T22 this reader ran bare `python`, so on a python3-only host a legacy project
# git cannot describe had no changed-file list and its Stop passed; that must stay so (brief line 7).
_edited_this_session() {
  # Unless enforce_order is on, this is the 3.1.2 reader: parent transcript only, unbounded. That covers
  # off (legacy) and err (a config the hook cannot judge, whose outcome must not change, brief line 14).
  # With enforce_order on, the subagents' transcripts count too (the reader's --subagents argument), inside
  # the shared time budget (rc 124 = cut off: the writes are unknown, so the run stays checked).
  local py=${1:-} sub="" bound="" PYBIN
  [ "${enforce_mode:-err}" = on ] && { sub=--subagents; bound=run_bounded; }
  if [ -z "$py" ]; then
    _py_pick; py=$PYBIN; [ -n "$py" ] || return 2   # neither runs = unknown (2), as before
  fi
  printf '%s' "$input" | $bound "$py" -c '
import glob, json, os, sys
try:
    d = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))   # T17 I-18
except Exception:
    raise SystemExit(2)
if not isinstance(d, dict):
    raise SystemExit(2)
tp = d.get("transcript_path") or ""
if not tp or not os.path.isfile(tp):
    # Second source for the same file. Claude Code names the transcript after the session id under
    # ~/.claude/projects/<slug>/; deriving the slug from a path is fiddly and gets it wrong on
    # worktrees, so glob for the id instead. Belt and braces: if the payload ever stops carrying
    # transcript_path, this keeps working rather than turning the whole check into a silent no-op.
    sid = d.get("session_id") or ""
    home = os.environ.get("USERPROFILE") or os.environ.get("HOME") or ""
    tp = ""
    if sid and home:
        hits = glob.glob(os.path.join(home, ".claude", "projects", "*", sid + ".jsonl"))
        if hits:
            tp = hits[0]
    if not tp or not os.path.isfile(tp):
        raise SystemExit(2)
root = os.path.abspath(os.getcwd())
out, seen = [], set()
tps = [tp]
if sys.argv[1:] == ["--subagents"]:
    # The tool calls of a Task/Agent subagent are not in the parent transcript: Claude Code writes them to
    # <transcript stem>/subagents/[workflows/<id>/]agent-*.jsonl, a folder named after THIS session id,
    # so they are writes of this session and of no other.
    # glob.escape: a [, * or ? in the home path is part of the name, not a pattern
    tps += sorted(glob.glob(os.path.join(glob.escape(os.path.splitext(tp)[0]), "subagents", "**", "agent-*.jsonl"), recursive=True))
def _lines():
    for i, t in enumerate(tps):
        try:
            fh = open(t, encoding="utf-8", errors="replace")
        except OSError:
            if i == 0:
                raise   # the parent transcript stays strict: unreadable = unknown (exit 2), as in 3.1.2
            continue    # a subagent transcript gone or unreadable (removed between glob and open): skip it
        with fh:
            yield from fh
try:
    for line in _lines():
        if "file_path" not in line and "notebook_path" not in line:
            continue
        try:
            entry = json.loads(line)
        except Exception:
            continue
        content = (entry.get("message") or {}).get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            if block.get("name") not in ("Write", "Edit", "NotebookEdit"):
                continue
            inp = block.get("input") or {}
            p = inp.get("file_path") or inp.get("notebook_path") or ""   # NotebookEdit: notebook_path
            if not p or p in seen:
                continue
            seen.add(p)
            try:
                ap = os.path.abspath(p)
                # normcase: on Windows commonpath keeps the case of the FIRST path, so c: vs C: dropped every file
                nc = os.path.normcase
                if os.path.isfile(ap) and nc(os.path.commonpath([ap, root])) == nc(root):
                    out.append(os.path.relpath(ap, root).replace(chr(92), "/"))
            except Exception:
                continue
except Exception:
    raise SystemExit(2)
sys.stdout.buffer.write(("\n".join(out) + "\n").encode("utf-8") if out else b"")
' $sub 2>/dev/null
}

# This session's own source writes (outside .aid/), parsed from the transcript at most once per Stop.
# Called as a plain statement (never inside $(...)) so $own_edits stays set for every later check.
# CONTRACT: the only writers of $own_edits / $own_edits_unknown are this function and the fail-closed
# initialiser line right below it (own_edits=""; own_edits_unknown=1). The legacy early return here is what
# keeps _run_stale_why on the pre-T22 rule; any other writer must also leave them untouched in legacy mode.
_load_own_edits() {
  [ -n "${own_edits_loaded:-}" ] && return 0
  # Legacy (no enforce_order): never load. $own_edits stays empty and $own_edits_unknown=1, which is what
  # keeps _run_stale_why on the pre-T22 session rule (and skips the transcript scan).
  [ "${enforce_mode:-err}" = off ] && return 0
  local raw rc
  raw=$(_edited_this_session); rc=$?
  # Non-zero = the transcript (or Python) was not readable: this session's writes are UNKNOWN, not none.
  own_edits_unknown=""; [ "$rc" -ne 0 ] && own_edits_unknown=1
  # Cut off by the time budget (enforce_order only): say so, never pass in silence (A-20). With no git the
  # changed-file list comes from this read, so the type, lint and freshness checks had nothing to check.
  # 124 = cut off; 137 = the reader ignored the TERM and `timeout -k 2` had to KILL it. Only the bounded
  # (enforce_order on) read is reported: in err mode the 3.1.2 reader and its output stay as they were.
  if [ "${enforce_mode:-err}" = on ]; then
    case "$rc" in 124|137) not_verified="$not_verified session-writes" ;; esac
  fi
  own_raw=$raw
  own_edits=$(printf '%s\n' "$raw" | grep -vE '^\.aid(/|$)' | grep -v '^$')
  own_edits_loaded=1
}
# Until _load_own_edits has run, this session's writes are unknown (fail closed: a run with no session
# id stays checked even if a later edit calls _run_stale_why before the loader).
own_edits=""; own_edits_unknown=1; own_edits_loaded=""; own_raw=""

# ── 0c) T22 C7: a running pipeline task must not end a turn with steps missing. ──
# The freshness check further down reads only mtimes, so ANY write to state.json (recording DEVELOP
# right after the code) counted as "validated" and the agent could stop after DEVELOP. gate.mjs owns
# the step order; this asks it, read-only, which steps before API_TESTS are missing since the last
# DEVELOP (API_TESTS..CERTIFICATION may run in a later turn). Checked before the "no changed source"
# exit: committed code is still unreviewed code. Only for projects with enforce_order (--if-enforced).
# Not blocked:
#   - no DEVELOP yet (exit 4), unless THIS session wrote source;
#   - paused/escalated/aborted runs, and a "completed" stamped by gate.mjs;
#   - a run of another session, while THIS session wrote no source outside .aid/;
#   - a run with no session id, while THIS session wrote no source AND its writes are known (readable
#     transcript) AND state.json parses with a pipeline_status (a corrupt file is checked and fails closed);
#   - a run untouched for 6 h; and Phase 5 (notify only, D4).
PSTATE="$ROOT/.aid/pipeline/state.json"
enforce_mode=$(_enforce_mode)   # once per Stop: on | off | err
# Loaded once, for both stale checks below (this one and the freshness check), only when a run exists.
# The loader itself does nothing in legacy mode; that early return IS the legacy session rule in _run_stale_why.
[ -f "$PSTATE" ] && _load_own_edits
# Legacy (enforce_mode off) skips this whole section: its order was never checked, gate.mjs --if-enforced
# would only exit 0, and reading the status would spend node start-ups from the shared GATE_BUDGET for
# nothing. "err" still goes to gate.mjs and fails closed (W1-5).
if [ -f "$PSTATE" ] && [ "$enforce_mode" != "off" ] && [ -f "$GATE_MJS" ] && command -v node >/dev/null 2>&1; then
  p_status=$(_json_str pipeline_status < "$PSTATE")
  p_by=$(_json_str completed_by < "$PSTATE")
  # A hand-written "completed" (no completed_by: "gate.mjs") is still a running run. So is "escalated"
  # here: an OPEN escalation already blocked above (0b), so this status has nothing open behind it
  # (pre-T22 prompts told agents to write it themselves).
  # An unreadable state.json (empty status) is checked too: gate.mjs then fails closed (exit 3), where
  # skipping it here would let a corrupt file switch the order check off without a word.
  if [ -z "$p_status" ] || [ "$p_status" = "running" ] || [ "$p_status" = "escalated" ] || \
     { [ "$p_status" = "completed" ] && [ "$p_by" != "gate.mjs" ]; }; then
    p_m=$(stat -c %Y "$PSTATE" 2>/dev/null || echo 0)
    p_stale=$(_run_stale_why "$PSTATE" "$p_m")
    # A stale run is not checked, but never silently: the human hears why.
    [ -n "$p_stale" ] && c7_note="dev-pipeline-gate: a pipeline task is left 'running' but is STALE ($p_stale), so its step order was not checked. Run /pipeline-status to inspect it."
    if [ -z "$p_stale" ]; then
      p_out=$(run_bounded node "$GATE_MJS" --check-complete --before API_TESTS --if-enforced --root "$ROOT" 2>&1)
      p_rc=$?
      # Fail-open on the time budget (rc 124) or an unexpected exit: the stop is allowed, like the other
      # bounded checks in this hook, but reported as NOT VERIFIED, never as a pass (Known limit 4).
      case "$p_rc" in 0|1|3|4) ;; *) not_verified="$not_verified pipeline-order" ;; esac
      if [ "$p_rc" = "1" ] || [ "$p_rc" = "3" ]; then
        if [ "$p_rc" = "1" ]; then
          p_reason="Stop blocked: the pipeline task is not finished. $p_out
Run the missing steps in order and record each one through gate.mjs (--step for the scored reviews, --record for the others). A row written into state.json by hand does not count."
        else
          p_reason="Stop blocked: gate.mjs could not check the pipeline step order (fail closed): $p_out
Show this to the user; the config or state file needs fixing."
        fi
        # Phase 5 is notify-only (D4): the missing steps become a notice, never a block.
        [ "$(_aid_phase)" = "5" ] || block "$p_reason"
        c7_note="dev-pipeline-gate: Phase 5, not blocking. $p_reason"; c7_missing=1
      elif [ "$p_rc" = "4" ]; then
        # Plan C7: a running task with NO DEVELOP recorded, while THIS session wrote source, means the
        # pipeline never started for that code. Only this session's own writes count (never git's view),
        # so a read-only plan or someone else's changes are never blocked.
        # The session id goes into the suggested command: without it the run is left with no session.
        p_sid=$(printf '%s' "$input" | _json_str session_id)
        case "$p_sid" in .*|*[!A-Za-z0-9._-]*) p_sid="" ;; esac   # gate.mjs PLAIN_NAME: characters...
        [ "${#p_sid}" -le 128 ] || p_sid=""                         # ...and its 128-character cap
        p_src=$(printf '%s\n' "$own_edits" | grep -v '^$' | head -5 | tr '\n' ' ')
        if [ -n "$p_src" ]; then
          p_reason="Stop blocked: a pipeline task is running and this session changed source ($p_src), but no DEVELOP is recorded, so no pipeline step ran on it. Record the work with: node \"$GATE_MJS\" --record DEVELOP --task <task_id>${p_sid:+ --session $p_sid}, then run CODE_REVIEW and the remaining steps in order."
          [ "$(_aid_phase)" = "5" ] || block "$p_reason"
          c7_note="dev-pipeline-gate: Phase 5, not blocking. $p_reason"; c7_missing=1
        fi
      fi
    fi
  fi
elif [ -f "$PSTATE" ] && [ "$enforce_mode" != "off" ]; then
  # No node or no gate.mjs: the order cannot be checked. Said out loud, like every other skipped check
  # (legacy projects excluded: their order was never checked).
  case "$(_json_str pipeline_status < "$PSTATE")" in
    ""|running|escalated) not_verified="$not_verified pipeline-order" ;;
    # A hand-written "completed" is still a running run (same rule as the check above).
    completed) [ "$(_json_str completed_by < "$PSTATE")" = "gate.mjs" ] || not_verified="$not_verified pipeline-order" ;;
  esac
fi


# All changed source files (tracked-modified + untracked), excluding build/vendor artifacts.
_all_changed() {
  if [ "$HAVE_GIT" = "1" ]; then
    { git diff --name-only 2>/dev/null; git ls-files --others --exclude-standard 2>/dev/null; }
  elif [ "${enforce_mode:-err}" = off ]; then
    _edited_this_session python   # legacy: the pre-T22 interpreter, see _edited_this_session
  else
    printf '%s\n' "$own_raw"   # read once by _load_own_edits, called before the changed_* lists below
  fi \
  | grep -vE '/dist/|/node_modules/|/vendor/|/build/|/\.next/|/__pycache__/|/target/|/\.gradle/|/out/' \
  | grep -vE '^\.aid(/|$)' \
  | sort -u
  # ^ AID's own outputs under .aid/ (pipeline test scaffolds, QA files, state) are not "changed
  #   source": counting them blocked turns on tsc/UI/freshness for files the user never wrote.
}

[ "$HAVE_GIT" = 1 ] || _load_own_edits   # no-op when already loaded, and in legacy
changed_ts=$(_all_changed | grep -E '\.ts$'  | grep -vE '\.d\.ts$')
changed_js=$(_all_changed | grep -E '\.js$'  | grep -vE '\.min\.js$')
changed_py=$(_all_changed | grep -E '\.py$')
changed_go=$(_all_changed | grep -E '\.go$')
changed_rs=$(_all_changed | grep -E '\.rs$')
changed_java=$(_all_changed | grep -E '\.java$')

# UI files for the browser-evidence check (6.5): style/markup types the language checks
# below can't see, plus anything under a public/ dir.
changed_ui=$(_all_changed | grep -E '\.(tsx|jsx|vue|svelte|css|scss)$|(^|/)public/')

# Any changed source at all? (UI files count: the freshness/commit summary below covers them too)
changed_all=$(printf '%s\n%s\n%s\n%s\n%s\n%s\n%s\n' \
  "$changed_ts" "$changed_js" "$changed_py" "$changed_go" "$changed_rs" "$changed_java" "$changed_ui" \
  | grep -v '^$' | sort -u)
# No changed source: nothing else to check. A Phase 5 missing-steps notice (C7) is still shown.
if [ -z "$changed_all" ]; then
  # A cut-off order check (rc 124 or a crash) is reported here too: committed code is still unreviewed code.
  [ -n "$not_verified" ] && c7_note="${c7_note:+$c7_note
}dev-pipeline-gate: NOT VERIFIED (time budget or crash):$not_verified"
  [ -n "${c7_note:-}" ] && printf '{"systemMessage":%s}\n' "$(printf '%s' "$c7_note" | json_enc)"
  exit 0
fi

# ── 1) TypeScript — tsc --noEmit ──
# WHY a bounded filesystem check, never npx and never an unbounded node_modules walk-up:
# `npx tsc` silently substitutes an unrelated npm package also published under the bare name
# "tsc" when local resolution fails (verified 2026-09-16: with no local/global typescript
# installed but network reachable, `npx tsc --version` prints a real-looking version banner
# for a DIFFERENT compiler, and `npx tsc --noEmit` even flags real type errors — a Stop gate
# meant to prove "the real compiler passed" was actually only proving "something reachable had
# a plausible name"). An unbounded walk (e.g. `require.resolve` with Node's default upward
# search) has its own failure mode, also verified 2026-09-16: a project directory under the
# user's home (as any OS temp dir typically is) can walk all the way up to an UNRELATED
# `~/node_modules/typescript` left by some other tool, and silently run that instead — the
# gate reading ambient machine state rather than the project's own install. Checking only the
# project directory itself (and $PWD as the one intentional fallback, for a monorepo where
# typescript is hoisted to the root and functions/<name> has no node_modules of its own) never
# touches the registry and never reads state outside this project tree.
errs=""
ran_tsc=0
tsc_runnable=0
_resolve_tsc() {
  # $1 = directory to check for a locally installed typescript.
  for base in "$1" "$PWD"; do
    bin="$base/node_modules/typescript/bin/tsc"
    if [ -f "$base/node_modules/typescript/package.json" ] && [ -f "$bin" ]; then
      printf '%s' "$bin"
      return
    fi
  done
}
if [ -n "$changed_ts" ] && command -v node >/dev/null 2>&1; then
  root_tsc=$(_resolve_tsc "$PWD")
  [ -n "$root_tsc" ] && tsc_runnable=1
fi
tsc_timed_out=0
if [ -n "$changed_ts" ] && [ "$tsc_runnable" = 1 ]; then
  funcs=$(printf '%s\n' "$changed_ts" | grep -oE '^functions/[^/]+' | sort -u | sed 's#functions/##')
  while IFS= read -r f; do
    [ -n "$f" ] && [ -f "functions/$f/tsconfig.json" ] || continue
    ran_tsc=1
    f_tsc=$(_resolve_tsc "$PWD/functions/$f")
    if [ -n "$f_tsc" ]; then
      # Keep the compiler invocation inside the selected project directory.
      # Run hoisted TypeScript from the project root and select the function's
      # tsconfig explicitly, instead of climbing above a function with ../.
      # Relative arguments avoid Git Bash/native Windows path conversion bugs.
      if [ -f "functions/$f/node_modules/typescript/bin/tsc" ]; then
        out=$(cd "functions/$f" && run_bounded node "node_modules/typescript/bin/tsc" --noEmit 2>&1)
      else
        out=$(run_bounded node "node_modules/typescript/bin/tsc" --project "functions/$f/tsconfig.json" --noEmit 2>&1)
      fi
      rc=$?
      [ "$rc" -eq 124 ] && { tsc_timed_out=1; out=""; }
    else
      out="typescript not resolvable from functions/$f via node module resolution"
    fi
    [ -n "$out" ] && errs="$errs [$f] $(printf '%s' "$out" | head -6 | tr '\n' ' ')"
  done <<< "$funcs"
  if [ "$ran_tsc" = 0 ] && [ -f "tsconfig.json" ]; then
    out=$(run_bounded node "node_modules/typescript/bin/tsc" --noEmit 2>&1)
    rc=$?
    [ "$rc" -eq 124 ] && { tsc_timed_out=1; out=""; }
    [ -n "$out" ] && errs="$errs $(printf '%s' "$out" | head -8 | tr '\n' ' ')"
    ran_tsc=1
  fi
  if [ -n "$errs" ]; then
    block "Stop blocked: tsc --noEmit failed on changed TypeScript.$errs  Fix the type errors before finishing."
  fi
fi
if [ "$tsc_timed_out" = 1 ]; then
  not_verified="$not_verified tsc"
  tsc_status="WARN: tsc NOT VERIFIED (time budget) - not blocked, result inconclusive"
elif [ "$ran_tsc" = 1 ]; then
  tsc_status="tsc --noEmit clean"
elif [ -n "$changed_ts" ] && [ "$tsc_runnable" = 0 ]; then
  # Stated, not silent: the turn is NOT blocked, but the human must know the type
  # check did not actually run rather than assuming a clean pass.
  tsc_status="WARN: tsc NOT RUN (no local typescript install found in node_modules)"
elif [ -n "$changed_ts" ]; then
  tsc_status="WARN: tsc SKIPPED (no applicable tsconfig.json found)"
else
  tsc_status="n/a"
fi

# Changed-file names come from the repo, so they are attacker-controlled: a file named
# "--require=evil.js" passed bare to `node --check` is an OPTION and runs code (A-19). Every name
# below is passed as "./$f" (git and the transcript reader both yield root-relative paths), which
# can never start with "-".
skipped=""   # languages with changed files whose checker is not installed, e.g. " JS(node)"

# ── 2) JavaScript — node --check (syntax only; skipped if node absent) ──
if [ -n "$changed_js" ] && ! command -v node >/dev/null 2>&1; then skipped="$skipped JS(node)"; fi
if [ -n "$changed_js" ] && command -v node >/dev/null 2>&1; then
  js_errs=""
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    out=$(run_bounded node --check "./$f" 2>&1)
    rc=$?
    [ "$rc" -eq 124 ] && { not_verified="$not_verified js"; break; }
    [ -n "$out" ] && js_errs="$js_errs [$f] $(printf '%s' "$out" | head -4 | tr '\n' ' ')"
  done <<< "$changed_js"
  if [ -n "$js_errs" ]; then
    block "Stop blocked: node --check syntax error in changed JavaScript.$js_errs  Fix before finishing."
  fi
fi

# ── 3) Python — py_compile syntax check + mypy if available ──
if [ -n "$changed_py" ] && ! command -v python >/dev/null 2>&1; then skipped="$skipped Python(python)"; fi
if [ -n "$changed_py" ] && command -v python >/dev/null 2>&1; then
  py_errs=""
  py_files=()
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    py_files+=("./$f")
    out=$(run_bounded python -m py_compile "./$f" 2>&1)
    rc=$?
    [ "$rc" -eq 124 ] && { not_verified="$not_verified py_compile"; break; }
    [ -n "$out" ] && py_errs="$py_errs [$f] $(printf '%s' "$out" | head -4 | tr '\n' ' ')"
  done <<< "$changed_py"
  if [ -n "$py_errs" ]; then
    block "Stop blocked: Python syntax error in changed files.$py_errs  Fix before finishing."
  fi
  # mypy type-check (advisory block only if mypy is installed)
  if [ "${#py_files[@]}" -gt 0 ] && command -v mypy >/dev/null 2>&1; then
    mypy_out=$(run_bounded mypy --ignore-missing-imports -- "${py_files[@]}" 2>&1)
    rc=$?
    if [ "$rc" -eq 124 ]; then
      not_verified="$not_verified mypy"
    elif echo "$mypy_out" | grep -qE '^.*error:'; then
      block "Stop blocked: mypy type errors in changed Python. $(printf '%s' "$mypy_out" | grep 'error:' | head -8 | tr '\n' ' ')  Fix before finishing."
    fi
  fi
fi

# ── 4) Go — go vet (skipped if go absent or no go.mod) ──
if [ -n "$changed_go" ] && ! { command -v go >/dev/null 2>&1 && [ -f "go.mod" ]; }; then skipped="$skipped Go(go/go.mod)"; fi
if [ -n "$changed_go" ] && command -v go >/dev/null 2>&1 && [ -f "go.mod" ]; then
  go_out=$(run_bounded go vet ./... 2>&1)
  rc=$?
  if [ "$rc" -eq 124 ]; then
    not_verified="$not_verified go-vet"
  elif [ -n "$go_out" ]; then
    block "Stop blocked: go vet found issues in changed Go files. $(printf '%s' "$go_out" | head -8 | tr '\n' ' ')  Fix before finishing."
  fi
fi

# ── 5) Rust — cargo check (skipped if cargo absent or no Cargo.toml) ──
if [ -n "$changed_rs" ] && ! { command -v cargo >/dev/null 2>&1 && [ -f "Cargo.toml" ]; }; then skipped="$skipped Rust(cargo/Cargo.toml)"; fi
if [ -n "$changed_rs" ] && command -v cargo >/dev/null 2>&1 && [ -f "Cargo.toml" ]; then
  rs_out=$(run_bounded cargo check 2>&1)
  rc=$?
  if [ "$rc" -eq 124 ]; then
    not_verified="$not_verified cargo"
  elif [ "$rc" -ne 0 ]; then
    block "Stop blocked: cargo check failed on changed Rust files. $(printf '%s' "$rs_out" | grep '^error' | head -6 | tr '\n' ' ')  Fix before finishing."
  fi
fi

# ── 6) Java — javac syntax check (skipped if javac absent) ──
if [ -n "$changed_java" ] && ! command -v javac >/dev/null 2>&1; then skipped="$skipped Java(javac)"; fi
if [ -n "$changed_java" ] && command -v javac >/dev/null 2>&1; then
  java_errs=""
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    out=$(run_bounded javac -proc:none "./$f" 2>&1)
    rc=$?
    [ "$rc" -eq 124 ] && { not_verified="$not_verified javac"; break; }
    [ "$rc" -ne 0 ] && java_errs="$java_errs [$f] $(printf '%s' "$out" | head -4 | tr '\n' ' ')"
  done <<< "$changed_java"
  if [ -n "$java_errs" ]; then
    block "Stop blocked: javac compile error in changed Java files.$java_errs  Fix before finishing."
  fi
fi

# One honest summary for every non-blocking message below (A-43): "all language checks passed" only
# when every applicable check actually ran to completion.
[ "$tsc_timed_out" = 1 ] || case "$tsc_status" in WARN:*) skipped="$skipped TS" ;; esac
if [ -z "$skipped$not_verified" ]; then
  checks_summary="all language checks passed (TS: $tsc_status)"
else
  checks_summary="language checks INCOMPLETE (TS: $tsc_status)"
  [ -n "$skipped" ] && checks_summary="$checks_summary; checks skipped:$skipped"
  [ -n "$not_verified" ] && checks_summary="$checks_summary; NOT VERIFIED (time budget):$not_verified"
fi

# ── 6.5) UI changes need browser evidence (the "Avoid buggy code" rule, mechanized) ──
# A UI file changed this turn requires proof the feature ran in a real browser: a
# .ui-verified marker (touched after a browser check) newer than the newest changed UI
# file. Own bypass var on purpose — SKIP_PIPELINE_GATE=1 silences the WHOLE gate, and a
# shared switch would let one bypass hide the other's reason.
if [ "${SKIP_UI_GATE:-}" != "1" ]; then
  if [ -n "$changed_ui" ]; then
    newest_ui=0
    while IFS= read -r f; do
      [ -f "$f" ] || continue
      m=$(stat -c %Y "$f" 2>/dev/null || echo 0)
      [ "$m" -gt "$newest_ui" ] && newest_ui=$m
    done <<< "$changed_ui"
    marker_m=$([ -f ".ui-verified" ] && stat -c %Y ".ui-verified" 2>/dev/null || echo 0)
    if [ "$newest_ui" -gt "$marker_m" ]; then
      ui_files=$(printf '%s\n' "$changed_ui" | head -6 | sed 's/^/  - /')
      reason="Stop blocked: UI file(s) changed with no browser evidence since the change:
$ui_files
Per the Avoid-buggy-code rule: run the feature in a real browser (dev server up, golden path + one edge case), then \`touch .ui-verified\` in the repo root and finish. If the UI is deliberately untested, SAY SO explicitly in your reply; whether to skip this check is the human's decision."
      # Same rule as block(): the bypass hint is for the human (stderr), never in the reason (A-28).
      printf '{"decision":"block","reason":%s}\n' "$(printf '%s' "$reason" | json_enc)"
      echo "dev-pipeline-gate: a human can bypass the UI-evidence check by starting Claude Code with SKIP_UI_GATE=1" >&2
      exit 0
    fi
  fi
fi

# newest mtime among all changed files (for the pipeline freshness check).
newest=0
while IFS= read -r file; do
  [ -f "$file" ] || continue
  m=$(stat -c %Y "$file" 2>/dev/null || echo 0)
  [ "$m" -gt "$newest" ] && newest=$m
done <<< "$changed_all"
count=$(printf '%s\n' "$changed_all" | grep -c .)
files=$(printf '%s\n' "$changed_all" | head -10 | sed 's/^/  - /')

# ── 2) AID pipeline projects: enforce the /pipeline loop ──
if [ -d ".aid/pipeline" ]; then
  # starthook-6: detect mid-run tampering of the frozen brief.md.
  # First sight → record SHA-256 sidecar; later turns → warn loudly if it drifts.
  brief_warn="${c7_note:+$c7_note
}"
  # The CURRENT task's brief (T22 C7): with several task folders, `ls | head -1` hashed whichever
  # sorted first, so the live brief was never watched. The glob stays as the fallback (no task id).
  p_task=$(_json_str current_task_id 2>/dev/null < ".aid/pipeline/state.json")   # 2> first: a missing file stays silent
  case "$p_task" in .*|*[!A-Za-z0-9._-]*) p_task="" ;; esac   # no "..", no hidden or odd names
  [ "${#p_task}" -le 128 ] || p_task=""                          # gate.mjs PLAIN_NAME's 128-character cap
  brief=""
  [ -n "$p_task" ] && [ -f ".aid/pipeline/$p_task/brief.md" ] && brief=".aid/pipeline/$p_task/brief.md"
  [ -z "$brief" ] && brief=$(ls .aid/pipeline/*/brief.md 2>/dev/null | head -1)
  if [ -n "$brief" ] && [ -f "$brief" ]; then
    sidecar="$(dirname "$brief")/brief.sha256"
    cur_hash=$(sha256_of "$brief")
    if [ -n "$cur_hash" ]; then
      if [ -f "$sidecar" ]; then
        rec_hash=$(cut -d' ' -f1 < "$sidecar" 2>/dev/null)
        if [ -n "$rec_hash" ] && [ "$rec_hash" != "$cur_hash" ]; then
          brief_warn="${brief_warn}*** WARNING: $brief was MODIFIED mid-run - the frozen intent no longer matches the hash recorded at $sidecar (was $rec_hash, now $cur_hash). The pipeline brief is supposed to be immutable once frozen; re-confirm this change was intended. ***
"
        fi
      else
        printf '%s\n' "$cur_hash" > "$sidecar" 2>/dev/null
      fi
    fi
  fi

  state=".aid/pipeline/state.json"
  state_m=$([ -f "$state" ] && stat -c %Y "$state" 2>/dev/null || echo 0)
  if [ "$newest" -gt "$state_m" ]; then
    # Approved 2026-07-28: block only while a pipeline run is actually in flight.
    # A completed/absent pipeline must not retro-block later sessions — that
    # produced 30 false blocks (benign post-AR-restore mtimes, ordinary edits
    # after a finished pipeline).
    if grep -q '"pipeline_status": *"running"' "$state" 2>/dev/null; then
      # G5-02: a run left "running" by ANOTHER session (crash, closed window) or untouched for more
      # than 6 h is STALE. It must not block every later Stop forever; the human is told instead.
      stale_why=$(_run_stale_why "$state" "$state_m")
      if [ -n "$stale_why" ]; then
        msg="${brief_warn}dev-pipeline-gate: .aid/pipeline/state.json says a pipeline run is 'running', but it is STALE ($stale_why), so this Stop is not blocked. Run /pipeline-status to inspect it, or /pipeline to resume or finish it. $count source file(s) changed - $checks_summary."
        printf '{"systemMessage":%s}\n' "$(printf '%s' "$msg" | json_enc)"
        exit 0
      fi
      # T16-23 (g6-extra-stop-gates-p5): in an AID project at Phase 5 (QA & Ship) the freshness rule
      # notifies instead of blocking. Only a readable .aid/state.json whose current_phase is 5 does
      # this; no state, an unreadable state or any other phase keeps the block below (D4).
      if [ "$(_aid_phase)" = "5" ]; then
        msg="${brief_warn}dev-pipeline-gate: Phase 5 (QA & Ship): a source file is newer than .aid/pipeline/state.json while a pipeline run is ACTIVE, so these changes are not validated yet. Not blocking in Phase 5; run /pipeline to re-validate before you ship. $count source file(s) changed - $checks_summary."
        printf '{"systemMessage":%s}\n' "$(printf '%s' "$msg" | json_enc)"
        exit 0
      fi
      block "${brief_warn}Stop blocked: a source file is newer than .aid/pipeline/state.json while a pipeline run is ACTIVE, so changes look unvalidated. Run /pipeline (record the remaining steps through gate.mjs in order: CODE_REVIEW -> AR_DESIGN -> TDD -> ...) to validate, then finish. NOTE: this can also be a benign post-AR-restore state - it self-clears once /pipeline writes state.json last."
    fi
    msg="${brief_warn}dev-pipeline-gate: $count source file(s) newer than the last (non-running) pipeline state - $checks_summary; validate/commit at your own pace."
    printf '{"systemMessage":%s}\n' "$(printf '%s' "$msg" | json_enc)"
    exit 0
  fi
  if [ -f "scripts/commit-migration.sh" ]; then
    task=$(grep -o '"task_id"[^,]*' "$state" 2>/dev/null | head -1 | sed 's/.*: *"//; s/".*//')
    [ -z "$task" ] && task="task"
    msg="${brief_warn}Validated: $count file(s) ready to commit (NOT committed - your call). Review, then run:
  bash scripts/commit-migration.sh \"$task: <summary>\"
Changed:
$files"
  else
    v_head="Validated: $checks_summary + /pipeline fresh"
    # A Phase 5 missing-steps notice and "validated" never go in one message.
    [ -n "${c7_missing:-}" ] && v_head="Language checks: $checks_summary; pipeline steps are still missing (see above)"
    msg="${brief_warn}${v_head} for $count changed file(s) (NOT committed - your call). Review the diff, then commit yourself.
Changed:
$files"
  fi
  printf '{"systemMessage":%s}\n' "$(printf '%s' "$msg" | json_enc)"
  exit 0
fi

# ── 7) Non-AID repo: everything PASSED → notify, never block. ──
# Approved 2026-07-28: this branch produced 216 of 267 recorded blocks (81%)
# while reporting "all language checks passed" — a review nudge implemented as a
# block, firing on ANY uncommitted file (including prior sessions' work), which
# interrupted even read-only turns. Real failures (tsc/mypy/syntax/vet/cargo/javac)
# still hard-block above; a clean pass is now a non-blocking notice.
msg="dev-pipeline-gate: $count source file(s) changed, $checks_summary. NOT committed - review and commit yourself.
Changed:
$files"
printf '{"systemMessage":%s}\n' "$(printf '%s' "$msg" | json_enc)"
exit 0
