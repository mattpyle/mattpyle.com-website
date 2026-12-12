from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path

import pytest
from temporalio.client import WorkflowExecutionStatus
from temporalio.testing import WorkflowEnvironment

from scripted_run import PAGE_URL, REPLY, TURN_BOUND_SECONDS, TURN_TIMED_OUT

DEV_SERVER_VERSION = "v1.10.2"
DEV_SERVER_DIR = Path.home() / ".cache" / "mattpyle-benchmark" / "temporal-dev-server"
RUNNER = Path(__file__).with_name("scripted_run.py")


@pytest.fixture(scope="module")
def temporal_server():
    DEV_SERVER_DIR.mkdir(parents=True, exist_ok=True)
    loop = asyncio.new_event_loop()
    env = loop.run_until_complete(
        WorkflowEnvironment.start_local(
            download_dest_dir=str(DEV_SERVER_DIR),
            dev_server_download_version=DEV_SERVER_VERSION,
        )
    )
    yield env, loop
    loop.run_until_complete(env.shutdown())
    loop.close()


@dataclass
class Run:
    exit_code: int
    summary: dict
    answer: str
    fetches: list[dict]
    status: WorkflowExecutionStatus | None
    model_attempts: list[int]


@pytest.fixture
def run_rig(temporal_server, pack_file, tmp_path):
    env, loop = temporal_server
    environment = {
        name: value
        for name, value in os.environ.items()
        if not name.startswith(("BENCHMARK_", "TEMPORAL_"))
    }
    environment["BENCHMARK_ENV_FILE"] = str(tmp_path / "absent.env")
    environment["DEEPSEEK_API_KEY"] = "fake-key"
    environment["PYTHONIOENCODING"] = "utf-8"

    def run(script: str, *flags: str) -> Run:
        attempts_file = tmp_path / "model-attempts.txt"
        attempts_file.write_text("", encoding="utf-8")
        out = tmp_path / "runs"
        child = subprocess.run(
            [
                sys.executable, str(RUNNER), script, str(attempts_file),
                "--task", "1",
                "--route", "c",
                "--pack", str(pack_file),
                "--out", str(out),
                "--address", env.client.service_client.config.target_host,
                "--namespace", env.client.namespace,
                "--temporal-api-key", "",
                *flags,
            ],
            env=environment,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=TURN_BOUND_SECONDS * 2,
        )
        attempts = [int(line) for line in attempts_file.read_text(encoding="utf-8").split()]
        if child.returncode == TURN_TIMED_OUT:
            pytest.fail(
                f"the turn did not end in {TURN_BOUND_SECONDS}s; "
                f"model activity attempts: {attempts}"
            )
        summaries = list(out.glob("*/task-1-run.json"))
        if not summaries:
            pytest.fail(f"the run wrote no run.json:\n{child.stderr[-4000:]}")

        [summary_path] = summaries
        run_dir = summary_path.parent
        summary = json.loads(summary_path.read_text(encoding="utf-8"))
        handle = env.client.get_workflow_handle(summary["workflow_id"])
        fetch_lines = (run_dir / "task-1-fetches.jsonl").read_text(encoding="utf-8")
        return Run(
            exit_code=child.returncode,
            summary=summary,
            answer=(run_dir / "task-1-answer.md").read_text(encoding="utf-8"),
            fetches=[json.loads(line) for line in fetch_lines.splitlines()],
            status=loop.run_until_complete(handle.describe()).status,
            model_attempts=attempts,
        )

    return run


def test_a_run_fetches_once_and_replies(run_rig):
    run = run_rig("fetch-once")

    assert run.exit_code == 0
    assert run.summary["failure"] is None
    assert run.answer == REPLY
    assert [(fetch["url"], fetch["served"]) for fetch in run.fetches] == [(PAGE_URL, True)]
    assert run.summary["tokens"] == {
        "input_tokens": 100,
        "output_tokens": 17,
        "total_tokens": 117,
        "model_requests": 2,
        "model_interactions": 2,
    }
    assert run.summary["workflow_ending"] == "completed"
    assert run.status == WorkflowExecutionStatus.COMPLETED
    assert run.model_attempts == [1, 1]


def test_a_budget_spent_in_the_workflow_ends_the_turn(run_rig):
    run = run_rig("fetch-once", "--token-budget", "1")

    assert run.exit_code == 1
    assert run.summary["failure"].startswith(
        "token budget exhausted: Exceeded the total_tokens_limit of 1 "
    )
    assert run.fetches == []
    assert run.summary["workflow_ending"] == "completed"
    assert run.status == WorkflowExecutionStatus.COMPLETED
    assert run.model_attempts == [1]


def test_a_budget_error_from_the_model_activity_ends_the_turn(run_rig):
    run = run_rig("usage-limit")

    assert run.exit_code == 1
    assert run.summary["failure"] == "token budget exhausted: Activity task failed"
    assert run.summary["workflow_ending"] == "completed"
    assert run.status == WorkflowExecutionStatus.COMPLETED
    assert run.model_attempts == [1]


def test_a_started_run_carries_its_queue_and_execution_timeout(run_rig, temporal_server):
    env, loop = temporal_server

    run = run_rig("fetch-once")

    workflow_id = run.summary["workflow_id"]
    started = loop.run_until_complete(env.client.get_workflow_handle(workflow_id).describe())
    assert started.task_queue == f"benchmark-agent-{workflow_id.rsplit('-', 1)[1]}"
    lifetime = started.raw_description.execution_config.workflow_execution_timeout
    assert lifetime.ToTimedelta() > timedelta(seconds=600 + 300 + 30)
