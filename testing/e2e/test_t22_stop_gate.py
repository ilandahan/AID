"""
T22 C7: the Stop hook refuses to end a turn while a running pipeline task has steps missing.

WHY THIS TEST:
- PROBLEM: dev-pipeline-gate.sh judged "validated" by mtime alone (source newer than state.json).
  Recording DEVELOP right after the code made state.json newest, so an agent could stop after
  DEVELOP with no review, no tests and no PHASE_GATE, and the hook said nothing.
- COST OF FAILURE: the pipeline - AID's main event - is skipped silently while looking enforced.
- SUCCESS: the real hook, run against a real project whose steps were recorded by the real
  gate.mjs, blocks while a step before API_TESTS is missing and names it; it stays silent for
  legacy projects, unstarted tasks, stamped completions, other sessions, paused runs, Phase 5
  and the stop_hook_active loop guard.

Every scenario runs the shipped hook and gate.mjs from a copy of the plugin layout, so the hook
finds gate.mjs exactly as it does when installed (next to itself, ../skills/pipeline-orchestrator).

@file testing/e2e/test_t22_stop_gate.py
@related hooks/dev-pipeline-gate.sh (the hook under test)
@related skills/pipeline-orchestrator/gate.mjs (records the steps; the hook calls its --check-complete)
"""
import json
import re
import shlex
import os
import shutil
import subprocess
import time

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
HOOK = os.path.join(REPO, 'hooks', 'dev-pipeline-gate.sh')
ORCH = os.path.join(REPO, 'skills', 'pipeline-orchestrator')
DEFAULT_CONFIG = os.path.join(ORCH, 'config.default.json')
NOT_FINISHED = 'the pipeline task is not finished'
# The PATH bash (Git Bash on Windows). A bare 'bash' in subprocess resolves to WSL's System32 stub there.
BASH = shutil.which('bash') or 'bash'

pytestmark = pytest.mark.skipif(shutil.which('node') is None, reason='needs node')


@pytest.fixture
def layout(tmp_path):
    """A plugin copy (hook + gate.mjs) and a project with an enforced pipeline config and a brief."""
    plugin = tmp_path / 'plugin'
    (plugin / 'hooks').mkdir(parents=True)
    shutil.copy(HOOK, plugin / 'hooks' / 'dev-pipeline-gate.sh')
    shutil.copytree(ORCH, plugin / 'skills' / 'pipeline-orchestrator')
    proj = tmp_path / 'proj'
    pipe = proj / '.aid' / 'pipeline'
    (pipe / 't22').mkdir(parents=True)
    shutil.copy(DEFAULT_CONFIG, pipe / 'config.json')
    (pipe / 't22' / 'brief.md').write_text('# brief\n')
    _write_state(proj, {'current_task_id': 't22', 'pipeline_status': 'running', 'session_id': 's1'})
    return proj


def _state_path(proj):
    return proj / '.aid' / 'pipeline' / 'state.json'


def _write_state(proj, state):
    _state_path(proj).write_text(json.dumps(state))


def _patch_state(proj, **fields):
    s = json.loads(_state_path(proj).read_text())
    s.update(fields)
    _write_state(proj, s)


def _gate_env(proj):
    """gate.mjs appends every --record/--step to ~/.claude/loop-events.jsonl: point HOME at the fixture
    so a test run never writes into the machine's real file (the dashboard reads it)."""
    home = proj.parent / 'home'
    home.mkdir(exist_ok=True)
    return {**os.environ, 'GIT_CEILING_DIRECTORIES': str(proj.parent), 'HOME': str(home), 'USERPROFILE': str(home)}


def _gate(proj, *args):
    env = _gate_env(proj)
    r = subprocess.run(['node', str(proj.parent / 'plugin' / 'skills' / 'pipeline-orchestrator' / 'gate.mjs'),
                        *args, '--root', str(proj)],
                       capture_output=True, text=True, timeout=60, env=env)
    assert r.returncode == 0, (args, r.stdout, r.stderr)


CHAIN = [
    ('DEVELOP', ['--record', 'DEVELOP']),
    ('CODE_REVIEW', ['--step', 'CODE_REVIEW', '--scores', json.dumps({'overall': 9.6})]),
    ('AR_DESIGN', ['--record', 'AR_DESIGN', '--result', 'DONE']),
    ('TDD', ['--record', 'TDD', '--result', 'PASS']),
    ('AR_FUNCTION', ['--record', 'AR_FUNCTION', '--result', 'DONE']),
    ('VISUAL_QA', ['--record', 'VISUAL_QA', '--result', 'SKIPPED', '--reason', 'no UI in this task']),
    ('TEST_REVIEW', ['--step', 'TEST_REVIEW', '--scores', json.dumps({'overall': 9.6})]),
    ('PHASE_GATE', ['--step', 'PHASE_GATE', '--scores', json.dumps({'verdict': 'PASS'})]),
    ('AR_ACCEPTANCE', ['--record', 'AR_ACCEPTANCE', '--result', 'PASS']),
    ('API_TESTS', ['--record', 'API_TESTS', '--result', 'PASS']),
    ('E2E_TESTS', ['--record', 'E2E_TESTS', '--result', 'SKIPPED', '--reason', 'no e2e suite']),
    ('CERTIFICATION', ['--record', 'CERTIFICATION', '--result', 'PASS']),
]


def _chain(proj, stop_before=None):
    for name, args in CHAIN:
        if name == stop_before:
            return
        _gate(proj, *args)


def _stop(proj, payload=None, env=''):
    """Run the hook as Claude Code would on Stop. CLAUDE_PROJECT_DIR is unset so the project
    comes from the payload's cwd, never from the session running these tests."""
    payload = payload or {'session_id': 's1', 'cwd': str(proj)}
    # HOME/USERPROFILE point into the fixture: the hook's transcript fallback globs ~/.claude/projects,
    # and a check must never read the machine's real sessions.
    home = proj.parent / 'home'
    home.mkdir(exist_ok=True)
    iso = f'export HOME={shlex.quote(home.as_posix())} USERPROFILE={shlex.quote(str(home))};'
    # The runner's own gate switches must not reach the hook, and git must not find a repo above the fixture.
    clean = {k: v for k, v in os.environ.items()
             if k not in ('SKIP_PIPELINE_GATE', 'SKIP_UI_GATE', 'DEV_GATE_BUDGET', 'DEV_GATE_NO_TIMEOUT_BIN')}
    clean['GIT_CEILING_DIRECTORIES'] = str(proj.parent)
    r = subprocess.run([BASH, '-c', f'unset CLAUDE_PROJECT_DIR; {iso} {env} bash ../plugin/hooks/dev-pipeline-gate.sh'],
                       input=json.dumps(payload), capture_output=True, text=True, timeout=120, cwd=str(proj),
                       env=clean)
    assert r.returncode != 127, r.stderr
    return r


def _blocked(r):
    return '"decision":"block"' in r.stdout.replace(' ', '')


def test_s1_stop_after_develop_blocks_and_names_code_review(layout):
    """WHY: S1: the core gap - a turn could end right after DEVELOP with every review missing."""
    _chain(layout, stop_before='CODE_REVIEW')
    r = _stop(layout)
    assert _blocked(r), r.stdout
    assert NOT_FINISHED in r.stdout and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_s1b_a_skipped_middle_step_is_named(layout):
    """WHY: A skipped middle step is named, so the agent knows exactly what to run next."""
    _chain(layout, stop_before='TEST_REVIEW')
    r = _stop(layout)
    assert _blocked(r) and 'TEST_REVIEW' in r.stdout and 'PHASE_GATE' in r.stdout, r.stdout
    assert 'missing TEST_REVIEW' in r.stdout, r.stdout
    assert 'CODE_REVIEW' not in r.stdout.split('missing TEST_REVIEW', 1)[1], r.stdout


def test_s2_hand_written_completed_still_blocks(layout):
    """WHY: S2: a hand-written "completed" is not proof; only the gate's CERTIFICATION stamp is."""
    _chain(layout, stop_before='CODE_REVIEW')
    _patch_state(layout, pipeline_status='completed')
    r = _stop(layout)
    assert _blocked(r) and NOT_FINISHED in r.stdout, r.stdout


def test_s3_every_phase4_step_recorded_allows(layout):
    """WHY: S3: a run with every pre-API step recorded must never be blocked (no false brakes)."""
    _chain(layout, stop_before='API_TESTS')
    r = _stop(layout)
    assert r.returncode == 0 and NOT_FINISHED not in r.stdout and not _blocked(r), (r.stdout, r.stderr)


def test_s3b_completed_stamped_by_the_gate_allows(layout):
    """WHY: S3b: a CERTIFICATION-stamped run ends quietly."""
    _chain(layout)
    assert json.loads(_state_path(layout).read_text())['completed_by'] == 'gate.mjs'
    r = _stop(layout)
    assert r.returncode == 0 and not _blocked(r), (r.stdout, r.stderr)
    assert NOT_FINISHED not in r.stdout and 'NOT VERIFIED' not in r.stdout, r.stdout


def test_s4_legacy_project_without_enforce_order_is_not_checked(layout):
    """WHY: S4: projects without enforce_order keep the pre-T22 behaviour."""
    cfg_path = layout / '.aid' / 'pipeline' / 'config.json'
    cfg = json.loads(cfg_path.read_text())
    del cfg['enforce_order']
    cfg_path.write_text(json.dumps(cfg))
    _gate(layout, '--record', 'DEVELOP')
    r = _stop(layout)
    assert r.returncode == 0 and NOT_FINISHED not in r.stdout and not _blocked(r), (r.stdout, r.stderr)


def test_s5_task_with_no_develop_is_not_blocked(layout):
    """WHY: S5: a running task with no DEVELOP and no source written this session is a read-only plan."""
    r = _stop(layout)
    assert r.returncode == 0 and not _blocked(r), (r.stdout, r.stderr)
    assert NOT_FINISHED not in r.stdout and 'NOT VERIFIED' not in r.stdout, r.stdout


def test_s6_stop_hook_active_allows(layout):
    """WHY: S6: a Stop already continued by this hook is let through (no block loop)."""
    _chain(layout, stop_before='CODE_REVIEW')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'stop_hook_active': True})
    assert r.returncode == 0 and r.stdout.strip() == '', (r.stdout, r.stderr)


