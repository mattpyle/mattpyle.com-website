from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pydantic_ai.models
from pydantic_ai.exceptions import UsageLimitExceeded
from pydantic_ai.messages import ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from temporalio import activity

import benchmark.runtime
from benchmark.cli import main

SCRIPTED_MODEL = "deepseek:scripted"
PAGE_URL = "https://docs.temporal.io/workflows"
REPLY = f"A workflow is durable code.\n\nSources\n{PAGE_URL}"
TURN_BOUND_SECONDS = 30
TURN_TIMED_OUT = 3


async def fetch_once_then_answer(messages, info):
    if any(isinstance(part, ToolReturnPart) for message in messages for part in message.parts):
        yield REPLY
    else:
        call = DeltaToolCall(
            name="fetch_url", json_args=json.dumps({"url": PAGE_URL}), tool_call_id="fetch-1"
        )
        yield {0: call}


async def raise_the_usage_limit(messages, info):
    raise UsageLimitExceeded("the scripted model spent the budget")
    yield


SCRIPTS = {"fetch-once": fetch_once_then_answer, "usage-limit": raise_the_usage_limit}


async def page_without_a_network(url: str, headers: dict[str, str]):
    return 200, "text/html", "page text"


def run_with_script(script_name: str, attempts_file: Path, argv: list[str]) -> int:
    script = SCRIPTS[script_name]

    async def counted(messages, info):
        with attempts_file.open("a", encoding="utf-8") as attempts:
            attempts.write(f"{activity.info().attempt}\n")
        async for chunk in script(messages, info):
            yield chunk

    real_infer_model = pydantic_ai.models.infer_model

    def infer_scripted_model(model, *args, **kwargs):
        if model == SCRIPTED_MODEL:
            return FunctionModel(stream_function=counted, model_name="scripted")
        return real_infer_model(model, *args, **kwargs)

    pydantic_ai.models.infer_model = infer_scripted_model
    pydantic_ai.models.ALLOW_MODEL_REQUESTS = False
    benchmark.runtime.httpx_transport = page_without_a_network

    unbounded_run = asyncio.run
    asyncio.run = lambda turn: unbounded_run(asyncio.wait_for(turn, TURN_BOUND_SECONDS))
    try:
        return main([*argv, "--model", SCRIPTED_MODEL])
    except TimeoutError:
        return TURN_TIMED_OUT


if __name__ == "__main__":
    name, attempts_path, *cli_argv = sys.argv[1:]
    raise SystemExit(run_with_script(name, Path(attempts_path), cli_argv))
