# ABOUTME: Loads `agents/benchmark/.env.local` into the process environment at CLI start.
#
# Matt runs the rig from PowerShell, where exporting a file of variables is four lines of
# `Set-Item` before every session. The rig can read the file itself. Variables already set in the
# shell always win: an explicit `$env:TEMPORAL_ADDRESS` for one run is not to be overwritten by a
# file the operator forgot was there.
#
# A line can hold a 1Password reference (`op://<vault>/<item>/<field>`) in place of a key. The
# loader swaps it for the value by asking the `op` CLI, so the file holds no secret.

from __future__ import annotations

import os
import re
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path

__all__ = ["EnvReferenceError", "default_env_file", "load_env_file", "read_reference"]

PROJECT_ROOT = Path(__file__).resolve().parents[1]
ENV_FILE_NAME = ".env.local"
REFERENCE_PREFIX = "op://"
OP_TIMEOUT_SECONDS = 120


class EnvReferenceError(SystemExit):
    """A reference in the env file could not be read. Ends the command with the reason.

    The message names the variable and the file. It leaves out the reference and whatever `op`
    printed, because a run's output is kept and the reference says how the vault is laid out.
    """

    def __init__(self, name: str, file_path: Path, reason: str) -> None:
        super().__init__(f"error: {name} in {file_path} is a 1Password reference, and {reason}.")


def read_reference(reference: str) -> str:
    """The value a 1Password reference names, read by the `op` CLI.

    Raises `LookupError` with the reason when `op` is absent, refuses, or does not answer.
    """
    op = shutil.which("op")
    if op is None:
        raise LookupError("the 1Password CLI, `op`, is not on PATH")
    try:
        result = subprocess.run(
            [op, "read", "--no-newline", reference],
            capture_output=True,
            text=True,
            timeout=OP_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired:
        raise LookupError(f"`op` did not answer within {OP_TIMEOUT_SECONDS} seconds") from None
    if result.returncode != 0 or not result.stdout:
        raise LookupError(
            f"`op read` could not read it (exit {result.returncode}). Check that you are signed "
            "in to 1Password and that the item exists"
        )
    return result.stdout


def default_env_file() -> Path:
    """The env file the CLIs load: `BENCHMARK_ENV_FILE` if set, else `agents/benchmark/.env.local`.

    The override exists so a run can be told to read a different file, and so a test can point at
    a path that does not exist and get the machine's real keys out of its way.
    """
    from_env = os.environ.get("BENCHMARK_ENV_FILE")
    if from_env is not None:
        return Path(from_env).expanduser()
    return PROJECT_ROOT / ENV_FILE_NAME


def _value(raw: str) -> str:
    """One line's value: quotes removed, and an unquoted trailing comment removed with them.

    A quoted value is taken whole, so a `#` inside quotes is part of the key. An unquoted value
    loses everything from a whitespace-preceded `#` on, which is where a comment can be, and keeps
    a `#` that sits inside the value itself.
    """
    value = raw.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
        return value[1:-1]
    return _COMMENT.split(value, maxsplit=1)[0].strip()


# A comment starts at a `#` that follows whitespace, or at one that starts the value.
_COMMENT = re.compile(r"(?:(?<=\s)|^)#")


def load_env_file(
    path: Path | None = None,
    environ: dict[str, str] | None = None,
    read: Callable[[str], str] = read_reference,
) -> list[str]:
    """Set variables from `path` that are not already set, and return the names set.

    A value that is a 1Password reference is swapped for what `read` returns for it. A variable
    the shell already set is left alone and its reference is never read, so a run started under
    `op run` asks 1Password once and not twice. A reference that cannot be read ends the command:
    a run that carried on would send the reference text to the provider as its key.

    A missing file is not an error: the rig runs on a machine where every key is exported in the
    shell just as well as on one where none are. Lines that are blank, commented, or not
    `NAME=value` are skipped, and a `export ` prefix and surrounding quotes are tolerated because
    the same file gets sourced by hand.

    "Already set" means the name is present, empty value included: `$env:TEMPORAL_API_KEY = ""` is
    how a run is told to use the local dev server, and a file that filled it back in would undo
    exactly the override the operator just made.
    """
    target = environ if environ is not None else os.environ
    file_path = path or default_env_file()
    if not file_path.is_file():
        return []

    loaded: list[str] = []
    for line in file_path.read_text(encoding="utf-8-sig").splitlines():
        text = line.strip()
        if not text or text.startswith("#"):
            continue
        if text.startswith("export "):
            text = text[len("export ") :].strip()
        name, separator, value = text.partition("=")
        name = name.strip()
        if not separator or not name or not name.replace("_", "").isalnum():
            continue
        value = _value(value)
        if name in target:
            continue
        if value.startswith(REFERENCE_PREFIX):
            try:
                value = read(value)
            except LookupError as reason:
                raise EnvReferenceError(name, file_path, str(reason)) from None
        target[name] = value
        loaded.append(name)
    return loaded