def test_another_sessions_run_is_not_blocked(layout):
    """WHY: G5-02: another session's run never blocks this session."""
    _chain(layout, stop_before='CODE_REVIEW')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout)})
    assert NOT_FINISHED not in r.stdout and not _blocked(r), r.stdout
    # Not checked, but never silently: the human hears why.
    assert '"systemMessage"' in r.stdout and 'STALE' in r.stdout and 'another session' in r.stdout, r.stdout


def test_another_sessions_run_is_checked_once_this_session_writes_source(layout):
    """WHY: audit HIGH - a task resumed in a new session (after /clear, the next day) kept the old
    session id, so the hook called it "another session's" and never checked its order again."""
    _chain(layout, stop_before='CODE_REVIEW')
    tp = _transcript(layout, 'Edit', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_another_sessions_run_stays_exempt_when_only_aid_files_were_written(layout):
    """WHY: writing pipeline scaffolds or QA files under .aid/ is not source work on the task."""
    _chain(layout, stop_before='CODE_REVIEW')
    (layout / '.aid' / 'qa').mkdir(parents=True, exist_ok=True)
    tp = _transcript(layout, 'Write', '.aid/qa/x.md')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert r.returncode == 0 and not _blocked(r), (r.stdout, r.stderr)
    assert 'another session' in r.stdout, r.stdout


@pytest.mark.parametrize('rel', ['README.md', '.aidx/a.py', 'pkg/.aid/x.py'])
def test_only_the_top_level_aid_folder_is_filtered(layout, rel):
    """WHY: the filter drops ROOT/.aid/ only; docs (Known limit 15), a look-alike '.aidx' and a nested
    '.aid' folder are source writes and end the another-session exemption."""
    _chain(layout, stop_before='CODE_REVIEW')
    tp = _transcript(layout, 'Write', rel)
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_payload_without_session_id_gets_a_command_without_session(layout):
    """WHY: with no session id in the payload there is nothing to bind; the block still names the fix."""
    tp = _transcript(layout, 'Write', 'app.py')
    r = _stop(layout, {'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'no DEVELOP is recorded' in r.stdout and '--session' not in r.stdout, r.stdout


def test_freshness_check_in_phase5_with_own_edits_is_a_notice(layout):
    """WHY: the own-edits rule also reaches the freshness check; Phase 5 keeps that a notice."""
    _chain(layout, stop_before='API_TESTS')
    (layout / '.aid' / 'state.json').write_text(json.dumps({'current_phase': 5}))
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60)
    tp = _transcript(layout, 'Edit', 'app.py')
    future = time.time() + 60
    os.utime(layout / 'app.py', (future, future))
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp}, env='SKIP_UI_GATE=1')
    assert not _blocked(r), r.stdout
    assert 'Phase 5 (QA & Ship): a source file is newer' in r.stdout, r.stdout


def test_another_sessions_run_untouched_for_6h_stays_stale_even_with_own_edits(layout):
    """WHY (review MAJOR): the own-edits rule must not switch off the 6 h stale exemption (G5-02)."""
    _chain(layout, stop_before='CODE_REVIEW')
    old = os.path.getmtime(_state_path(layout)) - 7 * 3600
    os.utime(_state_path(layout), (old, old))
    tp = _transcript(layout, 'Edit', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert not _blocked(r), r.stdout
    assert 'STALE' in r.stdout and '6 hours' in r.stdout, r.stdout


def test_freshness_check_applies_the_same_own_edits_rule(layout):
    """WHY: with every pre-API step recorded, the freshness check (source newer than state.json) must not
    call this session's resumed run "another session's" either."""
    _chain(layout, stop_before='API_TESTS')
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60)
    tp = _transcript(layout, 'Edit', 'app.py')
    future = time.time() + 60
    os.utime(layout / 'app.py', (future, future))
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp}, env='SKIP_UI_GATE=1')
    assert _blocked(r), r.stdout
    assert 'a source file is newer than .aid/pipeline/state.json' in r.stdout, r.stdout   # the freshness block
    assert 'another session' not in r.stdout, r.stdout


def _legacy(layout, explicit_false=False):
    cfg_path = layout / '.aid' / 'pipeline' / 'config.json'
    cfg = json.loads(cfg_path.read_text())
    del cfg['enforce_order']
    if explicit_false:
        cfg['enforce_order'] = False
    cfg_path.write_text(json.dumps(cfg))


@pytest.mark.parametrize('explicit_false', [False, True])
@pytest.mark.parametrize('bound, blocked', [(True, False), (False, True)])
def test_legacy_freshness_keeps_the_pre_t22_session_rule(layout, bound, blocked, explicit_false):
    """WHY: brief "without enforce_order behaviour is unchanged": before T22 another session's bound run was
    always exempt from the freshness block, even when this session wrote source, and a run with no session
    id was checked. The own-edits and unbound-run rules belong to enforce_order projects only."""
    _legacy(layout, explicit_false)
    _gate(layout, '--record', 'DEVELOP', '--task', 't22', *(['--session', 's1'] if bound else []))
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60)
    tp = _transcript(layout, 'Edit' if bound else 'Read', 'app.py')
    future = time.time() + 60
    os.utime(layout / 'app.py', (future, future))
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp}, env='SKIP_UI_GATE=1')
    assert _blocked(r) == blocked, r.stdout
    if blocked:
        assert 'a source file is newer than .aid/pipeline/state.json' in r.stdout, r.stdout
    else:
        assert 'another session' in r.stdout, r.stdout
        # Legacy projects never had their step order checked: no T22 "order was not checked" notice.
        assert 'step order was not checked' not in r.stdout, r.stdout


def test_legacy_bound_run_with_no_session_in_the_payload_stays_checked(layout):
    """WHY: the legacy exemption needs BOTH session ids; a Stop payload without one must not be read as
    "another session" and skip the freshness block (the pre-T22 rule)."""
    _legacy(layout)
    _gate(layout, '--record', 'DEVELOP', '--task', 't22', '--session', 's1')
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60)
    tp = _transcript(layout, 'Edit', 'app.py')
    future = time.time() + 60
    os.utime(layout / 'app.py', (future, future))
    r = _stop(layout, {'cwd': str(layout), 'transcript_path': tp}, env='SKIP_UI_GATE=1')
    assert _blocked(r), r.stdout
    assert 'a source file is newer than .aid/pipeline/state.json' in r.stdout, r.stdout


@pytest.mark.parametrize('text, why', [
    ('{"enforce_order":\n true}', 'missing CODE_REVIEW'),    # valid JSON gate.mjs reads as enforced
    ('{"enforce_order": "true"}', 'enforce_order'),          # non-boolean: gate.mjs config error
    ('{ not json', 'could not check'),                       # unparsable: fail closed (waiver W1-5)
    ('DIR', 'could not check'),                              # a directory: gate.mjs cannot read it
])
def test_a_config_only_gate_mjs_can_judge_keeps_another_sessions_run_checked(layout, text, why):
    """WHY: the hook must read enforce_order the way gate.mjs does. A config it calls legacy while gate.mjs
    calls it enforced (or broken) would exempt another session's run that this session is working on."""
    _chain(layout, stop_before='CODE_REVIEW')
    cfg = layout / '.aid' / 'pipeline' / 'config.json'
    if text == 'DIR':
        cfg.unlink()
        cfg.mkdir()
    else:
        cfg.write_text(text)
    tp = _transcript(layout, 'Edit', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and why in r.stdout, r.stdout
    assert 'another session' not in r.stdout, r.stdout


def test_another_sessions_run_stays_exempt_when_the_transcript_is_unreadable(layout):
    """WHY: Known limit 14 - with no readable transcript nothing counts as this session's writes, so
    another session's run stays exempt (fail open, but said as a STALE note)."""
    _chain(layout, stop_before='CODE_REVIEW')
    missing = str(layout.parent / 'no-such-transcript.jsonl')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': missing})
    assert r.returncode == 0 and not _blocked(r), (r.stdout, r.stderr)
    assert 'another session' in r.stdout, r.stdout


def test_another_sessions_run_with_own_edits_in_phase5_is_a_notice(layout):
    """WHY: Known limit 16 - the own-edits rule sends more runs to the check; in Phase 5 that is a notice."""
    _chain(layout, stop_before='CODE_REVIEW')
    (layout / '.aid' / 'state.json').write_text(json.dumps({'current_phase': 5}))
    tp = _transcript(layout, 'Edit', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp}, env='SKIP_UI_GATE=1')
    assert not _blocked(r), r.stdout
    assert 'Phase 5, not blocking' in r.stdout and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_transcript_fallback_reads_only_the_fixture_home(layout):
    """WHY: with no transcript_path the hook globs HOME/.claude/projects/*/<session>.jsonl; the tests point
    HOME at the fixture so that glob sees fixture data only, never the machine's real sessions."""
    _chain(layout, stop_before='CODE_REVIEW')
    tp = _transcript(layout, 'Edit', 'app.py')
    planted = layout.parent / 'home' / '.claude' / 'projects' / 'p' / 's2.jsonl'
    planted.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(tp, planted)
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout)})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_transcript_fallback_prefers_userprofile_over_home(layout):
    """WHY: on Windows Claude Code keeps sessions under USERPROFILE, while Git Bash may set HOME
    elsewhere; the fallback must look under USERPROFILE first or it finds no transcript there."""
    _chain(layout, stop_before='CODE_REVIEW')
    tp = _transcript(layout, 'Edit', 'app.py')
    planted = layout.parent / 'home' / '.claude' / 'projects' / 'p' / 's2.jsonl'
    planted.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(tp, planted)
    empty = layout.parent / 'empty-home'
    empty.mkdir()
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout)},
              env=f'export HOME={shlex.quote(empty.as_posix())};')
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_python_probe_runs_before_python3(layout, tmp_path):
    """WHY: Known limit 14, "python is tried first": a python3 that answers the `-c ''` probe but cannot
    run the transcript script must not be chosen while a working `python` exists. The stub is a program on
    PATH, not a shell function: with enforce_order the reader runs through `timeout`, which execs programs
    and never sees a function, so a function stub would not reach it."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'app.py')
    fake = tmp_path / 'py3bin'
    fake.mkdir()
    f = fake / 'python3'
    f.write_text('#!/bin/bash\nif [ "$#" -eq 2 ] && [ "$1" = -c ] && [ -z "$2" ]; then exit 0; fi\nexit 1\n')
    f.chmod(0o755)
    stub = f'export PATH="$(cygpath -u {shlex.quote(fake.as_posix())} 2>/dev/null || echo {shlex.quote(fake.as_posix())})":"$PATH";'
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp}, env=stub)
    assert r.returncode == 0 and not _blocked(r) and 'not bound to a session' in r.stdout, r.stdout


def test_resume_with_develop_and_no_session_is_checked_in_the_new_session(layout):
    """WHY: the documented resume (--record DEVELOP --task <id>, no --session) must not leave the old id."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22', '--session', 's1')
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    assert 'session_id' not in json.loads(_state_path(layout).read_text()), 'the old id is dropped'
    # The hook sees the run as unbound, not as s1's: a read-only s2 gets the unbound note, never
    # "started by another session" (which a kept s1 would produce).
    ro = _stop(layout, {'session_id': 's2', 'cwd': str(layout),
                        'transcript_path': _transcript(layout, 'Read', 'app.py')})
    assert 'not bound to a session' in ro.stdout and 'another session' not in ro.stdout, ro.stdout
    tp = _transcript(layout, 'Edit', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': str(tp)})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_unbound_run_with_only_aid_writes_stays_exempt(layout):
    """WHY: writes under .aid/ are pipeline bookkeeping, not source; they must not end the read-only
    exemption of a run with no session id (same rule as for another session's run)."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Write', '.aid/qa/notes.md')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert not _blocked(r) and 'not bound to a session' in r.stdout, r.stdout


# No working `python`: the exported python() returns 127, so `python -c ''` fails and _py falls back
# to python3; the `command` override also hides python from the hook's other `command -v` call sites
# (_json_str). CLAUDE_PROJECT_DIR as Claude Code sets it: without git and python the hook cannot read
# cwd at all.
_NO_PYTHON = ('command() { [ "$1" = -v ] && [ "$2" = python ] && return 1; builtin command "$@"; }; '
              'python() { return 127; }; export -f command python;')


# Probe the way the hook does (`python3 -c ''` in bash): a Store alias stub is on PATH but does not run.
_PYTHON3_RUNS = subprocess.run([BASH, '-c', "python3 -c ''"], capture_output=True).returncode == 0


def _no_python_env(layout, extra=''):
    return f'export CLAUDE_PROJECT_DIR={shlex.quote(layout.as_posix())}; {_NO_PYTHON} {extra}'


@pytest.mark.skipif(not _PYTHON3_RUNS, reason='needs a python3 that runs in bash')
def test_unbound_run_on_a_python3_only_host_stays_exempt_for_a_read_only_session(layout):
    """WHY: brief acceptance "read-only plans never blocked": stock macOS and many Linux hosts have only
    python3; reading the transcript with `python` alone made every read-only session there blocked."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp},
              env=_no_python_env(layout))
    assert r.returncode == 0 and not _blocked(r), r.stdout
    assert 'not bound to a session' in r.stdout, r.stdout


