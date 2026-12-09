"""
T22 D: the prompts and docs agree with the gate's code.

WHY THIS TEST:
- PROBLEM: before T22 three prompt files gave three different step lists and told the agent to
  append step_history rows and set "completed" by hand. The gate now refuses all of that, so a doc
  that drifts tells the agent to run commands the gate rejects (exit 3) or to skip a step.
- COST OF FAILURE: an agent following the docs stalls on refusals or reads a skippable step that
  is not; the pipeline looks enforced in code and broken in practice.
- SUCCESS: every arrow chain of steps in the shipped docs follows gate.mjs ORDER with no gap, every
  `--record STEP --result R` written in them is one the gate accepts, and no line instructs a hand
  write of step_history or a "completed" status.

ORDER and RECORD_RESULTS are read from gate.mjs itself (the producer), never copied here.

@file testing/e2e/test_t22_docs.py
@related skills/pipeline-orchestrator/gate.mjs (ORDER, RECORD_RESULTS)
@related hooks/plan-execution-pipeline.sh, skills/pipeline-orchestrator/SKILL.md (the prompts and docs checked)
"""
import json
import os
import re
import shutil
import subprocess

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
GATE = os.path.join(REPO, 'skills', 'pipeline-orchestrator', 'gate.mjs')
DOCS = [
    'README.md',
    'commands/pipeline.md',
    'commands/pipeline-status.md',
    'hooks/plan-execution-pipeline.sh',
    'hooks/dev-pipeline-gate.sh',
    'skills/aid-development/SKILL.md',
    'skills/aid-qa-ship/SKILL.md',
    'skills/autoresearch/SKILL.md',
    'skills/autoresearch/SKILL.extended.md',
    'skills/autoresearch/program.ar-design.md',
    'skills/autoresearch/program.ar-function.md',
    'skills/autoresearch/program.ar-acceptance.md',
    'skills/pipeline-orchestrator/SKILL.md',
    'skills/pipeline-orchestrator/SKILL.extended.md',
    'skills/pipeline-orchestrator/references/state-machine.md',
    'skills/pipeline-orchestrator/references/escalation-protocol.md',
]

pytestmark = pytest.mark.skipif(shutil.which('node') is None, reason='needs node')


