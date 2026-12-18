"""Unit tests for TandemApp `atem_xml` ToolFormat."""

from __future__ import annotations

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from tandemapp import toolformats  # noqa: E402
from tandemapp.toolcall import ToolCallBuffer, call_format, diagnose, parse_tool_calls  # noqa: E402
from tandemapp.toolformats.atem_xml import (  # noqa: E402
    AtemXmlCalls,
    atem_xml_calls,
    rewrite_atem_xml,
)

TYPES = {
    "write_file": {"path": {"string"}, "content": {"string"}, "line": {"integer"}, "append": {"boolean"}, "meta": {"object"}},
    "ping": {},
}


def test_tandemapp_atem_xml():
    fmt = toolformats.get("atem_xml")
    assert fmt.name == "atem_xml" and fmt.joins_documents is True

    sample = (
        '<atem:function_calls>\n'
        '<atem:invoke name="write_file">\n'
        '<atem:parameter name="path">/tmp/a.py</atem:parameter>\n'
        '<atem:parameter name="content">  keep spaces\nline 2 &amp; raw  </atem:parameter>\n'
        '<atem:parameter name="line">42</atem:parameter>\n'
        '<atem:parameter name="append">true</atem:parameter>\n'
        '<atem:parameter name="meta">{"k": 1}</atem:parameter>\n'
        '</atem:invoke>\n'
        '</atem:function_calls>'
    )
    calls = atem_xml_calls(sample.split("<atem:function_calls>", 1)[1].rsplit("</atem:function_calls>", 1)[0])
    assert calls is not None and len(calls) == 1
    assert calls[0]["arguments"]["content"] == "  keep spaces\nline 2 &amp; raw  "

    # Streaming parity across chunk sizes + schema-guided typing via ToolCallBuffer
    for step in (1, 3, 11, len(sample)):
        rew = AtemXmlCalls()
        buf = ToolCallBuffer(names=["write_file", "ping"], types=TYPES, fmt="atem_xml")
        for i in range(0, len(sample), step):
            buf.feed(rew.feed(sample[i:i + step]))
        buf.feed(rew.finish(eos=True))
        buf.finish(eos=True)
        assert len(buf.calls) == 1, step
        args = json.loads(buf.calls[0]["function"]["arguments"])
        assert args["content"] == "  keep spaces\nline 2 &amp; raw  "
        assert args["line"] == 42 and args["append"] is True and args["meta"] == {"k": 1}

    # Non-tool channel isolation (`commentary`, `user`, `self`)
    framed = (
        'to=commentary<|message|>Literal <atem:function_calls><atem:invoke name="ping"></atem:invoke></atem:function_calls><|eom|>'
        '<|start|>assistant to=ping<|message|><atem:function_calls><atem:invoke name="ping"></atem:invoke></atem:function_calls><|eot|>'
    )
    _, parsed = parse_tool_calls(rewrite_atem_xml(framed, eos=True), eos=True)
    assert len(parsed) == 1 and parsed[0]["function"]["name"] == "ping"

    # Malformed block stays literal text
    bad = '<atem:function_calls><atem:invoke name="write_file"><atem:parameter name="path">/tmp/x'
    assert rewrite_atem_xml(bad, eos=True) == bad
    assert "write_file" in call_format("atem_xml", "write_file", "path")
    assert "opener" in diagnose("plain text", "atem_xml")


if __name__ == "__main__":
    test_tandemapp_atem_xml()
    print("test_atem_xml_toolformat (TandemApp): all passed")