@pytest.mark.skipif(not _PYTHON3_RUNS, reason='needs a python3 that runs in bash')
def test_python_store_stub_falls_back_to_python3(layout):
    """WHY: on Windows `python` can be the Store alias stub: found on PATH, but every call exits 9009.
    Choosing it because `command -v` finds it made the writes unknown and blocked read-only sessions."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'app.py')
    root = shlex.quote(layout.as_posix())
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp},
              env=f'export CLAUDE_PROJECT_DIR={root}; python() {{ return 9009; }}; export -f python;')
    assert r.returncode == 0 and not _blocked(r), r.stdout
    assert 'not bound to a session' in r.stdout, r.stdout


_STORE_STUB_PYTHON = 'python() { return 9009; }; export -f python;'


@pytest.mark.skipif(not _PYTHON3_RUNS, reason='needs a python3 that runs in bash')
@pytest.mark.parametrize('no_python', [_NO_PYTHON, _STORE_STUB_PYTHON], ids=['python3-only', 'store-stub'])
@pytest.mark.parametrize('legacy', [True, False], ids=['legacy', 'enforced'])
def test_legacy_non_git_project_without_python_keeps_its_silent_stop(layout, legacy, no_python):
    """WHY: brief "without enforce_order behaviour is unchanged". Before T22 the transcript reader ran bare
    `python`, so where only python3 runs a legacy project git cannot describe had no changed-file list and
    its Stop passed silently. The python3 fallback belongs to enforce_order projects: there the same Stop
    now reaches the compilers (the control row, which also proves the fixture can block)."""
    if legacy:
        _legacy(layout)
    _state_path(layout).unlink()                                    # no pipeline run: only the compilers can block
    tp = _transcript(layout, 'Write', 'bad.js')
    (layout / 'bad.js').write_text('function ( {\n')
    root = shlex.quote(layout.as_posix())
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': tp},
              env=f'export CLAUDE_PROJECT_DIR={root}; {no_python}')
    assert r.returncode == 0, r.stderr
    if legacy:
        assert r.stdout.strip() == '', r.stdout
    else:
        assert _blocked(r) and 'node --check' in r.stdout and 'bad.js' in r.stdout, r.stdout


_PYTHON_RUNS = subprocess.run([BASH, '-c', "python -c ''"], capture_output=True).returncode == 0
# On a python3-only host `python` is provided as a function, so this half runs on every host with one interpreter.
_PYTHON_ENV = '' if _PYTHON_RUNS else 'python() { python3 "$@"; }; export -f python;'


@pytest.mark.skipif(not (_PYTHON_RUNS or _PYTHON3_RUNS), reason='needs python or python3 that runs in bash')
def test_legacy_non_git_project_with_python_still_reaches_the_compilers(layout):
    """WHY: brief "without enforce_order behaviour is unchanged", the other half of the test above: where
    `python` runs, a legacy project git cannot describe still gets its changed-file list from the
    transcript, so a broken file it wrote is still compiled and the Stop is blocked."""
    _legacy(layout)
    _state_path(layout).unlink()                                    # no pipeline run: only the compilers can block
    tp = _transcript(layout, 'Write', 'bad.js')
    (layout / 'bad.js').write_text('function ( {\n')
    root = shlex.quote(layout.as_posix())
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': tp},
              env=f'export CLAUDE_PROJECT_DIR={root}; {_PYTHON_ENV}')
    assert _blocked(r) and 'node --check' in r.stdout and 'bad.js' in r.stdout, r.stdout


def test_a_project_without_state_json_gets_no_redirect_error(layout):
    """WHY: `_json_str ... < state.json 2>/dev/null` applies the `<` first, so a project with a pipeline
    folder but no state.json printed "No such file or directory" on every Stop."""
    (layout / '.aid' / 'pipeline' / 'state.json').unlink()
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60, check=True)
    (layout / 'app.py').write_text('x = 2\n')                       # a changed source file reaches the brief check
    r = _stop(layout)
    assert r.returncode != 127 and 'No such file or directory' not in r.stderr, r.stderr


def test_unbound_run_with_neither_python_nor_python3_stays_checked(layout):
    """WHY: Known limit 14: with no interpreter the session's writes are unknown, so a run with no
    session id stays checked; the fallback must not quietly turn unknown into none."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp},
              env=_no_python_env(layout, 'python3() { return 127; }; export -f python3;'))
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout
    assert 'not bound to a session' not in r.stdout, r.stdout