@pytest.fixture(scope='module')
def gate():
    url = 'file:///' + GATE.replace('\\', '/').lstrip('/')
    js = (f'import({json.dumps(url)}).then(m => process.stdout.write(JSON.stringify('
          '{order: m.ORDER, record: m.RECORD_RESULTS, counter: {...Object.fromEntries('
          'Object.entries(m.STEP_CONFIG).map(([s, c]) => [s, c.counter])), ...m.FAIL_COUNTER}})))')
    r = subprocess.run(['node', '--input-type=module', '-e', js], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def _lines():
    for rel in DOCS:
        with open(os.path.join(REPO, rel), encoding='utf-8') as fh:
            for n, line in enumerate(fh, 1):
                yield rel, n, line


ARROW = re.compile(r'\s*(?:-->|->|→|─+>)\s*')


def test_every_step_chain_follows_order(gate):
    order = gate['order']
    pos = {s: i for i, s in enumerate(order)}
    chains = 0
    for rel, n, line in _lines():
        if not ARROW.search(line):
            continue
        # A chain = consecutive arrow-joined tokens; FIX_ loops (FIX_CODE -> CODE_REVIEW) go backwards
        # on purpose, so only chains made purely of ORDER steps are judged.
        for seg in re.split(r'[|;()]', line):
            parts = [re.sub(r'[^A-Z_]', '', p) for p in ARROW.split(seg)]
            run = []
            for p in parts + ['']:
                if p in pos:
                    run.append(p)
                    continue
                if len(run) >= 3:
                    chains += 1
                    idx = [pos[s] for s in run]
                    assert idx == list(range(idx[0], idx[0] + len(idx))), \
                        f'{rel}:{n} step chain {run} is not a contiguous slice of gate.mjs ORDER'
                run = []
    assert chains >= 5, f'expected the docs to carry step chains, found {chains}'


def test_every_documented_record_command_is_one_the_gate_accepts(gate):
    record = gate['record']
    found = 0
    for rel, n, line in _lines():
        for step, results in re.findall(r'--record\s+([A-Z_]+)\s+--result\s+([A-Z|]+)', line):
            found += 1
            assert step in record, f'{rel}:{n} --record {step}: the gate has no such --record step'
            for res in results.split('|'):
                assert res in record[step], f'{rel}:{n} --record {step} --result {res}: gate accepts {record[step]}'
    assert found >= 10, f'expected the docs to show --record commands, found {found}'


HAND_WRITE = re.compile(
    r'(append|add|push|write|log)\w*\b[^.]{0,40}\bstep_history\b'
    r'|\bset\b[^.]{0,30}pipeline_status[^.]{0,10}completed'
    r'|\bincrement\b[^.]{0,30}\biterations\.'
    r'|\bupdate state\b[^.]{0,10}current_phase', re.I)
# Exempt: explicit negations, and lines whose SUBJECT is the gate ("the gate writes the row",
# "gate.mjs has already written", "which writes", "returns ERROR and appends"). A line that merely
# mentions the gate ("append the row, then run gate.mjs") is still judged.
NEGATED = re.compile(
    r"\b(never|do not|don't|no longer|instead of|ignored|only rows)\b"
    r"|\b(the gate|gate\.mjs[`]?)\s+(also\s+|already\s+|then\s+)?"
    r"(writes|written|appends|appended|records|stamps|has|returns|increments|incremented|moves|logs)\b"
    r"|\bwhich writes\b|\breturns\b[^.]{0,30}\bappends\b|\bin the same write as\b", re.I)


def test_hand_write_detector_judges_lines_that_only_mention_the_gate():
    """Best effort, single-line phrasing only: HAND_WRITE/NEGATED are phrase heuristics, so an
    instruction phrased outside these verbs or split across lines can slip past. The ORDER/RECORD_RESULTS checks read the producer."""
    assert HAND_WRITE.search('append the row to step_history, then run gate.mjs')
    assert HAND_WRITE.search('Add a row to step_history with the result')
    assert HAND_WRITE.search('set pipeline_status to "completed" when done')
    assert HAND_WRITE.search('increment the counter in iterations.code_review')
    assert not NEGATED.search('append the row to step_history, then run gate.mjs')
    assert NEGATED.search('The gate writes the `step_history` row')
    assert NEGATED.search('never append to step_history yourself')
    assert not NEGATED.search('append the row to step_history; it records nothing else')


def test_no_doc_tells_the_agent_to_write_gate_state_by_hand():
    bad = [f'{rel}:{n}: {line.strip()[:160]}' for rel, n, line in _lines()
           if HAND_WRITE.search(line) and not NEGATED.search(line)]
    assert not bad, 'instructions to hand-write gate-owned state:\n' + '\n'.join(bad)


def test_certification_precheck_uses_before(gate):
    # A bare --check-complete lists CERTIFICATION itself, so it can never be clean before CERTIFICATION.
    bad = [f'{rel}:{n}' for rel, n, line in _lines()
           if re.search(r'--check-complete(?!\s+--before)', line) and 'CERTIFICATION' in line
           and 'a bare `--check-complete` also lists CERTIFICATION itself' not in line]  # the one explaining sentence
    assert not bad, 'pre-CERTIFICATION check without --before CERTIFICATION: ' + ', '.join(bad)


def test_kickoff_prompt_takes_its_round_caps_from_config(gate, tmp_path):
    """WHY: the kickoff prompt once said "CODE_REVIEW (<=2)" while config max_iterations was 5, so an agent
    stopped early or argued with the gate. The caps live in config: the prompt the hook EMITS (after shell
    expansion) names max_iterations, carries the whole ORDER and no literal cap (a phrase check, best
    effort like HAND_WRITE)."""
    from test_t15_pipeline import _plan                              # runs the hook in place, as Claude Code does
    project = tmp_path / 'p'
    project.mkdir()
    ctx = json.loads(_plan(project).stdout)['hookSpecificOutput']['additionalContext']
    assert 'max_iterations' in ctx, ctx[:300]
    assert ' -> '.join(gate['order']) in ctx, 'the kickoff chain is not the whole ORDER'
    caps = [m.group(0) for m in CAP.finditer(ctx)]
    assert not caps, f'literal round caps in the kickoff prompt: {caps}'


# A round cap written as a number: "<= 2", "≤ 2", "max 5", "at most 5", "up to 5", "cap 5", "limited to 5",
# "5 rounds", "five cycles", "3 re-examines". A count of other things ("(1 surface)", "(2)") is not a cap,
# and neither is a bare "limit N": SKILL.md cites its Known limits as "(limit 6)".
_WORDS = {'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5, 'six': 6, 'seven': 7, 'eight': 8, 'nine': 9, 'ten': 10}
_NUM = r'(\d+|' + '|'.join(_WORDS) + r')'
CAP = re.compile(r'(?:<=|≤|\(\s*<|\b(?:max(?:imum)?|at most|up to|cap(?:ped)?(?:\s+at)?|limited\s+to)\b[\s:=]*)\s*'
                 + _NUM + r'\b|\b' + _NUM + r'(?:\s+|-)(?:rounds?|cycles?|times|iterations?|attempts?|tries|re-?examin\w*)\b', re.I)


def _cap_value(num):
    return int(num) if num.isdigit() else _WORDS[num.lower()]


def test_cap_matcher_reads_cap_phrases_not_other_counts():
    """WHY: the cap check once missed "5 rounds" because its pattern was fitted to one sentence; a check that
    cannot see the phrasing an author actually uses passes while the doc drifts."""
    for text in ['CODE_REVIEW runs 5 rounds at most.', 'CODE_REVIEW: max 5.', 'up to 5 iterations', 'at most 5 attempts',
                 'cap 5', 'TDD = max 5', 'five rounds', 'TDD ≤ 2', '(<= 2)', 'limited to 5',
                 'a two-round cap', 'TDD: 5-round limit']:
        assert CAP.search(text), text
    for text in ['(1 surface)', '(2)', 'ORDER: DEVELOP -> CODE_REVIEW', 'Phase 5 QA', 'CODE_REVIEW (limit 6)']:
        assert not CAP.search(text), text


def test_documented_round_caps_match_config(gate):
    """WHY: program.ar-acceptance.md said "CODE_REVIEW ≤ 2, TDD ≤ 2" while config max_iterations was 5, so the
    termination argument an agent reads was not the one gate.mjs enforces. Every cap written after a counted
    step name must equal that step's config value; the step-to-counter map comes from gate.mjs itself. The docs
    describe the shipped defaults, so caps are checked against config.default.json, not a project's config.json."""
    with open(os.path.join(REPO, 'skills', 'pipeline-orchestrator', 'config.default.json'), encoding='utf-8') as fh:
        limits = json.load(fh)['max_iterations']
    # A lost FAIL_COUNTER export spreads as {} and silently drops these steps from the check: fail closed.
    assert {'TDD', 'API_TESTS', 'E2E_TESTS'} <= set(gate['counter']), gate['counter']
    checked = 0
    step = re.compile(r'\b(' + '|'.join(gate['counter']) + r')\b')
    drift = []
    for rel, n, line in _lines():
        for m in CAP.finditer(line):
            named = list(step.finditer(line[:m.start()]))
            if not named:
                continue
            name = named[-1].group(1)
            want = limits.get(gate['counter'][name])
            if want is None:
                continue
            checked += 1
            if _cap_value(m.group(1) or m.group(2)) != want:
                drift.append(f'{rel}:{n}: {name} {m.group(0)!r} but max_iterations.{gate["counter"][name]} = {want}')
    assert not drift, '\n'.join(drift)
    assert checked, 'no documented cap was checked: the matcher or the step map matches nothing'
