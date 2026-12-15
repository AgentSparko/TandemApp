"""The adapter factory and the public configuration endpoint agree on every backend kind."""

from __future__ import annotations

import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from proxy_util import Proxy, ROOT, run  # noqa: E402

from proxy import adapters, config  # noqa: E402

# The wire defaults before the registry change. Check them independently of the declarations.
EXPECTED = {
    "generic": (adapters.Generic, False, None, True),
    "tandemllm": (adapters.TandemLLM, False, None, False),
    "vllm": (adapters.VLLM, False, None, True),
    "sglang": (adapters.SGLang, False, None, True),
    "openai": (adapters.OpenAI, True, "https://api.openai.com/v1", True),
    "deepseek": (adapters.DeepSeek, True, "https://api.deepseek.com/v1", True),
    "anthropic": (adapters.Anthropic, True, None, False),
}


def test_factory_and_config_endpoint():
    with Proxy() as px:
        status, _, body = px.get("/v1/config")
        assert status == 200
        kinds = json.loads(body)["kinds"]
    assert kinds.keys() == EXPECTED.keys() == adapters.KINDS.keys()
    assert config.NO_HARNESS == {"anthropic"}
    for kind, (cls, cloud, url, inject) in EXPECTED.items():
        defaults = dict(cloud=cloud, url=url, inject_usage=inject)
        assert config.KINDS[kind] == defaults
        assert kinds[kind] == dict(defaults, timeouts=config.TIMEOUTS[cloud])
        adapter = adapters.make({"kind": kind})
        assert type(adapter) is cls
        assert adapter.inject_usage() is inject
        override = adapters.make({"kind": kind, "inject_usage": not inject})
        # The Messages API has no OpenAI usage frame.
        assert override.inject_usage() is (False if kind == "anthropic" else not inject)


def test_duplicate_registration_and_factory_compatibility():
    try:
        adapters._registry(adapters.Generic, adapters.Generic)
    except ValueError as exc:
        assert "generic" in str(exc)
    else:
        raise AssertionError("a duplicate registration replaced the first adapter")
    assert type(adapters.make({"kind": "unknown"})) is adapters.Generic
    assert type(adapters.make({})) is adapters.Generic
    logger = [].append
    assert adapters.make({"kind": "deepseek"}, log=logger).log is logger


def test_import_order():
    for order in ("config, adapters", "adapters, config"):
        subprocess.run([sys.executable, "-B", "-c",
                        f"from proxy import {order}\nassert config.KINDS.keys() == adapters.KINDS.keys()"],
                       cwd=ROOT, check=True)


if __name__ == "__main__":
    run(globals())