def test_unbound_run_with_no_session_in_the_payload_is_checked(layout):
    """WHY: Known limit 15: a Stop payload without session_id gets neither exemption."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'app.py')
    r = _stop(layout, {'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_bound_run_with_no_session_in_the_payload_is_checked(layout):
    """WHY: Known limit 15: a payload with no session_id is not "another session": an empty id
    differs from the run's s1, so without the -n "$pay" guard a read-only stop would be exempt."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22', '--session', 's1')
    tp = _transcript(layout, 'Read', 'app.py')
    r = _stop(layout, {'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_unbound_run_does_not_block_a_read_only_session(layout):
    """WHY: brief acceptance "read-only plans never blocked": a run resumed without --session has no id,
    and a session that only reads (no source written) must not be held to its missing steps."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    assert 'session_id' not in json.loads(_state_path(layout).read_text())
    tp = _transcript(layout, 'Read', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': str(tp)})
    assert not _blocked(r), r.stdout
    assert '"systemMessage"' in r.stdout and 'not bound to a session' in r.stdout, r.stdout


def test_unbound_run_with_state_lacking_pipeline_status_stays_checked(layout):
    """WHY: the exemption needs state.json to carry pipeline_status; valid JSON without it is treated
    like a corrupt file (checked, fail closed), not as a run with no session id."""
    _chain(layout, stop_before='CODE_REVIEW')
    st = json.loads(_state_path(layout).read_text())
    st.pop('pipeline_status', None)
    st.pop('session_id', None)
    _state_path(layout).write_text(json.dumps(st))
    tp = _transcript(layout, 'Read', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert 'not bound to a session' not in r.stdout, r.stdout
    assert _blocked(r), r.stdout


def test_unbound_run_with_unreadable_transcript_stays_checked(layout):
    """WHY: the read-only exemption must rest on KNOWN writes. An unreadable transcript means this
    session's writes are unknown, not none; exempting it would let any session skip the order check."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    gone = layout.parent / 'no-such-transcript.jsonl'
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': str(gone)})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_paused_run_is_not_blocked(layout):
    """WHY: A paused run is a deliberate hold by the user, not a skipped step."""
    _chain(layout, stop_before='CODE_REVIEW')
    _patch_state(layout, pipeline_status='paused')
    r = _stop(layout)
    assert r.returncode == 0 and not _blocked(r), (r.stdout, r.stderr)
    assert NOT_FINISHED not in r.stdout and 'NOT VERIFIED' not in r.stdout, r.stdout


def test_phase5_does_not_block(layout):
    """WHY: D4: Phase 5 is notify-only for the order check."""
    _chain(layout, stop_before='CODE_REVIEW')
    (layout / '.aid' / 'state.json').write_text(json.dumps({'current_phase': 5}))
    r = _stop(layout)
    assert not _blocked(r), r.stdout
    # Notify-only, not silent: the missing steps still reach the user as a notice.
    assert '"systemMessage"' in r.stdout and 'Phase 5, not blocking' in r.stdout and 'CODE_REVIEW' in r.stdout, r.stdout


def test_aborted_run_is_not_blocked_and_a_new_develop_is(layout):
    """WHY: An aborted run is over; a new DEVELOP starts a checked run again."""
    _chain(layout, stop_before='CODE_REVIEW')
    _patch_state(layout, pipeline_status='aborted')
    r = _stop(layout)
    assert r.returncode == 0 and not _blocked(r), (r.stdout, r.stderr)
    _gate(layout, '--record', 'DEVELOP')
    r = _stop(layout)
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_non_boolean_enforce_order_fails_closed(layout):
    """WHY: A malformed enforce_order must fail closed, never switch the check off."""
    _chain(layout, stop_before='CODE_REVIEW')
    cfg_path = layout / '.aid' / 'pipeline' / 'config.json'
    cfg = json.loads(cfg_path.read_text())
    cfg['enforce_order'] = 'true'
    cfg_path.write_text(json.dumps(cfg))
    r = _stop(layout)
    assert _blocked(r) and 'enforce_order' in r.stdout, r.stdout


def test_unreadable_config_blocks_even_without_enforce_order(layout):
    """WHY: waiver W1-5 / Known limit 8: an unparsable config.json hides whether enforce_order is on, so
    the Stop fails closed for a running run, also in a project that never set the flag."""
    _chain(layout, stop_before='CODE_REVIEW')
    (layout / '.aid' / 'pipeline' / 'config.json').write_text('{ not json')
    r = _stop(layout)
    assert _blocked(r) and 'could not check the pipeline step order' in r.stdout, r.stdout


def test_hand_written_rows_do_not_satisfy_the_check(layout):
    """WHY: Rows without the gate stamp (what pre-T22 prompts told agents to write) do not count."""
    _chain(layout, stop_before='CODE_REVIEW')
    s = json.loads(_state_path(layout).read_text())
    s.setdefault('step_history', []).append({'step': 'CODE_REVIEW', 'result': 'PASS', 'task_id': 't22'})
    _write_state(layout, s)
    r = _stop(layout)
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_e2e_walk_every_step_the_hook_names_the_next_until_phase4_is_done(layout):
    """End to end: one project, the real gate and the real hook, every step of the pipeline in order.
    After each Phase 4 step the turn cannot end and the block names the NEXT step; once AR_ACCEPTANCE
    is recorded the turn may end; the Phase 5 steps and CERTIFICATION then complete the run."""
    names = [n for n, _ in CHAIN]
    for i, (name, args) in enumerate(CHAIN):
        _gate(layout, *args)
        r = _stop(layout)
        nxt = names[i + 1] if i + 1 < len(names) else None
        if names.index(name) < names.index('AR_ACCEPTANCE'):
            assert _blocked(r), (name, r.stdout)
            assert f'missing {nxt}' in r.stdout, (name, nxt, r.stdout)
        else:
            assert not _blocked(r), (name, r.stdout)
    s = json.loads(_state_path(layout).read_text())
    assert s['pipeline_status'] == 'completed' and s['completed_by'] == 'gate.mjs'
    assert [h['step'] for h in s['step_history']] == names


def _gate_rc(proj, *args):
    env = _gate_env(proj)
    return subprocess.run(['node', str(proj.parent / 'plugin' / 'skills' / 'pipeline-orchestrator' / 'gate.mjs'),
                           *args, '--root', str(proj)], capture_output=True, text=True, timeout=60, env=env)


def test_e2e_failure_paths_fix_loop_escalation_and_resolve(layout):
    """End to end, the failure side: a failing review loops through its fix step, a skipped step is
    refused, an exhausted cap escalates and blocks the turn, and only the user's resolve moves on."""
    _gate(layout, '--record', 'DEVELOP')
    low = json.dumps({'overall': 6.0})
    assert _gate_rc(layout, '--step', 'CODE_REVIEW', '--scores', low).returncode == 1        # FIX
    assert _gate_rc(layout, '--step', 'CODE_REVIEW', '--scores', low).returncode == 3        # needs FIX_CODE first
    assert _gate_rc(layout, '--record', 'AR_DESIGN', '--result', 'DONE').returncode == 3     # skip refused
    r = _stop(layout)
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout
    cap = json.loads((layout / '.aid' / 'pipeline' / 'config.json').read_text())['max_iterations']['code_review']
    for _ in range(cap - 1):
        _gate(layout, '--record', 'FIX_CODE')
        assert _gate_rc(layout, '--step', 'CODE_REVIEW', '--scores', low).returncode == 1
    _gate(layout, '--record', 'FIX_CODE')
    assert _gate_rc(layout, '--step', 'CODE_REVIEW', '--scores', low).returncode == 2        # cap spent
    r = _stop(layout)
    assert _blocked(r) and 'ESCALATED' in r.stdout and '--resolve' in r.stdout, r.stdout
    reason = next(json.loads(x) for x in r.stdout.splitlines() if '"decision"' in x)['reason']
    assert '"accept"' in reason and '"stop"' in reason, reason   # the keywords the user can resolve with
    assert _gate_rc(layout, '--record', 'AR_DESIGN', '--result', 'DONE').returncode == 2     # open escalation
    assert _gate_rc(layout, '--resolve', 'keep working: smaller fix').returncode == 0
    assert json.loads(_state_path(layout).read_text())['iterations']['code_review'] == 0     # fresh rounds
    assert _gate_rc(layout, '--step', 'CODE_REVIEW', '--scores', json.dumps({'overall': 9.6})).returncode == 3  # fix first
    _gate(layout, '--record', 'FIX_CODE')
    _gate(layout, '--step', 'CODE_REVIEW', '--scores', json.dumps({'overall': 9.6}))
    r = _stop(layout)
    assert _blocked(r) and 'missing AR_DESIGN' in r.stdout, r.stdout


_CORRUPT_STATES = ['{"pipeline_status": "runn', 'null', '[]', '"x"']   # unparseable, or JSON but not an object


@pytest.mark.parametrize('body', _CORRUPT_STATES)
def test_corrupt_state_json_fails_closed_not_silently_open(layout, body):
    """WHY: the hook read the status with a parser that prints nothing on a parse error, so a corrupt
    state.json skipped the whole order check without a word; gate.mjs itself fails closed on it. A file
    that parses but is not an object (null, [], "x") read as "no DEVELOP" (exit 4) and let the turn end."""
    _chain(layout, stop_before='CODE_REVIEW')
    _state_path(layout).write_text(body)
    r = _stop(layout)
    assert _blocked(r) and 'could not check the pipeline step order' in r.stdout, r.stdout


@pytest.mark.parametrize('body', _CORRUPT_STATES)
def test_corrupt_state_json_is_checked_even_for_a_known_read_only_session(layout, body):
    """WHY: a corrupt state.json also reads as "no session id"; with a readable transcript and no writes
    the read-only exemption would apply, so only the parseable-file condition keeps it fail-closed."""
    _chain(layout, stop_before='CODE_REVIEW')
    _state_path(layout).write_text(body)
    tp = _transcript(layout, 'Read', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'could not check the pipeline step order' in r.stdout, r.stdout


def test_cut_off_order_check_with_no_changed_source_is_reported_not_silent(layout):
    """WHY: with nothing changed (code already committed) the hook exited before printing NOT
    VERIFIED, so a timed-out or crashed order check ended the turn without a word."""
    _chain(layout, stop_before='CODE_REVIEW')
    r = _stop(layout, env='DEV_GATE_BUDGET=0')
    assert not _blocked(r), r.stdout
    assert '"systemMessage"' in r.stdout and 'NOT VERIFIED' in r.stdout and 'pipeline-order' in r.stdout, r.stdout


def test_missing_gate_mjs_and_hand_written_completed_is_not_verified_either(layout):
    """WHY: without gate.mjs a hand-written "completed" (still a running run) ended the turn without a word."""
    _chain(layout, stop_before='CODE_REVIEW')
    _patch_state(layout, pipeline_status='completed')
    (layout.parent / 'plugin' / 'skills' / 'pipeline-orchestrator' / 'gate.mjs').unlink()
    r = _stop(layout)
    assert not _blocked(r), r.stdout
    assert '"systemMessage"' in r.stdout and 'NOT VERIFIED' in r.stdout and 'pipeline-order' in r.stdout, r.stdout


def test_missing_gate_mjs_and_gate_stamped_completed_is_quiet(layout):
    """WHY: a run CERTIFICATION stamped is finished; a missing gate.mjs must not report it as unverified."""
    _chain(layout)
    (layout.parent / 'plugin' / 'skills' / 'pipeline-orchestrator' / 'gate.mjs').unlink()
    r = _stop(layout)
    assert not _blocked(r) and 'NOT VERIFIED' not in r.stdout, r.stdout


@pytest.mark.parametrize('sid', ['.hidden', 'a b', 'x;rm -rf ~', '$(id)', 'a' * 129])
def test_unsafe_session_id_never_reaches_the_suggested_command(layout, sid):
    """WHY: the payload session id is copied into a command the agent may run; an id gate.mjs PLAIN_NAME
    refuses (leading dot, shell characters, over 128 characters) is left out, and the block still fires."""
    tp = _transcript(layout, 'Write', 'app.py')
    r = _stop(layout, {'session_id': sid, 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'no DEVELOP is recorded' in r.stdout, r.stdout
    assert '--session' not in r.stdout, r.stdout


def test_mixed_aid_and_source_writes_count_as_source_work(layout):
    """WHY: only .aid/ paths are filtered; one real source write among them still ends the exemption."""
    _chain(layout, stop_before='CODE_REVIEW')
    tp = _transcript(layout, 'Write', '.aid/qa/x.md', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_missing_gate_mjs_reports_order_not_verified(layout):
    """WHY: without node or gate.mjs the whole order check was skipped with no note at all."""
    _chain(layout, stop_before='CODE_REVIEW')
    (layout.parent / 'plugin' / 'skills' / 'pipeline-orchestrator' / 'gate.mjs').unlink()
    r = _stop(layout)
    assert not _blocked(r), r.stdout   # fail-open by design (Known limit 4), but never silent
    assert '"systemMessage"' in r.stdout and 'NOT VERIFIED' in r.stdout and 'pipeline-order' in r.stdout, r.stdout


def test_phase5_fail_closed_check_is_a_notice_not_a_block(layout):
    """WHY: D4 - in Phase 5 even the fail-closed result (corrupt state.json) is a notice, never a block."""
    _chain(layout, stop_before='CODE_REVIEW')
    (layout / '.aid' / 'state.json').write_text(json.dumps({'current_phase': 5}))
    _state_path(layout).write_text('{"pipeline_status": "runn')
    r = _stop(layout)
    assert not _blocked(r), r.stdout
    assert 'Phase 5, not blocking' in r.stdout and 'could not check the pipeline step order' in r.stdout, r.stdout


def test_numeric_session_id_is_compared_not_dropped(layout):
    """WHY: _json_str printed nothing for a number, so a numeric session_id read as "no session" and
    another session's run was checked (and blocked) as if it were this one's."""
    _chain(layout, stop_before='CODE_REVIEW')
    _patch_state(layout, session_id=123)
    same = _stop(layout, {'session_id': '123', 'cwd': str(layout)})
    assert _blocked(same) and NOT_FINISHED in same.stdout, same.stdout
    other = _stop(layout, {'session_id': '124', 'cwd': str(layout)})
    assert not _blocked(other) and 'another session' in other.stdout, other.stdout


def test_python_fallback_reads_a_numeric_session_without_node(layout):
    """WHY: with no node the hook reads JSON through its python fallback; that path must compare a
    numeric session_id too, or another session's run blocks this session's Stop."""
    _chain(layout, stop_before='CODE_REVIEW')
    _patch_state(layout, session_id=123)
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60)
    (layout / 'app.py').write_text('x = 1\n')
    future = time.time() + 60
    os.utime(layout / 'app.py', (future, future))              # newer than state.json
    strip = 'PATH="$(IFS=:; for d in $PATH; do [ -x "$d/node" ] || [ -x "$d/node.exe" ] || printf "%s:" "$d"; done)"'
    probe = subprocess.run([BASH, '-c', f'{strip}; command -v node; command -v python || command -v python3'],
                           capture_output=True, text=True, timeout=60)
    lines = probe.stdout.split()
    if not lines or 'node' in lines[0] or not any('python' in x for x in lines):
        pytest.skip('cannot strip node from PATH while keeping python and bash here')
    r = _stop(layout, {'session_id': '124', 'cwd': str(layout)}, env=f'SKIP_UI_GATE=1 {strip}')
    assert not _blocked(r), r.stdout
    assert 'STALE' in r.stdout and 'another session' in r.stdout, r.stdout


def test_json_str_python_branch_prints_a_number_whatever_the_path_layout():
    """WHY: the python branch of _json_str runs only without node; this covers it on every host by
    making `command -v node` fail inside the hook's own function (no PATH surgery, no skip)."""
    hook = HOOK.replace(os.sep, "/")
    script = r'''eval "$(sed -n '/^_json_str() {/,/^}/p' "$1")"
command() { [ "$1" = -v ] && [ "$2" = node ] && return 1; builtin command "$@"; }
printf '{"session_id": 123}' | _json_str session_id; echo "|"
printf '{"session_id": 1.0}' | _json_str session_id; echo "|"
printf '{"flag": true}' | _json_str flag; echo "|"
printf '{"name": "s1"}' | _json_str name'''
    r = subprocess.run([BASH, '-c', script, 'x', hook], capture_output=True, text=True, timeout=60)
    # number -> its digits as node prints them (1.0 -> "1"), a bool -> nothing, a string -> itself
    assert r.stdout.replace('\n', '').split('|') == ['123', '1', '', 's1'], (r.stdout, r.stderr)


def test_legacy_project_without_node_gets_no_order_notice(layout):
    """WHY: a legacy project's step order was never checked, so a host without node must not report it as
    "NOT VERIFIED" (the pre-T22 hook printed nothing there)."""
    _legacy(layout)
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    no_node = 'command() { [ "$1" = -v ] && [ "$2" = node ] && return 1; builtin command "$@"; }; export -f command;'
    r = _stop(layout, env=no_node)
    assert r.returncode == 0 and not _blocked(r), r.stdout
    assert 'pipeline-order' not in r.stdout, r.stdout


def test_enforced_project_without_node_is_reported_not_verified(layout):
    """WHY: the twin of the legacy no-node test: with enforce_order on and no node the order check cannot
    run, and the user must be told (Known limit 9). It also shows the legacy test's silence is a decision
    of the hook, not a hook that stopped early."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    no_node = 'command() { [ "$1" = -v ] && [ "$2" = node ] && return 1; builtin command "$@"; }; export -f command;'
    r = _stop(layout, env=no_node)
    assert r.returncode == 0 and not _blocked(r), r.stdout
    assert 'pipeline-order' in r.stdout, r.stdout


@pytest.mark.parametrize('explicit_false', [False, True])
def test_legacy_project_with_cut_off_order_check_gets_no_order_notice(layout, explicit_false):
    """WHY: a legacy project's step order was never checked, so an order check cut off by the time budget
    must not report it as "NOT VERIFIED: pipeline-order" (the pre-T22 hook printed nothing there)."""
    _legacy(layout, explicit_false)
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    r = _stop(layout, env='DEV_GATE_BUDGET=0')
    assert r.returncode == 0 and not _blocked(r), r.stdout
    assert 'pipeline-order' not in r.stdout, r.stdout


@pytest.mark.parametrize('legacy', [True, False], ids=['legacy', 'enforced'])
def test_order_check_spawns_gate_only_for_enforced_projects(layout, tmp_path, legacy):
    """WHY: section 0c is skipped as a whole for a legacy project, so a legacy Stop spends no node start-up
    of the shared time budget on an order check it never had. A node wrapper logs every call; the enforced
    row proves the wrapper sees the order check when it does run."""
    if legacy:
        _legacy(layout)
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    log = tmp_path / 'node-calls.log'
    wrap = (f'node() {{ printf "%s\\n" "$*" >> {shlex.quote(log.as_posix())}; command node "$@"; }}; export -f node; '
            'export DEV_GATE_NO_TIMEOUT_BIN=1;')
    r = _stop(layout, env=wrap)
    calls = log.read_text() if log.exists() else ''
    if legacy:
        assert '--check-complete' not in calls, calls
        assert r.returncode == 0 and not _blocked(r), r.stdout
    else:
        assert '--check-complete' in calls, calls
        assert _blocked(r) and 'CODE_REVIEW' in r.stdout, r.stdout  # blocked by the order check: it names the missing step


_NO_RUNTIME = ('command() { [ "$1" = -v ] && case "$2" in node|python|python3) return 1;; esac; builtin command "$@"; }; '
               'node() { return 127; }; python() { return 127; }; python3() { return 127; }; '
               'export -f command node python python3;')


@pytest.mark.parametrize('status', ['running', 'paused'])
def test_legacy_project_with_no_node_and_no_python_stays_silent(layout, status):
    """WHY: with neither node nor python the hook cannot parse config.json; a legacy project must still get
    no "NOT VERIFIED: pipeline-order" notice on every Stop (the pre-T22 hook printed nothing there)."""
    _legacy(layout)
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    if status != 'running':
        _patch_state(layout, pipeline_status=status)
    r = _stop(layout, env=f'export CLAUDE_PROJECT_DIR={shlex.quote(layout.as_posix())}; {_NO_RUNTIME}')
    assert r.returncode == 0 and not _blocked(r), r.stdout
    assert 'pipeline-order' not in r.stdout, r.stdout


def test_enforced_project_with_no_node_and_no_python_is_still_reported_not_verified(layout):
    """WHY: the text-match fallback must not turn an enforce_order project into a legacy one: with no
    runtime its order check cannot run, and the user must keep hearing that (Known limit 9)."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    r = _stop(layout, env=f'export CLAUDE_PROJECT_DIR={shlex.quote(layout.as_posix())}; {_NO_RUNTIME}')
    assert r.returncode == 0 and not _blocked(r), r.stdout
    assert 'pipeline-order' in r.stdout, r.stdout


_ENFORCE_CASES = [
    ('{"enforce_order": true}', 'on'), ('{"enforce_order":\n true}', 'on'),
    ('{"enforce_order": false}', 'off'), ('{}', 'off'), ('[1]', 'off'), (None, 'off'),
    ('{"x": {"enforce_order": true}}', 'off'), ('{"enforce_order": true, "enforce_order": false}', 'off'),
    ('{"enforce_order": null}', 'err'), ('{"enforce_order": "true"}', 'err'), ('{"enforce_order": 1}', 'err'),
    ('{"enforce_order": NaN}', 'err'), ('{ not json', 'err'), (chr(0xFEFF) + '{"enforce_order": true}', 'err'),
    ('DIR', 'err'),
    # Invalid UTF-8 in an unrelated value: node's toString('utf8') replaces the byte and parses, so must python.
    (b'{"note": "\xff", "enforce_order": true}', 'on'), (b'{"note": "\xff"}', 'off'),
]


@pytest.mark.parametrize('use_node', [True, False])
@pytest.mark.parametrize('text, mode', _ENFORCE_CASES)
def test_enforce_mode_reads_the_config_like_gate_mjs(tmp_path, text, mode, use_node):
    """WHY: the hook picks the legacy or the T22 session rule from enforce_order; it must read the flag as
    gate.mjs does (JSON.parse, top-level key, non-boolean = error), with node and on a node-less host,
    or a legacy project changes behaviour or a bad config is exempted instead of failing closed."""
    cfg = tmp_path / '.aid' / 'pipeline' / 'config.json'
    cfg.parent.mkdir(parents=True)
    if text == 'DIR':
        cfg.mkdir()
    elif text is not None:
        cfg.write_bytes(text if isinstance(text, bytes) else text.encode('utf-8'))
    hook = HOOK.replace(os.sep, "/")
    hide = '' if use_node else 'command() { [ "$1" = -v ] && [ "$2" = node ] && return 1; builtin command "$@"; }'
    script = f'''eval "$(sed -n '/^_py() {{/p; /^_enforce_mode() {{/,/^}}/p' "$1")"
{hide}
ROOT="$2" _enforce_mode'''
    r = subprocess.run([BASH, '-c', script, 'x', hook, tmp_path.as_posix()], capture_output=True, text=True, timeout=60)
    assert r.stdout == mode, (r.stdout, r.stderr)
    # The producer itself on the same config: the expected column above must be what gate.mjs decides,
    # so a later change to enforcedOf / --if-enforced turns this red instead of leaving the table stale.
    g = subprocess.run(['node', os.path.join(ORCH, 'gate.mjs'), '--check-complete', '--before', 'API_TESTS',
                        '--if-enforced', '--root', str(tmp_path)],
                       capture_output=True, text=True, timeout=60, env=_gate_env(tmp_path))
    # on = exit 4 (enforced, no DEVELOP recorded yet in this bare project); any other exit is not a decision.
    from_gate = ('off' if 'enforce_order is off' in g.stdout + g.stderr
                 else {3: 'err', 4: 'on'}.get(g.returncode, 'unexpected exit %d' % g.returncode))
    assert from_gate == mode, (g.returncode, g.stdout, g.stderr)


# The text-match branch (neither node nor python). It knowingly differs from gate.mjs on the last three
# rows: it cannot parse, so a bad config reads off and a nested key reads on (SKILL.md Known limit 15).
_TEXT_MATCH_CASES = [
    ('{"enforce_order": true}', 'on'), ('{"enforce_order":\n true}', 'on'),
    ('{"enforce_order": false}', 'off'), ('{}', 'off'), (None, 'off'),
    ('{"enforce_order": 1}', 'off'), ('{ not json', 'off'), ('{"x": {"enforce_order": true}}', 'on'),
]


@pytest.mark.parametrize('text, mode', _TEXT_MATCH_CASES)
def test_enforce_mode_text_match_without_any_runtime(tmp_path, text, mode):
    """WHY: on a host with no node and no python the hook still has to tell a legacy project from an
    enforced one, or a legacy project gets T22 notices; the documented differences from gate.mjs are
    pinned here so they cannot change unnoticed."""
    cfg = tmp_path / '.aid' / 'pipeline' / 'config.json'
    cfg.parent.mkdir(parents=True)
    if text is not None:
        cfg.write_bytes(text.encode('utf-8'))
    hook = HOOK.replace(os.sep, "/")
    script = f'''eval "$(sed -n '/^_py() {{/p; /^_enforce_mode() {{/,/^}}/p' "$1")"
{_NO_RUNTIME}
ROOT="$2" _enforce_mode'''
    r = subprocess.run([BASH, '-c', script, 'x', hook, tmp_path.as_posix()], capture_output=True, text=True, timeout=60)
    assert r.stdout == mode, (r.stdout, r.stderr)


def test_hook_brief_lookup_never_follows_a_dotdot_task_id(layout):
    """WHY: the hook builds .aid/pipeline/<current_task_id>/brief.md itself; a ".." id must fall back
    to the task folders, never watch .aid/brief.md (the gate has its own copy of this guard)."""
    _chain(layout, stop_before='API_TESTS')
    (layout / '.aid' / 'state.json').write_text(json.dumps({'current_phase': 5}))
    _patch_state(layout, current_task_id='..')
    (layout / '.aid' / 'brief.md').write_text('# not a task brief\n')
    (layout / '.aid' / 'brief.sha256').write_text('0' * 64 + '\n')
    (layout / '.aid' / 'pipeline' / 't22' / 'brief.sha256').write_text('0' * 64 + '\n')
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60)
    (layout / 'app.py').write_text('x = 1\n')
    r = _stop(layout, env='SKIP_UI_GATE=1')
    assert 't22/brief.md' in r.stdout and '../brief.md' not in r.stdout, r.stdout


def test_hook_brief_lookup_refuses_a_task_id_longer_than_the_gate_accepts(layout):
    """WHY: the hook and gate.mjs PLAIN_NAME must accept exactly the same task ids; a 129-character id the
    gate would refuse must not pick which brief the tamper check watches."""
    _chain(layout, stop_before='API_TESTS')
    long_id = 'z' * 129                                                      # sorts after t22
    (layout / '.aid' / 'pipeline' / long_id).mkdir()
    (layout / '.aid' / 'pipeline' / long_id / 'brief.md').write_text('# too long\n')
    (layout / '.aid' / 'pipeline' / long_id / 'brief.sha256').write_text('0' * 64 + '\n')
    _patch_state(layout, current_task_id=long_id)
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60, check=True)
    (layout / 'app.py').write_text('x = 1\n')
    r = _stop(layout, env='SKIP_UI_GATE=1')
    assert long_id not in r.stdout and 'MODIFIED mid-run' not in r.stdout, r.stdout
    assert (layout / '.aid' / 'pipeline' / 't22' / 'brief.sha256').exists(), 'the fallback watched t22'


def test_a_run_untouched_for_6h_is_not_blocked(layout):
    """WHY: an abandoned run must not block every later Stop in the project forever; after 6 h without a
    gate write the run is stale and the user is told instead."""
    _chain(layout, stop_before='CODE_REVIEW')
    old = os.path.getmtime(_state_path(layout)) - 7 * 3600
    os.utime(_state_path(layout), (old, old))
    r = _stop(layout)
    assert NOT_FINISHED not in r.stdout and not _blocked(r), r.stdout
    assert '"systemMessage"' in r.stdout and 'STALE' in r.stdout and '6 hours' in r.stdout, r.stdout


def test_brief_tamper_check_watches_the_current_tasks_brief(layout):
    """WHY: a changed brief moves the acceptance target unseen, so the live brief must be the one watched.
    With several task folders, the tamper check hashes the CURRENT task's brief (it used to take
    whichever folder sorted first, so the live brief was never watched)."""
    pipe = layout / '.aid' / 'pipeline'
    (pipe / 'a-older').mkdir()
    (pipe / 'a-older' / 'brief.md').write_text('# older\n')
    import hashlib
    older = hashlib.sha256((pipe / 'a-older' / 'brief.md').read_bytes()).hexdigest()
    (pipe / 'a-older' / 'brief.sha256').write_text(older + '\n')
    (pipe / 't22' / 'brief.sha256').write_text('0' * 64 + '\n')              # t22's brief "changed"
    _chain(layout, stop_before='API_TESTS')                                   # C7 satisfied
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60)        # changed files come from git
    (layout / 'app.py').write_text('x = 1\n')                                 # a changed source file
    r = _stop(layout, env='SKIP_UI_GATE=1')
    assert 'MODIFIED mid-run' in r.stdout and 't22/brief.md' in r.stdout, r.stdout


def test_phase5_notice_survives_a_tampered_brief_and_is_not_called_validated(layout):
    """WHY: one notice must not hide the other, and "Validated" on an unfinished task would be a false pass.
    Phase 5 with steps missing AND a changed brief: both notices reach the user, and the message
    never says 'Validated' while steps are missing."""
    _chain(layout, stop_before='CODE_REVIEW')
    (layout / '.aid' / 'state.json').write_text(json.dumps({'current_phase': 5}))
    (layout / '.aid' / 'pipeline' / 't22' / 'brief.sha256').write_text('0' * 64 + '\n')
    subprocess.run(['git', 'init', '-q'], cwd=str(layout), timeout=60)
    (layout / 'app.py').write_text('x = 1\n')
    # The hook compares whole-second mtimes; pin app.py to state.json's time so a slow run cannot push
    # it into the next second and onto the freshness branch (this test is about the order notice).
    st = _state_path(layout).stat()
    os.utime(layout / 'app.py', (st.st_atime, st.st_mtime))
    r = _stop(layout, env='SKIP_UI_GATE=1')
    assert not _blocked(r), r.stdout
    assert 'Phase 5, not blocking' in r.stdout and 'MODIFIED mid-run' in r.stdout, r.stdout
    assert 'Validated:' not in r.stdout, r.stdout
    assert 'pipeline steps are still missing' in r.stdout, r.stdout


def _transcript(proj, tool, *rels):
    """A Claude Code transcript with one tool_use of `tool` per path in rels (the shape the hook parses)."""
    lines = []
    for rel in rels:
        target = proj / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('x = 1\n')
        lines.append(json.dumps({'message': {'content': [{'type': 'tool_use', 'name': tool,
                                                          'input': {'file_path': str(target)}}]}}))
    tp = proj.parent / 'transcript.jsonl'
    tp.write_text('\n'.join(lines) + '\n')
    return str(tp)


def test_gate_events_go_to_the_fixture_home_not_the_real_one(layout):
    """WHY: gate.mjs logs every step to ~/.claude/loop-events.jsonl, which the dashboard reads; test runs
    once added about 1600 fake events to the machine's real file. Only scored --step calls log."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    _gate(layout, '--step', 'CODE_REVIEW', '--scores', '{"overall": 9.6}')
    log = layout.parent / 'home' / '.claude' / 'loop-events.jsonl'
    events = [json.loads(line) for line in log.read_text().splitlines()]
    assert [(e['project'], e['step'], e['result']) for e in events] == [(str(layout), 'CODE_REVIEW', 'PASS')], events


@pytest.mark.skipif(subprocess.run([BASH, '-c', "python -c ''"], capture_output=True).returncode != 0,
                    reason='needs a python that runs in bash')
def test_python_is_used_when_python3_is_a_store_stub(layout):
    """WHY: Known limit 14, "python is tried first": a python.org install has a working `python` while
    `python3` is the Store alias stub (exit 9009); calling python3 unprobed would make every read-only
    session's writes unknown and block it."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp},
              env='python3() { return 9009; }; export -f python3;')
    assert r.returncode == 0 and not _blocked(r), r.stdout
    assert 'not bound to a session' in r.stdout, r.stdout


@pytest.mark.parametrize('rel', ['../elsewhere/app.py', '../projx/app.py'])
def test_a_write_in_a_sibling_folder_with_the_same_name_prefix_is_not_this_sessions_write(layout, rel):
    """WHY: containment is by path component, not by string prefix: `proj` must not contain `projx`."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22', '--session', 's1')
    tp = _transcript(layout, 'Edit', rel)
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert r.returncode == 0 and not _blocked(r) and 'another session' in r.stdout, r.stdout


def test_a_file_written_then_deleted_is_not_this_sessions_write(layout):
    """WHY: only files that still exist count as this session's source; a scratch file written and
    removed again must not end another session's read-only exemption."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22', '--session', 's1')
    tp = _transcript(layout, 'Write', 'gone.py')
    (layout / 'gone.py').unlink()
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert r.returncode == 0 and not _blocked(r) and 'another session' in r.stdout, r.stdout


