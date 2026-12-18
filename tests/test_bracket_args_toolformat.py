"""Unit tests for TandemApp `bracket_args` ToolFormat."""

from __future__ import annotations

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from tandemapp import toolformats  # noqa: E402
from tandemapp.toolcall import ToolCallBuffer, call_format, parse_tool_calls  # noqa: E402
from tandemapp.toolformats.bracket_args import (  # noqa: E402
    BracketArgsCalls,
    rewrite_bracket_args,
)

SAMPLE = (
    'Writing it.[TOOL_CALLS]write_file[CALL_ID]abc123456[ARGS]'
    '{"path": "/workspace/a.py", "content": "literal [TOOL_CALLS] inside string", "lines": 2}'
    '[TOOL_CALLS]get_time[ARGS]{} Done.'
)
TYPES = {"write_file": {"lines": frozenset({"integer"})}}


def test_tandemapp_bracket_args():
    fmt = toolformats.get("bracket_args")
    assert fmt.name == "bracket_args" and fmt.joins_documents is True
    rew = fmt.rewrite(SAMPLE, eos=True)
    content, calls = parse_tool_calls(rew, eos=True, types=TYPES)
    assert content == "Writing it. Done.", repr(content)
    assert [c["function"]["name"] for c in calls] == ["write_file", "get_time"]
    assert json.loads(calls[0]["function"]["arguments"]) == {
        "path": "/workspace/a.py",
        "content": "literal [TOOL_CALLS] inside string",
        "lines": 2,
    }
    assert json.loads(calls[1]["function"]["arguments"]) == {}

    # Streaming chunk-size invariance
    for step in (1, 3, 7, len(SAMPLE)):
        rw = BracketArgsCalls()
        buf = ToolCallBuffer(names=["write_file", "get_time"], types=TYPES, fmt="bracket_args")
        out = ""
        for i in range(0, len(SAMPLE), step):
            out += "".join(buf.feed(rw.feed(SAMPLE[i:i + step])))
        out += "".join(buf.feed(rw.finish(eos=True)))
        left, _ = buf.finish(eos=True)
        out += left
        assert out == "Writing it. Done.", (step, out)
        assert [c["function"]["name"] for c in buf.calls] == ["write_file", "get_time"]

    # Malformed block stays literal
    bad = "Broken [TOOL_CALLS]write_file[ARGS]{not json"
    assert rewrite_bracket_args(bad, eos=True) == bad
    assert "write_file" in call_format("bracket_args", "write_file", "path")
    assert fmt.open_call_name("write_file[ARGS]{") == "write_file"


if __name__ == "__main__":
    test_tandemapp_bracket_args()
    print("test_bracket_args_toolformat (TandemApp): all passed")
