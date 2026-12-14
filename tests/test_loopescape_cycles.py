"""SRV-971 / SRV-975 (QA SRV-972 / SRV-976): card_sampling top_k=-1 normalization, volatile-output
normalization, multi-tool cycle detection in loopescape.signal(), and C3 cycle blocking."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import types

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from tandemapp.conductor import loopescape as le  # noqa: E402
from tandemapp.conductor.monitor import Journal, Monitor, Policy, RequestEvent, policy as pol_mod  # noqa: E402
from tandemapp.conductor.monitor import toolcheck as tc  # noqa: E402
from tandemapp.conductor.monitor.observe import ToolCallEvent  # noqa: E402
from tandemapp.conductor.monitor.policy import REGENERATE_CALL  # noqa: E402

USER = {"role": "user", "content": "fix the failing build in App.tsx"}


class _Tok:
    def __call__(self, text, add_special_tokens=False):
        return types.SimpleNamespace(input_ids=[ord(c) for c in text])


def _turn(*calls, start: int = 0) -> list[dict]:
    out = []
    for i, (name, args, result) in enumerate(calls, start):
        out.append({"role": "assistant", "content": "", "tool_calls": [{
            "id": f"c{i}", "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)}}]})
        out.append({"role": "tool", "tool_call_id": f"c{i}", "content": result})
    return out


# ------------------------------------------------------------------ SRV-971: card_sampling

def test_card_sampling_normalizes_hf_top_k_minus_one():
    with tempfile.TemporaryDirectory(prefix="card-tk-") as d:
        path = os.path.join(d, "generation_config.json")
        with open(path, "w") as f:
            json.dump({"do_sample": True, "temperature": 0.9, "top_p": 1, "top_k": -1}, f)
        assert le.card_sampling(d) == {
            "temperature": 0.9, "top_p": 1.0, "top_k": 0, "source": path}

        # Negative values below -1 remain rejected
        with open(path, "w") as f:
            json.dump({"do_sample": True, "temperature": 0.9, "top_p": 1.0, "top_k": -2}, f)
        assert le.card_sampling(d) is None

        # Explicit 0 and omitted top_k both map to 0
        for cfg in ({"do_sample": True, "temperature": 0.9, "top_p": 1.0, "top_k": 0},
                    {"do_sample": True, "temperature": 0.9, "top_p": 1.0}):
            with open(path, "w") as f:
                json.dump(cfg, f)
            assert le.card_sampling(d) == {
                "temperature": 0.9, "top_p": 1.0, "top_k": 0, "source": path}


# ------------------------------------------------------------------ SRV-975: volatile normalization

def test_norm_result_strips_volatile_noise_but_keeps_progress():
    a = ("\x1b[31mFAIL\x1b[0m src/App.test.tsx (4.12s) at 2026-11-30T10:15:01.123Z "
         "pid=18421 ptr=0x7fff1234abcd id=550e8400-e29b-41d4-a716-446655440000 "
         "tmp=/tmp/tmpAbC123_xy\nTypeError: undefined is not a function at line 42")
    b = ("FAIL src/App.test.tsx (5.87s) at 2026-11-30T10:15:29.999Z "
         "pid=19002 ptr=0x7fff9876fedc id=11111111-2222-3333-4444-555555555555 "
         "tmp=/tmp/tmpZzY987_01\nTypeError: undefined is not a function at line 42")
    assert tc.norm_result(a) == tc.norm_result(b)

    # Distinct progress outputs must stay distinct
    assert tc.norm_result("frame 1") != tc.norm_result("frame 2")
    assert tc.norm_result("3 failed, 1 passed") != tc.norm_result("1 failed, 3 passed")
    assert tc.norm_result("Error at App.tsx:42") != tc.norm_result("Error at App.tsx:88")
    assert tc.norm_result("SyntaxError: unexpected token") != tc.norm_result("TypeError: bad arg")


def test_single_tool_streak_matches_across_volatile_timestamps_and_durations():
    msgs = [USER] + _turn(
        ("bash", {"command": "npm test"}, "FAIL App.test.tsx (3.14s) 12:00:01 pid=1001"),
        ("bash", {"command": "npm test"}, "FAIL App.test.tsx (3.89s) 12:00:08 pid=1099"),
    )
    assert le.signal(msgs) == {"why": "repeat", "name": "bash", "count": 2}

    # Progress (failure count drops) must NOT trigger
    prog = [USER] + _turn(
        ("bash", {"command": "npm test"}, "FAIL: 3 failed (3.14s)"),
        ("bash", {"command": "npm test"}, "FAIL: 1 failed (3.89s)"),
    )
    assert le.signal(prog) is None


# ------------------------------------------------------------------ SRV-975: period-2 & period-3 cycles

def test_period_2_multi_tool_cycle_triggers_signal_and_escape():
    edit_a = {"filePath": "src/App.tsx", "oldString": "const x = foo();", "newString": "const x = bar();"}
    edit_b = {"filePath": "src/App.tsx", "oldString": "const x = foo();", "newString": "const x = bar(); "}
    cmd = {"command": "npm test"}
    msgs = [USER] + _turn(
        ("edit", edit_a, "Edit applied."),
        ("bash", cmd, "FAIL src/App.test.tsx (2.11s) at 2026-11-30T11:00:01Z"),
        ("edit", edit_b, "Edit applied."),
        ("bash", cmd, "FAIL src/App.test.tsx (2.49s) at 2026-11-30T11:00:09Z"),
    )
    sig = le.signal(msgs)
    assert sig == {"why": "cycle", "name": "edit -> bash", "count": 2, "period": 2}, sig

    # Escapes tracker records the cycle cleanly and resets once progress happens
    esc = le.Escapes()
    st = esc.step("s1", sig, 5)
    assert st["state"] == "on" and st["why"] == "cycle" and st["name"] == "edit -> bash"
    back = esc.step("s1", None, 6)
    assert back["state"] == "back" and back["why"] == "cycle"


def test_period_3_multi_tool_cycle_triggers_signal():
    msgs = [USER] + _turn(
        ("grep", {"pattern": "useNav"}, "src/App.tsx:12: useNav()"),
        ("read", {"filePath": "src/App.tsx"}, "12: const n = useNav()"),
        ("bash", {"command": "npx tsc --noEmit"}, "error TS2304 (1.2s)"),
        ("grep", {"pattern": "useNav"}, "src/App.tsx:12: useNav()"),
        ("read", {"filePath": "src/App.tsx"}, "12: const n = useNav()"),
        ("bash", {"command": "npx tsc --noEmit"}, "error TS2304 (1.7s)"),
    )
    sig = le.signal(msgs)
    assert sig == {"why": "cycle", "name": "grep -> read -> bash", "count": 2, "period": 3}, sig


def test_same_tool_alternating_args_caught_as_period_2_cycle():
    msgs = [USER] + _turn(
        ("bash", {"command": "git status"}, "On branch main\nnothing to commit"),
        ("bash", {"command": "git diff"}, ""),
        ("bash", {"command": "git status"}, "On branch main\nnothing to commit"),
        ("bash", {"command": "git diff"}, ""),
    )
    sig = le.signal(msgs)
    assert sig == {"why": "cycle", "name": "bash -> bash", "count": 2, "period": 2}, sig


def test_period_1_repeat_not_misclassified_as_cycle():
    hist = tc.turn_history([USER] + _turn(
        ("read", {"filePath": "a.py"}, "x"),
        ("read", {"filePath": "a.py"}, "x"),
        ("read", {"filePath": "a.py"}, "x"),
        ("read", {"filePath": "a.py"}, "x"),
    ))
    assert tc.cycle_streak(hist, 2, cycles=2) is None
    assert tc.cycle_streak(hist, 3, cycles=2) is None


def test_cycle_negatives_progress_waits_and_new_user_turn():
    cmd = {"command": "npm test"}
    edit_a = {"filePath": "src/App.tsx", "oldString": "a", "newString": "b"}

    # Changing test results = progress -> no signal
    progress = [USER] + _turn(
        ("edit", edit_a, "Edit applied."),
        ("bash", cmd, "FAIL: 4 tests failed (2.0s)"),
        ("edit", edit_a, "Edit applied."),
        ("bash", cmd, "FAIL: 2 tests failed (2.1s)"),
    )
    assert le.signal(progress) is None

    # Editing different files in sequence = progress -> no signal
    diff_files = [USER] + _turn(
        ("read", {"filePath": "src/a.ts"}, "ok"),
        ("edit", {"filePath": "src/a.ts", "oldString": "1", "newString": "2"}, "ok"),
        ("read", {"filePath": "src/b.ts"}, "ok"),
        ("edit", {"filePath": "src/b.ts", "oldString": "3", "newString": "4"}, "ok"),
    )
    assert le.signal(diff_files) is None

    # Wait >= wait_s exempts polling cycle
    poll_cycle = [USER] + _turn(
        ("bash", {"command": "make status"}, "building... 12:00:01"),
        ("read", {"filePath": "build.log"}, "step 1"),
        ("bash", {"command": "make status"}, "building... 12:00:20"),
        ("read", {"filePath": "build.log"}, "step 1"),
    )
    assert le.signal(poll_cycle, waits={"c2": 15.0}, wait_s=10.0) is None
    assert le.signal(poll_cycle, waits={"c2": 2.0}, wait_s=10.0)["why"] == "cycle"

    # New user message resets cycle detection
    assert le.signal(poll_cycle + [{"role": "user", "content": "try again"}]) is None


# ------------------------------------------------------------------ SRV-975: C3 cycle enforcement

def test_c3_can_repeat_and_repeated_call_block_third_pass_of_cycle():
    pol = pol_mod.load_default()
    mon = Monitor("on", pol, _Tok(), Journal(echo=False))
    c3 = pol.tasks["C3"]

    edit_args = {"filePath": "src/App.tsx", "oldString": "foo", "newString": "bar"}
    bash_args = {"command": "npm test"}
    msgs = [USER] + _turn(
        ("edit", edit_args, "Edit applied."),
        ("bash", bash_args, "FAIL App.test.tsx (2.01s)"),
        ("edit", edit_args, "Edit applied."),
        ("bash", bash_args, "FAIL App.test.tsx (2.44s)"),
    )
    req = RequestEvent(request_id="r1", messages=msgs, tools=[], tool_choice="auto",
                       n=1, stream=True, prompt_tokens=100, in_think=False, max_tokens=2048)
    sup = mon.begin("on", req, [1, 2, 3], "conv-1")
    assert sup is not None
    assert tc.can_repeat(sup, c3) is True

    # Emitting the next call in the cycle (3rd `edit` with same args) is blocked by C3
    ev_loop = ToolCallEvent(index=0, name="edit", arguments=json.dumps(edit_args))
    act = tc.repeated_call(ev_loop, c3, sup)
    assert act is not None and act.kind == REGENERATE_CALL, act
    assert act.reason == "repeated_cycle(edit -> bash x3)", act
    assert "edit -> bash" in act.text and act.detail["period"] == 2

    # Breaking out of the cycle (different tool or different args) is allowed
    ev_other_tool = ToolCallEvent(index=0, name="read", arguments=json.dumps({"filePath": "src/App.tsx"}))
    assert tc.repeated_call(ev_other_tool, c3, sup) is None
    ev_other_args = ToolCallEvent(index=0, name="edit", arguments=json.dumps({
        "filePath": "src/App.tsx", "oldString": "baz", "newString": "qux"}))
    assert tc.repeated_call(ev_other_args, c3, sup) is None


# ------------------------------------------------------------------ Longer cycles (period 4..16)

def test_period_7_same_tool_cycle_triggers_loop_escape_and_c3_block():
    """Reproduces the 7-step arXiv abstract-fetch greedy loop (period 7, distinct commands and
    distinct results per slot, identical across cycles)."""
    pol = pol_mod.load_default()
    mon = Monitor("on", pol, _Tok(), Journal(echo=False))
    c3 = pol.tasks["C3"]
    ids = ["2612.17465", "2612.18604", "2612.18073", "2612.18060", "2612.17776", "2612.18018",
           "2612.18209+2612.17562"]
    cycle = [("shell", {"command": f"curl -s https://arxiv.org/abs/{pid}"}, f"Abstract for {pid}")
             for pid in ids]
    # One pass (7 calls) is normal progress -> must not trigger.
    assert le.signal([USER] + _turn(*cycle)) is None

    # Two completed passes (14 calls) -> loopescape catches period-7 cycle cleanly.
    msgs = [USER] + _turn(*(cycle * 2))
    sig = le.signal(msgs)
    assert sig == {"why": "cycle", "name": "shell (7-step cycle)", "count": 2, "period": 7}, sig

    # C3 holds and blocks the 15th call (3rd pass of step 0), while allowing a new step.
    req = RequestEvent(request_id="r7", messages=msgs, tools=[], tool_choice="auto",
                       n=1, stream=True, prompt_tokens=100, in_think=False, max_tokens=2048)
    sup = mon.begin("on", req, [1, 2, 3], "conv-p7")
    assert tc.can_repeat(sup, c3) is True
    ev_repeat = ToolCallEvent(index=0, name="shell", arguments=json.dumps(cycle[0][1]))
    act = tc.repeated_call(ev_repeat, c3, sup)
    assert act is not None and act.kind == REGENERATE_CALL, act
    assert act.reason == "repeated_cycle(shell (7-step cycle) x3)", act
    assert act.detail["period"] == 7
    ev_new = ToolCallEvent(index=0, name="shell",
                           arguments=json.dumps({"command": "python3 scripts/add_paper.py"}))
    assert tc.repeated_call(ev_new, c3, sup) is None


def test_period_16_boundary_caught_and_period_17_ignored():
    cycle16 = [("shell", {"command": f"echo item-{i}"}, f"out-{i}") for i in range(16)]
    sig16 = le.signal([USER] + _turn(*(cycle16 * 2)))
    assert sig16 == {"why": "cycle", "name": "shell (16-step cycle)", "count": 2, "period": 16}, sig16

    cycle17 = [("shell", {"command": f"echo item-{i}"}, f"out-{i}") for i in range(17)]
    assert le.signal([USER] + _turn(*(cycle17 * 2))) is None


def test_cycle_label_formatting():
    assert tc.cycle_label(["edit", "bash"]) == "edit -> bash"
    assert tc.cycle_label(["grep", "read", "bash"]) == "grep -> read -> bash"
    assert tc.cycle_label(["shell"] * 7) == "shell (7-step cycle)"
    assert tc.cycle_label(["a", "b", "c", "d"]) == "a -> b -> c -> d"
    long_names = [f"installed__connector_tool_name_{i}" for i in range(5)]
    lbl = tc.cycle_label(long_names)
    assert lbl.endswith("-> ... (5 steps)") and len(lbl) < 130, lbl


# ------------------------------------------------------------------ Cross-turn verbatim thought loop

def _thought_turn(thought: str, cmd: str, result: str, idx: int, *, field: str = "reasoning_content") -> list[dict]:
    msg = {"role": "assistant", "content": "", "tool_calls": [{
        "id": f"t{idx}", "type": "function",
        "function": {"name": "shell", "arguments": json.dumps({"command": cmd})}}]}
    if field == "reasoning_content":
        msg["reasoning_content"] = thought
    elif field == "think_tag":
        msg["content"] = f"<think>{thought}</think>"
    elif field == "content":
        msg["content"] = thought
    elif field == "blocks":
        msg["content"] = [{"type": "thinking", "thinking": thought}]
    return [msg, {"role": "tool", "tool_call_id": f"t{idx}", "content": result}]


def test_cross_turn_verbatim_reasoning_loop_triggers_on_turn_3():
    """Catches greedy in-context copying attractors on turn 3 even when every tool call and result
    is distinct (before any multi-step tool cycle completes)."""
    body = (
        "I'm in the middle of execution. I should continue the work and complete it. "
        "Let me check the current state: I have the abs metadata for 14 candidates. "
        "Some abstracts are cut off midway (2612.17465, 2612.18604, 2612.18073, 2612.18060, "
        "2612.17776, 2612.18018, 2612.18209, 2612.17562). Let me fetch the missing abstracts, "
        "then pick the top 5-8, verify them, archive them, write the report, commit, and push."
    )
    turns = []
    for i, ord_lbl in enumerate(("2nd", "3rd", "4th"), 1):
        turns.extend(_thought_turn(
            f"The user has resent the same routine message ({ord_lbl} time). {body}",
            f"curl -s https://arxiv.org/abs/2612.1800{i}",
            f"Distinct abstract text for paper #{i}",
            i,
        ))
    # After 2 turns -> no signal yet
    assert le.signal([USER] + turns[:4]) is None
    # After 3 consecutive near-verbatim reasoning turns -> thought_repeat triggers
    sig = le.signal([USER] + turns)
    assert sig == {"why": "thought_repeat", "name": "reasoning", "count": 3}, sig

    # Also catches <think> tag, list thinking blocks, and substantial plain response repeats.
    for field, expected_name in (("think_tag", "reasoning"), ("blocks", "reasoning"),
                                 ("content", "response")):
        alt = []
        for i in range(3):
            alt.extend(_thought_turn(f"Pass {i + 1}: {body}", f"echo {i}", f"res {i}", i, field=field))
        got = le.signal([USER] + alt)
        assert got == {"why": "thought_repeat", "name": expected_name, "count": 3}, (field, got)


def test_thought_streak_negatives_and_escape_note():
    body = (
        "Reviewing the candidate list carefully and preparing the next command to inspect the "
        "remaining files in the workspace. Checking metadata fields, formatting requirements, "
        "and link conventions before deciding which entries to keep for the final report. "
        "Proceeding directly with the next shell inspection step now."
    )
    # 1) Short boilerplate (< 300 chars) repeated 3x must NOT trigger.
    short = "Let me check the next candidate paper and extract its abstract."
    short_msgs = [USER]
    for i in range(4):
        short_msgs.extend(_thought_turn(short, f"echo {i}", f"res {i}", i))
    assert le.signal(short_msgs) is None

    # 2) Distinct substantial thoughts must NOT trigger.
    distinct_msgs = [USER]
    for i, topic in enumerate((
        "Analyzing speculative decoding tree verification budgets and rank-k recurrent rollback latency " * 5,
        "Inspecting Triton kernel tiling parameters for quantized GEMV decode at batch size one " * 5,
        "Checking KV cache prefix retention anchors, zstd spill throughput, and slot eviction thresholds " * 5,
    )):
        distinct_msgs.extend(_thought_turn(topic, f"echo {i}", f"res {i}", i))
    assert le.signal(distinct_msgs) is None

    # 3) Length-mismatch head+tail strings must NOT falsely match in _near.
    head_tail = ("A" * 2100) + ("Z" * 2100)
    huge_mid = ("A" * 2100) + ("X" * 12000) + ("Z" * 2100)
    assert tc._near(head_tail, huge_mid, 0.92) is False

    # 4) Long wait >= wait_s exempts thought_streak (polling a slow job).
    loop_msgs = [USER]
    for i in range(3):
        loop_msgs.extend(_thought_turn(f"Attempt {i}: {body}", f"echo {i}", f"res {i}", i))
    assert le.signal(loop_msgs, waits={"t1": 15.0}, wait_s=10.0) is None
    assert le.signal(loop_msgs, waits={"t1": 1.0}, wait_s=10.0)["why"] == "thought_repeat"

    # 5) A new user message resets thought_streak completely.
    assert le.signal(loop_msgs + [{"role": "user", "content": "continue"}]) is None

    # 6) SP4 _escape_note uses tailored thought_repeat wording (not "You ran `reasoning`").
    pol = pol_mod.load_default()
    mon = Monitor("on", pol, _Tok(), Journal(echo=False))
    req = RequestEvent(request_id="rt1", messages=loop_msgs, tools=[{"type": "function", "function": {"name": "shell"}}],
                       tool_choice="auto", n=1, stream=True, prompt_tokens=100, in_think=False, max_tokens=2048)
    sup = mon.begin("on", req, [1, 2, 3], "conv-thought")
    sup.memo["loop_escape"] = {"state": "on", "why": "thought_repeat", "name": "reasoning", "count": 3, "nth": 0}
    act = sup._escape_note(req)
    assert act is not None and act.reason == "loop_escape(thought_repeat)"
    assert "repeated almost the exact same reasoning verbatim" in act.text
    assert "You ran `reasoning`" not in act.text


def test_adversarial_malformed_inputs_and_edge_cases():
    # Malformed tool_calls and lone UTF-16 surrogates must never crash signal() or can_repeat().
    bad_msgs = [
        None, "not-a-dict", USER,
        {"role": "assistant", "content": None, "tool_calls": [None, "bad", {"id": "1", "function": "bad"}]},
        {"role": "tool", "tool_call_id": "1", "content": "surrogate \ud800 output"},
        {"role": "assistant", "content": [{"type": "image_url", "url": "x"}], "tool_calls": 123},
        {"role": "assistant", "content": "", "tool_calls": {"id": "2"}},
    ]
    assert le.signal(bad_msgs, waits={"1": 1.0}) is None
    assert le.signal(123) is None
    assert le.signal({"a": 1}) is None

    # Whitespace-only content must NOT fire thought_repeat.
    ws_msgs = [USER] + [{"role": "assistant", "content": "   \n\t " * 100} for _ in range(3)]
    assert le.signal(ws_msgs) is None

    # 99.8%-identical repetitive text differing at both ends must still match (no autojunk drop).
    rep_a = "Start1 " + ("foo bar baz " * 100) + "End1"
    rep_b = "Start2 " + ("foo bar baz " * 100) + "End2"
    assert tc._near(rep_a, rep_b, 0.92) is True

    # Middle blind-spot guard: identical 2000-char prefix and 2000-char suffix with 1140 distinct middle.
    a = ("A" * 2000) + ("M" * 1140) + ("Z" * 2000)
    b = ("A" * 2000) + ("N" * 1140) + ("Z" * 2000)
    assert tc._near(a, b, 0.92) is False

    # Short thinking block + short text block in list content must not merge into >=300-char response.
    merged_list = [USER]
    for i in range(3):
        merged_list.append({"role": "assistant", "content": [
            {"type": "reasoning", "text": "R" * 180},
            {"type": "text", "text": "T" * 180},
        ]})
    assert le.signal(merged_list) is None

    # 2 closed <think>...</think> + 1 truncated unclosed <think> still classify consistently as reasoning.
    body = ("Repeating the same plan without advancing across turns. " * 8).strip()
    trunc_msgs = [
        USER,
        {"role": "assistant", "content": f"<think>Pass 1: {body}</think>"},
        {"role": "assistant", "content": f"<think>Pass 2: {body}</think>"},
        {"role": "assistant", "content": f"<think>Pass 3: {body}"},
    ]
    assert le.signal(trunc_msgs) == {"why": "thought_repeat", "name": "reasoning", "count": 3}

    # Checklist template repeated while advancing across strictly distinct explicit file targets
    # must NOT false-positive on thought_streak.
    checklist = ("Checklist: [x] lint, [x] types, [ ] tests, [ ] docs, [ ] build, [ ] verify. " * 6).strip()
    edit_msgs = [USER]
    for i in range(1, 4):
        edit_msgs.append({"role": "assistant", "reasoning_content": f"{checklist} Now editing src/f{i}.py.",
                          "content": "", "tool_calls": [{
                              "id": f"e{i}", "type": "function",
                              "function": {"name": "edit", "arguments": json.dumps({
                                  "filePath": f"src/f{i}.py", "oldString": "a", "newString": "b"})}}]})
        edit_msgs.append({"role": "tool", "tool_call_id": f"e{i}", "content": "ok"})
    assert le.signal(edit_msgs) is None


def test_latency_bounds_on_worst_case_inputs():
    import time
    # 1) 2,000 unclosed <think> tags (previously 1.44s regex ReDoS) must stay well under 20 ms.
    spam = "<think>" * 2000 + " trailing"
    msgs_think = [USER,
                  {"role": "assistant", "content": spam},
                  {"role": "assistant", "content": spam},
                  {"role": "assistant", "content": spam}]
    t0 = time.perf_counter()
    le.signal(msgs_think)
    dt_think = (time.perf_counter() - t0) * 1000
    assert dt_think < 20.0, f"unclosed <think> took {dt_think:.1f} ms"

    # 2) 40 distinct 5 KB shell scripts with identical empty stdout (previously 7.64s) must stay < 20 ms.
    words = [f"token_{i}_{j}" for i in range(40) for j in range(450)]
    calls = [("shell", {"command": " ".join(words[i * 450:(i + 1) * 450])}, "") for i in range(40)]
    msgs_40 = [USER] + _turn(*calls)
    t0 = time.perf_counter()
    assert le.signal(msgs_40) is None
    dt_40 = (time.perf_counter() - t0) * 1000
    assert dt_40 < 20.0, f"40x 5KB distinct shell calls took {dt_40:.1f} ms"

    # 3) 40x 12 KB shuffled CJK & shuffled ASCII shell calls with "" stdout must stay < 20 ms.
    import random
    rng = random.Random(42)
    cjk_base = [chr(0x4E00 + i) for i in range(120)] * 100
    cjk_calls = []
    for _ in range(40):
        buf = list(cjk_base)
        rng.shuffle(buf)
        cjk_calls.append(("shell", {"command": "".join(buf)}, ""))
    msgs_cjk = [USER] + _turn(*cjk_calls)
    t0 = time.perf_counter()
    assert le.signal(msgs_cjk) is None
    dt_cjk = (time.perf_counter() - t0) * 1000
    assert dt_cjk < 20.0, f"40x 12KB shuffled CJK took {dt_cjk:.1f} ms"

    ascii_base = [f"word{i}" for i in range(120)] * 16
    ascii_calls = []
    for _ in range(40):
        buf = list(ascii_base)
        rng.shuffle(buf)
        ascii_calls.append(("shell", {"command": " ".join(buf)}, ""))
    msgs_shuf = [USER] + _turn(*ascii_calls)
    t0 = time.perf_counter()
    assert le.signal(msgs_shuf) is None
    dt_shuf = (time.perf_counter() - t0) * 1000
    assert dt_shuf < 20.0, f"40x 12KB shuffled ASCII took {dt_shuf:.1f} ms"


if __name__ == "__main__":
    from scriptmode import run
    run(globals())