def test_notebook_edit_counts_as_this_sessions_write(layout):
    """WHY: Claude Code's NotebookEdit passes notebook_path, not file_path; reading only file_path made
    notebook edits invisible, so a session that changed a notebook counted as read-only."""
    nb = layout / 'analysis.ipynb'
    nb.write_text('{}\n')
    tp = layout.parent / 'transcript.jsonl'
    tp.write_text(json.dumps({'message': {'content': [{'type': 'tool_use', 'name': 'NotebookEdit',
                                                       'input': {'notebook_path': str(nb)}}]}}) + '\n')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': str(tp)})
    assert _blocked(r) and 'no DEVELOP is recorded' in r.stdout and 'analysis.ipynb' in r.stdout, r.stdout


@pytest.mark.skipif(os.name != 'nt', reason='drive letters are a Windows path form')
def test_drive_letter_case_in_the_transcript_still_counts_the_write(layout):
    """WHY: Windows commonpath returns the prefix in the first path's case; a transcript path with a
    lower-case drive letter (c:\\ vs C:\\) dropped every write, so a writing session looked read-only."""
    src = layout / 'app.py'
    src.write_text('x = 1\n')
    p = str(src)
    flipped = p[0].swapcase() + p[1:]
    assert flipped[0] != str(layout)[0] and flipped[0].isalpha(), 'the drive letter case really differs'
    tp = layout.parent / 'transcript.jsonl'
    tp.write_text(json.dumps({'message': {'content': [{'type': 'tool_use', 'name': 'Write',
                                                       'input': {'file_path': flipped}}]}}) + '\n')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': str(tp)})
    assert _blocked(r) and 'no DEVELOP is recorded' in r.stdout and 'app.py' in r.stdout, r.stdout


