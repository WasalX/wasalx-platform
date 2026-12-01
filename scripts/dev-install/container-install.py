#!/usr/bin/env python3
"""Install or recover an admitted DEV candidate on the configured Compose project."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
from runpy import run_path
import signal
import subprocess
import sys


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
PULL = run_path(str(HERE / "templates/pull-agent.py"))
class Refusal(ValueError):
    pass


CANDIDATE_ID = re.compile(r"[0-9a-f]{40}-[1-9][0-9]*-[1-9][0-9]*")
DATABASE = ("postgres", "wasalx", "wasalx")
WAIT = "600"


def require(condition, reason):
    if not condition:
        raise Refusal(reason)


def record(path, data):
    PULL["durable_replace"](path, PULL["json_bytes"](data))


def binding(path):
    with path.open("rb") as data:
        return "sha256:" + hashlib.file_digest(data, "sha256").hexdigest()


def private_path(value, field, kind):
    require(isinstance(value, str) and Path(value).is_absolute(), f"{field}: absolute path required")
    path = Path(value)
    require(path.resolve(strict=True) == path and kind(path), f"{field}: invalid path")
    require(not path.stat().st_mode & 0o077, f"{field}: private permissions required")
    return path


def read_config():
    path = private_path(os.environ.get("WASALX_DEV_CONTAINER_CONFIG"), "config", Path.is_file)
    config = json.loads(path.read_bytes())
    require(isinstance(config, dict) and set(config) == {
        "project", "docker_command", "env_file", "lock_file", "snapshot_dir", "baseline_candidate"
    }, "container config fields are invalid")
    docker = config["docker_command"]
    require(isinstance(docker, list) and docker and all(
        isinstance(arg, str) and arg and "\0" not in arg for arg in docker
    ) and Path(docker[0]).is_absolute() and Path(docker[0]).is_file() and os.access(docker[0], os.X_OK),
        "docker_command: executable absolute command prefix required")
    for field in ("env_file", "lock_file"):
        config[field] = private_path(config[field], field, Path.is_file)
    config["snapshot_dir"] = private_path(config["snapshot_dir"], "snapshot_dir", Path.is_dir)
    if config["baseline_candidate"] is not None:
        config["baseline_candidate"] = private_path(config["baseline_candidate"], "baseline_candidate", Path.is_dir)
    require(config["project"] == "wasalx-dev", "project: expected the DEV Compose project")
    require(config["lock_file"] != config["env_file"], "lock_file and env_file must differ")
    return config


def candidate(work):
    private_path(str(work), "candidate directory", Path.is_dir)
    offer = json.loads((work / "candidate.json").read_bytes())
    for key in ("commit", "tree", "previousCommit"):
        require(PULL["matches"](PULL["SHA"], offer[key]), "invalid candidate Git identity")
    require(
        CANDIDATE_ID.fullmatch(work.name)
        and work.name == offer["id"] == f"{offer['commit']}-{offer['run']}-{offer['attempt']}"
        and all(PULL["positive_int"](offer[key]) for key in ("run", "attempt"))
        and type(offer["version"]) is int and offer["version"] == 1,
        "invalid candidate coordinates",
    )
    require(offer["manifestDigest"] == binding(work / PULL["ASSET"]), "candidate manifest checksum mismatch")
    return offer


def call(args, *, cwd, env, lock, seconds=30, data=None, source=None, output=None, check=True):
    with subprocess.Popen(
        args, cwd=cwd, env=env, start_new_session=True, pass_fds=(lock,),
        stdin=subprocess.PIPE if data is not None else source or subprocess.DEVNULL,
        stdout=output or subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as child:
        try:
            stdout, _ = child.communicate(data, timeout=seconds)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            raise
        if check and child.returncode:
            raise subprocess.CalledProcessError(child.returncode, args)
        return stdout


class Stack:
    def __init__(self, config, work, env_file, lock):
        self.work, self.config, self.env_file, self.lock = work, config, env_file, lock
        self.offer = candidate(work)
        self.source = work / "source"
        self.override = work / "compose.digests.json"
        self.env = os.environ.copy()
        for key in ("COMPOSE_ENV_FILES", "COMPOSE_FILE", "COMPOSE_PROJECT_NAME"):
            self.env.pop(key, None)
        self.env.update(
            GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT="0",
            GIT_ALLOW_PROTOCOL="https", COMPOSE_PROFILES="", PORTAL_FIXTURE_ROLE="",
            WASALX_KEYCLOAK_BOOTSTRAP_MODE="preserve-existing",
            WASALX_CANDIDATE_SHA=self.offer["commit"], WASALX_CANDIDATE_TREE=self.offer["tree"],
            COMMIT_SHA=self.offer["commit"],
        )
        self.docker = config["docker_command"]
        self.base = [
            "compose", "-p", config["project"], "--env-file", str(env_file),
            "-f", "compose.yaml", "-f", "compose.full.yaml", "--profile", "full",
            "--profile", "runtime-workers",
        ]

    def run(self, args, *, env_extra=None, **kwargs):
        return call(args, cwd=self.source, env=self.env | (env_extra or {}), lock=self.lock, **kwargs)

    def git(self, *args, **kwargs):
        return self.run(["git", "--no-replace-objects", *args], **kwargs).decode().strip()

    def checkout(self, fetch=False):
        if fetch and not self.source.exists():
            self.source.mkdir()
            self.source.chmod(0o755)
        if fetch and not (self.source / ".git").is_dir():
            self.git("init", "--quiet")
        if fetch and not self.git("rev-parse", "--verify", "--quiet", "HEAD", check=False):
            self.git("fetch", "--quiet", "--depth=1", "--no-tags",
                     f"{PULL['GITHUB_WEB']}{PULL['REPO']}.git", self.offer["commit"], seconds=180)
            # Bind mounts are read by non-root processes inside the containers.
            old_umask = os.umask(0o022)
            try:
                self.git("checkout", "--quiet", "--detach", "FETCH_HEAD")
            finally:
                os.umask(old_umask)
        require(self.git("rev-parse", "HEAD", "HEAD^{tree}").splitlines() ==
                [self.offer["commit"], self.offer["tree"]], "candidate source commit or tree mismatch")
        require(not self.git("status", "--porcelain=v1", "--untracked-files=all"), "candidate checkout is dirty")

    def stage(self, action):
        try:
            return json.loads(self.run(
                ["node", HERE / "container-stack.mjs", action],
                data=PULL["json_bytes"]({
                    "offer": self.offer, "work": str(self.work), "docker": self.docker,
                    "compose": self.base, "override": str(self.override), "project": self.config["project"],
                }),
                seconds=210,
            ))
        except subprocess.SubprocessError as error:
            raise Refusal(f"container stack {action} failed") from error

    def plan(self):
        plan = self.stage("plan")
        record(self.override, {"services": plan})
        return plan

    def preflight(self):
        self.run(["node", self.source / "scripts/release/preflight-full-env.mjs", "--env-file", self.env_file])

    def compose(self, *args, **kwargs):
        try:
            return self.run([*self.docker, *self.base, "-f", self.override, *args], **kwargs)
        except subprocess.SubprocessError as error:
            raise Refusal(f"Compose {args[0]} failed") from error

    def health(self):
        self.stage("smoke")

    def up(self):
        up = ("up", "-d", "--no-build", "--pull", "never")
        self.compose(*up, "--wait", "--wait-timeout", WAIT, "keycloak", seconds=630)
        keycloak = self.container("keycloak")
        self.compose(*up, "--no-start", "--no-deps", "--force-recreate", "keycloak-bootstrap")
        bootstrap = self.container("keycloak-bootstrap")
        self.run([
            "bash", HERE / "keycloak-bootstrap-prestart.sh", keycloak, bootstrap, "--", *self.docker,
        ], env_extra={"WASALX_KEYCLOAK_EXPECTED_CONTAINER_ID": keycloak})
        self.compose(*up, "--wait", "--wait-timeout", WAIT, seconds=630)
        self.health()

    def container(self, service):
        value = self.compose("ps", "--all", "--quiet", service).decode().strip()
        require(re.fullmatch(r"[0-9a-f]{64}", value), f"{service}: expected one Compose container")
        return value

    def quiesce(self):
        running = self.compose("ps", "--status", "running", "--services").decode().split()
        writers = [service for service in running if service != DATABASE[0]]
        if writers:
            self.compose("stop", "--timeout", "30", *writers, seconds=180)

    def snapshot(self, path):
        temporary = path.with_suffix(".tmp")
        service, user, db = DATABASE
        with temporary.open("wb") as output:
            self.compose("exec", "-T", service, "pg_dump", "-Fc", "-U", user, db,
                         output=output, seconds=300)
            require(output.tell() > 0, "pg_dump produced an empty snapshot")
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(path)
        directory = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        previous = sorted(
            (item for item in path.parent.glob("*.dump")
             if item != path and CANDIDATE_ID.fullmatch(item.stem)),
            key=lambda item: item.stat().st_mtime_ns, reverse=True,
        )
        for item in previous[1:]:
            item.unlink()

    def restore(self, path, expected):
        require(binding(path) == expected, "snapshot checksum mismatch")
        service, user, _ = DATABASE
        with path.open("rb") as source:
            self.compose("exec", "-T", service, "pg_restore", "--list", source=source)
            source.seek(0)
            self.compose("exec", "-T", service, "pg_restore", "--clean", "--if-exists",
                         "--create", "--exit-on-error", "-U", user, "-d", "postgres",
                         source=source, seconds=300)


class Installation:
    def __init__(self, config, work, lock):
        self.config, self.work, self.lock = config, work, lock
        self.journal = work / "container-install.json"
        self.env_file = work / "container.env"
        self.snapshot = config["snapshot_dir"] / f"{work.name}.dump"

    def baseline(self, stack):
        good = self.work.parent / "last-good.json"
        previous = json.loads(good.read_bytes()) if good.exists() else {}
        identifier = previous.get("id")
        require(identifier is None or PULL["matches"](CANDIDATE_ID, identifier), "invalid last-good candidate id")
        path = self.work.parent / identifier if identifier else self.config["baseline_candidate"]
        require(path is not None, "last-good Compose baseline is missing")
        old = Stack(self.config, path, self.env_file, self.lock)
        require(old.offer["commit"] == stack.offer["previousCommit"] ==
                previous.get("commit", stack.offer["previousCommit"]), "last-good commit mismatch")
        old.checkout()
        old.plan()
        return old

    def execute(self, action):
        if action == "prepare":
            require(not self.journal.exists(), "prepared transaction already exists")
        if action in ("prepare", "install") and not self.env_file.exists():
            PULL["durable_replace"](self.env_file, self.config["env_file"].read_bytes())
        stack = Stack(self.config, self.work, self.env_file, self.lock)
        stack.checkout(fetch=action in ("prepare", "install"))
        if action == "prepare":
            stack.preflight()
            stack.plan()
            return "PREPARED"
        if self.journal.exists():
            state = json.loads(self.journal.read_bytes())
            require(state["env"] == binding(self.env_file) and state["project"] == self.config["project"],
                    "deployment environment changed during transaction")
            if state["phase"] == "healthy":
                stack.plan()
                stack.health()
                return "HEALTHY"
            require(action == "recover", "interrupted deployment requires recover")
        else:
            state = {"env": binding(self.env_file), "project": self.config["project"], "phase": "unchanged"}

        old = self.baseline(stack)
        if action == "recover":
            return self.recover(stack, old, state)

        require(binding(self.env_file) == binding(self.config["env_file"]), "configured environment changed after preparation")
        old.snapshot(self.snapshot)
        try:
            stack.preflight()
            stack.plan()
            stack.compose("pull", "--policy", "missing", seconds=600)
            pending = stack.stage("admit-hosted")
        except (subprocess.SubprocessError, ValueError) as error:
            reason = str(error) if isinstance(error, Refusal) else type(error).__name__
            print(f"DEV_CONTAINER_ADMISSION_FAILED: {reason}", file=sys.stderr)
            old.health()
            return "GATE_FAILED"

        state["phase"] = "replacing"
        record(self.journal, state)
        if pending:
            old.quiesce()
            old.snapshot(self.snapshot)
            stack.compose("up", "--no-start", "--no-deps", "--no-build", "--pull", "never", "migrate")
            migration = stack.container("migrate")
            require(self.migration_status(stack, migration)[0] == "created", "candidate migration was not staged")
            state.update(migration=migration, snapshot=binding(self.snapshot))
            record(self.journal, state)
            stack.run([*stack.docker, "start", "--attach", migration], seconds=300)

        stack.up()
        record(self.journal, {**state, "phase": "healthy"})
        return "HEALTHY"

    @staticmethod
    def migration_status(stack, identifier):
        return stack.run([
            *stack.docker, "inspect", "--format",
            "{{.State.Status}} {{.State.StartedAt}}", identifier,
        ]).decode().split()

    def recover(self, stack, old, state):
        if state["phase"] == "unchanged":
            old.health()
            return "UNCHANGED"
        if state["phase"] == "restored":
            old.health()
            return "RESTORED"
        require(state["phase"] in {"replacing", "database-restored"}, "unknown recovery phase")
        if state["phase"] == "replacing" and "migration" in state:
            stack.quiesce()
            status, started = self.migration_status(stack, state["migration"])
            require(status in {"created", "exited"} and re.fullmatch(
                r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z", started
            ), "cannot prove candidate migration start state")
            if status == "exited" and not started.startswith("0001-01-01T00:00:00"):
                old.restore(self.snapshot, state["snapshot"])
            state["phase"] = "database-restored"
            record(self.journal, state)
        old.compose("pull", "--policy", "missing", seconds=600)
        old.up()
        record(self.journal, {**state, "phase": "restored"})
        return "RESTORED"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("prepare", "install", "recover"))
    parser.add_argument("candidate_dir", type=Path)
    parser.add_argument("--target", required=True, choices=("dev",))
    args = parser.parse_args()
    os.umask(0o077)
    try:
        config = read_config()
        with config["lock_file"].open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = Installation(config, args.candidate_dir, lock.fileno()).execute(args.action)
        print(f"DEV_DEPLOY_{result}")
        return 0
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
        reason = str(error) if isinstance(error, Refusal) else type(error).__name__
        print(f"DEV_CONTAINER_{args.action.upper()}_FAILED: {reason}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
