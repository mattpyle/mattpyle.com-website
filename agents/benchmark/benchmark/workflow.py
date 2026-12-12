from __future__ import annotations

from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.contrib.workflow_streams import WorkflowStream
from temporalio.exceptions import ActivityError, ApplicationError

with workflow.unsafe.imports_passed_through():
    from pydantic_ai import Agent
    from pydantic_ai.exceptions import UsageLimitExceeded
    from pydantic_ai.messages import ModelMessage
    from pydantic_ai.settings import ModelSettings
    from pydantic_ai.usage import RunUsage, UsageLimits

    from temporal_agent_kit import agent
    from temporal_agent_kit.agent_protocol import (
        AgentConfig,
        TextMessage,
        ToolApprovalPolicy,
    )
    from temporal_agent_kit.agent_workflow import AgentWorkflowRunner
    from temporal_agent_kit.ai_sdks.pydantic_ai import (
        KitDeps,
        TemporalAgentKitDurability,
        build_kit_toolset,
    )

    from .protocol import BenchmarkAnswer
    from .runtime import current_settings, system_prompt
    from .tools import fetch_url

TASK_QUEUE = "benchmark-agent"
AGENT_NAME = "benchmark-agent"
TOOLSET_ID = "benchmark-tools"

# Route and model come from the worker process's environment (see runtime.py): one worker process
# serves one run, so the agent it builds at import is that run's agent.
_SETTINGS = current_settings()

_TOOLSET = build_kit_toolset([fetch_url], id=TOOLSET_ID)

_TOKEN_LIMIT_ERROR = UsageLimitExceeded.__name__

# `thinking=False` is stripped by Pydantic AI for any model whose profile does not support the
# toggle, so one setting covers every provider the `--model` flag can name. On Deepseek V4 it
# becomes `reasoning_effort="none"`, which is what keeps thinking tokens out of the output count.
_MODEL_SETTINGS = ModelSettings(thinking=_SETTINGS.thinking)

_AGENT = Agent(
    _SETTINGS.model,
    name=AGENT_NAME,
    instructions=system_prompt(_SETTINGS),
    deps_type=KitDeps,
    toolsets=[_TOOLSET],
    model_settings=_MODEL_SETTINGS,
    capabilities=[
        TemporalAgentKitDurability(
            # One model request gets its own timeout: the harness default of 60 seconds is shorter than
            # a slow model's first token, and a timeout there is retried, so the run pays for the same
            # request several times over before it ever completes.
            model_activity_config={
                "start_to_close_timeout": timedelta(seconds=_SETTINGS.model_activity_seconds),
                # Pydantic AI's own non-retryable names are merged in alongside this one.
                "retry_policy": RetryPolicy(non_retryable_error_types=[_TOKEN_LIMIT_ERROR]),
            },
        )
    ],
)


@agent.defn(name="BenchmarkAgent")
class BenchmarkAgentWorkflow:
    """An agent that answers one benchmark task from pages it fetches under one route's rules."""

    @agent.init
    def __init__(self, config: AgentConfig) -> None:
        self._runner = AgentWorkflowRunner(
            config,
            stream=WorkflowStream(),
            # The run is unattended and the only tool is a read that already refuses anything off
            # the allowlist, so there is no human to gate on.
            approval_policy_default=ToolApprovalPolicy.dangerously_skip_all(),
        )
        self._history: list[ModelMessage] = []

    @agent.accepts
    async def ask(self, message: TextMessage) -> BenchmarkAnswer:
        """Answer one question using only pages fetched with `fetch_url`."""
        # The run accumulates into a usage object this handler owns, so the token spend is
        # readable even on the path where the limit fires and there is no result to read it off.
        usage = RunUsage()
        limits = UsageLimits(total_tokens_limit=_SETTINGS.token_budget)
        try:
            result = await _AGENT.run(
                message.text,
                deps=KitDeps(runner=self._runner),
                message_history=self._history,
                usage=usage,
                usage_limits=limits,
            )
        except UsageLimitExceeded as exc:
            # Scoreable, not a crash: reply with the reason and the tokens spent so the run still
            # writes its artifacts. The CLI turns a non-null `failure` into a non-zero exit.
            return _answer("", usage, failure=f"token budget exhausted: {exc}")
        except ActivityError as exc:
            # The same limit, hit inside the model activity: it reaches the workflow wrapped, so
            # unwrap before deciding, and re-raise anything that is not the token budget.
            if not _is_token_limit(exc):
                raise
            return _answer("", usage, failure=f"token budget exhausted: {exc}")

        self._history = result.all_messages()
        # `usage` is a property on pydantic-ai 2.34 and was a method on earlier versions; accept
        # either rather than pinning the rig to one of them.
        run_usage = result.usage
        if callable(run_usage):
            run_usage = run_usage()
        return _answer(str(result.output), run_usage)


def _is_token_limit(error: BaseException) -> bool:
    """True when a wrapped Temporal failure carries Pydantic AI's usage-limit error."""
    cause: BaseException | None = error
    while cause is not None:
        if isinstance(cause, ApplicationError) and cause.type == _TOKEN_LIMIT_ERROR:
            return True
        cause = cause.__cause__
    return False


def _answer(text: str, usage: object, *, failure: str | None = None) -> BenchmarkAnswer:
    return BenchmarkAnswer(
        text=text,
        input_tokens=getattr(usage, "input_tokens", None),
        output_tokens=getattr(usage, "output_tokens", None),
        total_tokens=getattr(usage, "total_tokens", None),
        model_requests=getattr(usage, "requests", None),
        failure=failure,
    )