def test_task_never_started_but_this_session_wrote_source_blocks(layout):
    """WHY: code written without ever starting the pipeline is the exact skip T22 exists to stop.
    Plan C7: a running task with no DEVELOP recorded, while this session wrote code -> the
    pipeline never started for that code; the turn may not end quietly."""
    tp = _transcript(layout, 'Write', 'app.py')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'no DEVELOP is recorded' in r.stdout and 'app.py' in r.stdout, r.stdout
    # The suggested recovery binds the run to this session: run it (task id filled in) and read the state.
    reason = next(json.loads(x) for x in r.stdout.splitlines() if '"decision"' in x)['reason']
    m = re.search(r'--record DEVELOP --task <task_id> --session ([A-Za-z0-9._-]+)', reason)
    assert m, reason
    _gate(layout, '--record', 'DEVELOP', '--task', 't22', '--session', m.group(1))
    assert json.loads(_state_path(layout).read_text())['session_id'] == 's1'


def test_a_file_written_twice_is_listed_once(layout):
    """WHY: the block names the files this session wrote; a file edited twice must appear once."""
    tp = _transcript(layout, 'Write', 'app.py', 'app.py')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': tp})
    reason = next(json.loads(x) for x in r.stdout.splitlines() if '"decision"' in x)['reason']
    assert 'no DEVELOP is recorded' in reason and reason.count('app.py') == 1, reason


