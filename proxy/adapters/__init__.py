"""One adapter class per backend kind (proxy/adapters/base.py has the interface)."""

from __future__ import annotations

from proxy.adapters.anthropic import Anthropic
from proxy.adapters.base import Adapter, Stamps, ENDPOINTS, SPEECH  # noqa: F401
from proxy.adapters.deepseek import DeepSeek
from proxy.adapters.generic import SGLang, VLLM, Generic, TandemLLM
from proxy.adapters.openai import OpenAI


def _registry(*classes: type[Adapter]) -> dict[str, type[Adapter]]:
    kinds = {}
    for cls in classes:
        if cls.kind in kinds:
            raise ValueError(f"duplicate backend kind {cls.kind!r}")
        kinds[cls.kind] = cls
    return kinds


KINDS = _registry(Generic, TandemLLM, VLLM, SGLang, OpenAI, DeepSeek, Anthropic)


def make(backend: dict, log=None) -> Adapter:
    cls = KINDS.get(backend.get("kind"), Generic)
    if cls is DeepSeek:
        return cls(backend, log=log)
    return cls(backend)