@pytest.mark.parametrize('sid', ['a' * 128, '0f8fad5b-d9cb-469f-a165-70867728950e', 's.1'])
def test_valid_session_id_reaches_the_suggested_command(layout, sid):
    """WHY: the other side of the filter - every id gate.mjs PLAIN_NAME accepts (a real UUID, exactly
    128 characters, a dot inside) must reach the command, or real sessions lose their binding."""
    tp = _transcript(layout, 'Write', 'app.py')
    r = _stop(layout, {'session_id': sid, 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r), r.stdout
    reason = next(json.loads(x) for x in r.stdout.splitlines() if '"decision"' in x)['reason']
    m = re.search(r'--record DEVELOP --task <task_id> --session ([A-Za-z0-9._-]+)', reason)
    assert m and m.group(1) == sid, reason


def test_task_never_started_in_phase5_is_a_notice_not_a_block(layout):
    """WHY: blocking in Phase 5 would stall release work the owner decided to only be told about (D4).
    Phase 5 is notify-only for the never-started rule too: the user hears it, the turn ends."""
    (layout / '.aid' / 'state.json').write_text(json.dumps({'current_phase': 5}))
    tp = _transcript(layout, 'Write', 'app.py')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': tp}, env='SKIP_UI_GATE=1')
    assert not _blocked(r), r.stdout
    assert 'Phase 5, not blocking' in r.stdout and 'no DEVELOP is recorded' in r.stdout, r.stdout


def test_task_never_started_and_read_only_session_is_not_blocked(layout):
    """WHY: the brief promises read-only work is never blocked; a question in a project with a stuck run
    must still end its turn. The same state after a read-only turn (Read, no Write) is never blocked."""
    tp = _transcript(layout, 'Read', 'app.py')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': tp})
    assert r.returncode == 0 and not _blocked(r), (r.stdout, r.stderr)
    assert NOT_FINISHED not in r.stdout and 'NOT VERIFIED' not in r.stdout, r.stdout


def test_hand_written_escalated_with_nothing_open_is_still_checked(layout):
    """WHY: otherwise an agent ends a turn with steps missing by writing one status word itself.
    Pre-T22 prompts told agents to write "escalated" themselves; with no open ESCALATION.json that
    status is not an escalation, so the missing steps still block."""
    _chain(layout, stop_before='CODE_REVIEW')
    _patch_state(layout, pipeline_status='escalated')
    r = _stop(layout)
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_bypass_hint_never_reaches_the_agent(layout):
    """WHY: A block that teaches the agent how to switch the gate off is not a gate (A-28)."""
    _chain(layout, stop_before='CODE_REVIEW')
    r = _stop(layout)
    assert _blocked(r) and 'SKIP_PIPELINE_GATE' not in r.stdout


# ── 3.1.3 U6: a subagent's writes are this session's writes (enforce_order only) ──

def _subagent_transcript(tp, rel_dir, proj, tool, *rels):
    """A subagent transcript the way Claude Code writes it: <parent transcript stem>/subagents/[...]/agent-*.jsonl."""
    d = os.path.join(os.path.splitext(tp)[0], 'subagents', *rel_dir)
    os.makedirs(d, exist_ok=True)
    lines = []
    for rel in rels:
        target = proj / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text('x = 1\n')
        lines.append(json.dumps({'message': {'content': [{'type': 'tool_use', 'name': tool, 'input': {'file_path': str(target)}}]}}))
    with open(os.path.join(d, 'agent-a1.jsonl'), 'w') as fh:
        fh.write('\n'.join(lines) + '\n')


@pytest.mark.parametrize('git', [False, True], ids=['no-git', 'git'])
@pytest.mark.parametrize('nest', [(), ('workflows', 'wf_1')], ids=['task-agent', 'workflow-agent'])
def test_subagent_write_ends_the_read_only_exemption_of_an_unbound_run(layout, nest, git):
    """WHY: a Task/Agent subagent's Write/Edit calls are not in the parent transcript, so a session that wrote
    all its source through subagents looked read-only and its unbound run was never order-checked. The
    exemption reads the transcript in a git project too (git only supplies the language checks' file list)."""
    if git:
        subprocess.run(['git', 'init', '-q'], cwd=layout, check=True)
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'notes.py')
    _subagent_transcript(tp, nest, layout, 'Edit', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_subagent_read_handles_glob_characters_in_the_transcript_path(layout):
    """WHY: the transcript path comes from the user's home folder; a [, * or ? in it is part of the name. Read
    as a glob pattern, `[x]` matches only the single letter x, so the subagent read found nothing and a
    session that wrote through subagents looked read-only again."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp0 = _transcript(layout, 'Read', 'notes.py')
    odd = layout.parent / 'home [x]'
    odd.mkdir()
    tp = str(odd / 'session.jsonl')
    shutil.copy(tp0, tp)
    _subagent_transcript(tp, (), layout, 'Edit', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'missing CODE_REVIEW' in r.stdout, r.stdout


def test_only_agent_transcripts_in_the_subagents_folder_count(layout):
    """WHY: Claude Code names a subagent's transcript agent-*.jsonl; any other .jsonl in that folder (a tool's
    own log, a stray copy) is not a subagent of this session and must not end the read-only exemption."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'notes.py')
    _subagent_transcript(tp, (), layout, 'Edit', 'app.py')
    d = os.path.join(os.path.splitext(tp)[0], 'subagents')
    os.replace(os.path.join(d, 'agent-a1.jsonl'), os.path.join(d, 'notes-a1.jsonl'))
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp})
    assert not _blocked(r) and 'not bound to a session' in r.stdout, r.stdout


@pytest.mark.parametrize('killer', ['', 'export DEV_GATE_NO_TIMEOUT_BIN=1;'], ids=['timeout-bin', 'watchdog'])
def test_another_sessions_subagent_writes_do_not_count(layout, killer):
    """WHY: subagent transcripts live under the session's own transcript stem; another session's folder
    must not end this session's read-only exemption. Run through both time-budget paths: a read that
    finishes in time must come back as "no writes", not as unknown (which would keep the run checked)."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'notes.py')
    other = os.path.join(os.path.dirname(tp), 'other-session.jsonl')
    _subagent_transcript(other, (), layout, 'Edit', 'app.py')
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp}, env=killer)
    assert not _blocked(r) and 'not bound to a session' in r.stdout, r.stdout


@pytest.mark.parametrize('sibling', [False, True], ids=['alone', 'with-unreadable-sibling'])
def test_no_git_a_subagent_syntax_error_is_checked(layout, sibling):
    """WHY: in a project with no git the language checks get their changed-file list from the transcript
    read; a file a subagent broke must reach py_compile like one the session wrote itself, or a certified
    run ends its turn on a syntax error nobody checked. One subagent transcript that cannot be opened
    (removed between glob and open; here a folder with the transcript's name) must not hide the others."""
    _chain(layout)   # certified: the order check passes, so only the language checks can block
    tp = _transcript(layout, 'Read', 'notes.py')
    _subagent_transcript(tp, (), layout, 'Write', 'bad.py')
    if sibling:
        # 'agent-00' sorts before the real 'agent-a1', so the bad one is met first and must not end the read
        os.makedirs(os.path.join(os.path.splitext(tp)[0], 'subagents', 'agent-00.jsonl'))
    (layout / 'bad.py').write_text('def broken(:\n')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'Python syntax error' in r.stdout and 'bad.py' in r.stdout, r.stdout


@pytest.mark.parametrize('mode', ['off', 'err'])
def test_without_enforce_order_subagent_transcripts_are_not_read(layout, mode):
    """WHY: the subagent read is part of the enforce_order rules only; in a legacy project (off) and with a
    config the hook cannot judge (err) subagent transcripts do not change the Stop outcome: it is the same
    with or without them. (This compares the hook with itself; the diff against the 3.1.2 hook is the one-off
    parity run, 144 cases, 0 diffs, kept with the PHASE_GATE evidence.) The subagent's file has a syntax error,
    so a subagent read that leaked into these modes would have to change the outcome (py_compile would block)."""
    _chain(layout)   # certified, so neither mode blocks on the step order and the language checks run
    cfg = layout / '.aid' / 'pipeline' / 'config.json'
    c = json.loads(cfg.read_text())
    if mode == 'off':
        c.pop('enforce_order', None)
    else:
        c['enforce_order'] = 'yes'   # not a boolean: the hook cannot judge it (written after CERTIFICATION, which gate.mjs would refuse)
    cfg.write_text(json.dumps(c))
    tp = _transcript(layout, 'Read', 'notes.py')
    (layout / 'bad.py').write_text('def broken(:\n')   # exists in both runs; only the subagent transcript differs
    payload = {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp}
    without = _stop(layout, payload)
    _subagent_transcript(tp, (), layout, 'Write', 'bad.py')
    (layout / 'bad.py').write_text('def broken(:\n')
    with_sub = _stop(layout, payload)
    assert not _blocked(without), without.stdout   # the broken file is invisible to these modes without git
    assert (with_sub.returncode, with_sub.stdout) == (without.returncode, without.stdout), (without.stdout, with_sub.stdout)


def test_no_git_no_pipeline_state_a_syntax_error_is_still_checked(layout):
    """WHY: with no state.json the order check never loads this session's writes, so the no-git language
    checks must load them themselves before building their file list; otherwise an enforce_order project
    with no running task would skip py_compile on a file the session broke (3.1.2 checked it)."""
    _state_path(layout).unlink()
    tp = _transcript(layout, 'Write', 'bad.py')
    (layout / 'bad.py').write_text('def broken(:\n')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'Python syntax error' in r.stdout and 'bad.py' in r.stdout, r.stdout


def test_err_mode_no_git_a_parent_syntax_error_is_still_checked(layout):
    """WHY: with no git the changed-file list comes from the transcript read, which since 3.1.3 is read once
    and reused. In err mode (a config the hook cannot judge) that list must still reach py_compile exactly as
    in 3.1.2, or a syntax error the session wrote passes unchecked."""
    _chain(layout)   # certified, so err mode does not block on the step order
    cfg = layout / '.aid' / 'pipeline' / 'config.json'
    c = json.loads(cfg.read_text())
    c['enforce_order'] = 'yes'   # not a boolean: err mode (written after CERTIFICATION, which gate.mjs would refuse)
    cfg.write_text(json.dumps(c))
    tp = _transcript(layout, 'Write', 'bad.py')
    (layout / 'bad.py').write_text('def broken(:\n')
    r = _stop(layout, {'session_id': 's1', 'cwd': str(layout), 'transcript_path': tp})
    assert _blocked(r) and 'Python syntax error' in r.stdout and 'bad.py' in r.stdout, r.stdout


def test_err_mode_a_killed_reader_reads_as_3_1_2(layout, tmp_path):
    """WHY: err mode (a config the hook cannot judge) keeps the 3.1.2 reader and its output. A reader killed
    by a signal (exit 137, e.g. the OOM killer) must read like any other failed read there (unknown writes),
    with no budget note that 3.1.2 never printed; that note belongs to the enforce_order read only."""
    _chain(layout)   # certified, so err mode does not block on the step order and the summary is printed
    cfg = layout / '.aid' / 'pipeline' / 'config.json'
    c = json.loads(cfg.read_text())
    c['enforce_order'] = 'yes'   # not a boolean: err mode (written after CERTIFICATION, which gate.mjs would refuse)
    cfg.write_text(json.dumps(c))
    tp = _transcript(layout, 'Read', 'notes.py')
    # A git project with one changed .py file, so the language checks run and their summary (where a
    # budget note would show) is printed; without a changed file the note could never be seen.
    subprocess.run(['git', 'init', '-q'], cwd=layout, check=True)
    (layout / 'mod.py').write_text('x = 1\n')
    real = shutil.which('python') or shutil.which('python3')
    runs = {}
    marks = tmp_path / 'fired.log'
    for how in ('kill -9 $$', 'exit 2'):
        fake = tmp_path / ('bin-' + how.split()[0])
        fake.mkdir()
        for name in ('python', 'python3'):
            f = fake / name
            # The err-mode reader gets no --subagents argument, so it is found by its script text ("tool_use").
            # The fake logs each time it fires; the assert below fails if a rename stops it from firing.
            f.write_text(f'#!/bin/bash\ncase "$*" in *tool_use*) echo {shlex.quote(how)} >> {shlex.quote(marks.as_posix())}; {how};; esac\nexec {shlex.quote(real.replace(chr(92), "/"))} "$@"\n')
            f.chmod(0o755)
        runs[how] = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp},
                          env=f'export PATH="$(cygpath -u {shlex.quote(fake.as_posix())} 2>/dev/null || echo {shlex.quote(fake.as_posix())})":"$PATH";')
    killed, failed = runs['kill -9 $$'], runs['exit 2']
    fired = marks.read_text() if marks.exists() else ''
    assert 'kill -9' in fired and 'exit 2' in fired, fired   # both fakes really cut the reader short
    assert 'language checks' in killed.stdout, killed.stdout   # the summary is printed, so a note would show
    assert 'session-writes' not in killed.stdout, killed.stdout
    assert (killed.returncode, killed.stdout) == (failed.returncode, failed.stdout), (killed.stdout, failed.stdout)


@pytest.mark.parametrize('killer,stubborn', [('', ''), ('export DEV_GATE_NO_TIMEOUT_BIN=1;', ''), ('', "trap '' TERM; ")],
                         ids=['timeout-bin', 'watchdog', 'timeout-bin-ignores-term'])
def test_a_slow_transcript_read_is_cut_off_by_the_time_budget(layout, tmp_path, killer, stubborn):
    """WHY: with enforce_order the transcript read (parent plus subagents) runs inside the hook's shared time
    budget; unbounded, a slow read (a huge transcript, a slow disk) held the Stop for as long as it took. Cut
    off, the writes are unknown, so the run stays checked (fail closed) and the order check that has no time
    left is reported NOT VERIFIED, never as a pass; so is a reader that ignores the TERM and has to be killed
    (`timeout -k`, exit 137). The interpreter is slowed only for the transcript reader, the one python call
    the hook passes --subagents: the largest real session on the dev machine (569 subagent transcripts,
    329 MB) reads in under 3 s, so a real transcript cannot prove a 5 s cut-off, and slowing every python
    call would also cut off the gate's other checks."""
    _gate(layout, '--record', 'DEVELOP', '--task', 't22')
    tp = _transcript(layout, 'Read', 'notes.py')
    fake = tmp_path / 'slowbin'
    fake.mkdir()
    real = shutil.which('python') or shutil.which('python3')
    for name in ('python', 'python3'):
        f = fake / name
        # Keyed on the LAST argument only: the reader's script text also contains the word "--subagents", so
        # matching anywhere in "$*" would fire even if the hook stopped passing the argument.
        f.write_text(f'#!/bin/bash\nlast="${{@: -1}}"\necho "{name} last=$last" >> {shlex.quote((tmp_path / "calls.log").as_posix())}\nif [ "$last" = --subagents ]; then {stubborn}sleep 60; fi\nexec {shlex.quote(real.replace(chr(92), "/"))} "$@"\n')
        f.chmod(0o755)
    t0 = time.monotonic()
    r = _stop(layout, {'session_id': 's2', 'cwd': str(layout), 'transcript_path': tp},
              env=f'export PATH="$(cygpath -u {shlex.quote(fake.as_posix())} 2>/dev/null || echo {shlex.quote(fake.as_posix())})":"$PATH" DEV_GATE_BUDGET=5; {killer}')
    took = time.monotonic() - t0
    # budget 5 s + `timeout -k` grace 2 s + the rest of the Stop on Windows (measured 10.7-17 s per variant,
    # so 45 s leaves room for a loaded nightly host); unbounded, the fake read alone sleeps 60 s
    assert took < 45, took
    calls = (tmp_path / 'calls.log').read_text() if (tmp_path / 'calls.log').exists() else 'NO CALLS'
    assert 'last=--subagents' in calls, calls   # the hook passed --subagents as the reader's argument, so the fake fired
    assert 'not bound to a session' not in r.stdout, (r.stdout, calls, took)   # unknown writes are not "none"
    assert 'NOT VERIFIED' in r.stdout, r.stdout
    assert 'session-writes' in r.stdout, r.stdout   # the cut-off read itself is reported, not only the order check
    assert 'pipeline-order' in r.stdout, r.stdout   # and the order check, left with no budget, is reported too
    # SKILL.md item 20: with the budget spent the order check is NOT VERIFIED and the Stop is allowed (fail open, noted)
    assert r.returncode == 0 and not _blocked(r), r.stdout
