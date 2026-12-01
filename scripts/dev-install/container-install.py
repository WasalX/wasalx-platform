#!/usr/bin/env python3
"""Install or recover a digest-pinned DEV stack through the scoped Compose wrapper."""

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
PULL = run_path(str(HERE / "templates/pull-agent.py"))
CANDIDATE_ID = re.compile(r"[0-9a-f]{40}-[1-9][0-9]*-[1-9][0-9]*")
PG_QUERY = """
BEGIN READ ONLY;
SELECT coalesce(json_agg(json_build_object('name',name,'checksum_sha256',checksum_sha256)
                        ORDER BY name),'[]') FROM public.wasalx_schema_migrations;
COMMIT;
"""


class Refusal(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Refusal(reason)


def record(path, data):
    PULL["durable_replace"](path, PULL["json_bytes"](data))


def binding(path):
    with path.open("rb") as data:
        return "sha256:" + hashlib.file_digest(data, "sha256").hexdigest()


def path_of(value, field, kind, *, private=True):
    require(
        isinstance(value, str) and Path(value).is_absolute(),
        f"{field}: absolute path required",
    )
    path = Path(value)
    require(path.resolve(strict=True) == path and kind(path), f"{field}: invalid path")
    require(
        not private or not path.stat().st_mode & 0o077,
        f"{field}: private permissions required",
    )
    return path


def config_from_environment():
    config_path = path_of(
        os.environ.get("WASALX_DEV_CONTAINER_CONFIG"), "config", Path.is_file
    )
    config = json.loads(config_path.read_bytes())
    fields = {
        "project",
        "project_dir",
        "state_dir",
        "snapshot_dir",
        "lock_file",
        "env_file",
        "recipe",
        "cgroup_parent",
        "compose_command",
        "baseline_candidate",
    }
    require(
        isinstance(config, dict) and config.keys() == fields,
        "container config fields are invalid",
    )
    for key in ("state_dir", "snapshot_dir"):
        config[key] = path_of(config[key], key, Path.is_dir)
    for key in ("lock_file", "env_file"):
        config[key] = path_of(config[key], key, Path.is_file)
    for key, kind in (("project_dir", Path.is_dir), ("recipe", Path.is_file)):
        config[key] = path_of(config[key], key, kind, private=False)
    if config["baseline_candidate"] is not None:
        config["baseline_candidate"] = path_of(
            config["baseline_candidate"], "baseline_candidate", Path.is_dir
        )
    require(
        config["project"] == "wasalx-dev", "project: expected the DEV Compose project"
    )
    require(
        config["env_file"] == config["project_dir"] / "deploy/dev.env",
        "env_file: wrapper path mismatch",
    )
    require(
        config["lock_file"].parent == config["state_dir"],
        "lock_file: must be under state_dir",
    )
    require(
        all(
            config[key].is_relative_to(config["project_dir"])
            for key in ("state_dir", "snapshot_dir")
        ),
        "state and snapshots must be inside the project",
    )
    require(
        re.fullmatch(r"[a-z0-9-]+\.slice", config["cgroup_parent"]),
        "invalid Compose cgroup",
    )
    cmd = config["compose_command"]
    require(
        isinstance(cmd, list)
        and cmd
        and all(isinstance(part, str) and part and "\0" not in part for part in cmd)
        and Path(cmd[0]).is_absolute()
        and Path(cmd[0]).is_file()
        and os.access(cmd[0], os.X_OK),
        "compose_command: executable absolute wrapper prefix required",
    )
    return config


def candidate(work):
    path_of(str(work), "candidate directory", Path.is_dir)
    offer = json.loads((work / "candidate.json").read_bytes())
    for field in ("commit", "tree", "previousCommit"):
        require(
            PULL["matches"](PULL["SHA"], offer[field]), "invalid candidate Git identity"
        )
    require(
        CANDIDATE_ID.fullmatch(work.name)
        and work.name
        == offer["id"]
        == f"{offer['commit']}-{offer['run']}-{offer['attempt']}"
        and all(PULL["positive_int"](offer[key]) for key in ("run", "attempt"))
        and type(offer["version"]) is int
        and offer["version"] == 1,
        "invalid candidate coordinates",
    )
    require(
        offer["manifestDigest"] == binding(work / PULL["ASSET"]),
        "candidate manifest checksum mismatch",
    )
    return offer


class Installation:
    def __init__(self, config, work, lock):
        self.config, self.work, self.lock = config, work, lock
        require(work.parent == config["state_dir"], "candidate is outside agent state")
        self.offer = candidate(work)
        self.source = work / "source"
        self.journal = work / "container-install.json"
        self.snapshot = config["snapshot_dir"] / f"{work.name}.dump"
        self.compose_file = config["project_dir"] / "deploy/compose.yaml"
        self.env_file = config["env_file"]
        require(
            not self.compose_file.with_name("compose.digest.yaml").exists()
            and not self.compose_file.with_name("compose.digest.yaml").is_symlink(),
            "an extra digest override would replace the admitted model",
        )
        self.env = {
            key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ
        }
        self.env.update(
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL=os.devnull,
            GIT_TERMINAL_PROMPT="0",
            GIT_ALLOW_PROTOCOL="https",
        )

    def run(
        self,
        args,
        description,
        *,
        cwd=None,
        seconds=30,
        data=None,
        source=None,
        output=None,
        env=None,
        check=True,
    ):
        try:
            with subprocess.Popen(
                args,
                cwd=cwd or self.config["project_dir"],
                env=self.env | (env or {}),
                start_new_session=True,
                pass_fds=(self.lock,),
                stderr=subprocess.DEVNULL,
                stdin=subprocess.PIPE
                if data is not None
                else source or subprocess.DEVNULL,
                stdout=output or subprocess.PIPE,
            ) as child:
                try:
                    stdout, _ = child.communicate(data, timeout=seconds)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
                    raise
                if child.returncode and check:
                    raise Refusal(f"{description} failed")
                return stdout
        except (OSError, subprocess.SubprocessError) as error:
            raise Refusal(f"{description} failed") from error

    def git(self, work, *args, **kwargs):
        return (
            self.run(
                ["git", "--no-replace-objects", *args],
                f"Git {args[0]}",
                cwd=work,
                **kwargs,
            )
            .decode()
            .strip()
        )

    def checkout(self, work, offer, *, fetch=False):
        source = work / "source"
        if fetch:
            source.mkdir(exist_ok=True)
            if not (source / ".git").is_dir():
                self.git(source, "init", "--quiet")
            if not self.git(
                source, "rev-parse", "--verify", "--quiet", "HEAD", check=False
            ):
                self.git(
                    source,
                    "fetch",
                    "--quiet",
                    "--depth=1",
                    "--no-tags",
                    f"{PULL['GITHUB_WEB']}{PULL['REPO']}.git",
                    offer["commit"],
                    seconds=180,
                )
                self.git(
                    source, "checkout", "--quiet", "--detach", "FETCH_HEAD", seconds=60
                )
        require(
            not source.is_symlink()
            and self.git(source, "rev-parse", "HEAD", "HEAD^{tree}").splitlines()
            == [offer["commit"], offer["tree"]],
            "candidate source commit or tree mismatch",
        )
        require(
            not self.git(source, "status", "--porcelain=v1", "--untracked-files=all"),
            "candidate checkout is dirty",
        )

    def stage(self, action, args, *, source=None):
        return json.loads(
            self.run(
                ["node", HERE / "container-stack.mjs", action],
                action,
                cwd=source or self.source,
                data=PULL["json_bytes"](args),
            )
        )

    def plan(self, work, offer):
        return self.stage(
            "plan",
            {
                "offer": offer,
                "work": str(work),
                "recipe": str(self.config["recipe"]),
                "projectRoot": str(self.config["project_dir"]),
                "cgroup": self.config["cgroup_parent"],
            },
            source=work / "source",
        )

    def baseline(self):
        good = self.work.parent / "last-good.json"
        previous = json.loads(good.read_bytes()) if good.exists() else {}
        identifier = previous.get("id")
        require(
            identifier is None or PULL["matches"](CANDIDATE_ID, identifier),
            "invalid last-good candidate id",
        )
        path = (
            self.work.parent / identifier
            if identifier
            else self.config["baseline_candidate"]
        )
        require(path is not None, "last-good Compose baseline is missing")
        old = candidate(path)
        require(
            old["commit"]
            == self.offer["previousCommit"]
            == previous.get("commit", old["commit"]),
            "last-good commit mismatch",
        )
        self.checkout(path, old)
        return self.plan(path, old)

    def compose(self, *args, seconds=30):
        return self.run(
            [*self.config["compose_command"], *args],
            f"Compose {args[0]}",
            seconds=seconds,
        )

    def activate(self, model):
        record(self.compose_file, model)
        self.compose("config")

    def health(self, model):
        self.stage(
            "verify-stack", {"model": model, "output": self.compose("ps").decode()}
        )
        for service in ("portal", "control-api", "keycloak"):
            self.compose("exec", service, "health")

    def up(self, model):
        self.activate(model)
        self.compose("up", "-d", "--wait", seconds=720)

    def postgres(self, tool, *args, **kwargs):
        return self.run([tool, *args], tool, env=self.pg_env, **kwargs)

    def snapshot_database(self):
        temporary = self.snapshot.with_suffix(".tmp")
        with temporary.open("wb") as output:
            self.postgres(
                "pg_dump", "-Fc", "-w", "--dbname=wasalx", seconds=1200, output=output
            )
            require(output.tell() > 0, "pg_dump produced an empty snapshot")
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(self.snapshot)
        directory = os.open(self.snapshot.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        previous = sorted(
            (
                item
                for item in self.snapshot.parent.glob("*.dump")
                if item != self.snapshot and CANDIDATE_ID.fullmatch(item.stem)
            ),
            key=lambda item: item.stat().st_mtime_ns,
            reverse=True,
        )
        for item in previous[1:]:
            item.unlink()

    def database_only(self, model):
        return {**model, "services": {"postgres": model["services"]["postgres"]}}

    def execute(self, action):
        self.checkout(self.work, self.offer, fetch=action != "recover")
        current = self.plan(self.work, self.offer)
        env_digest = binding(self.env_file)
        if action in ("prepare", "install"):
            self.run(
                [
                    "node",
                    self.source / "scripts/release/preflight-full-env.mjs",
                    "--env-file",
                    self.env_file,
                ],
                "full environment preflight",
            )
        credentials = self.stage("host-env", {"envFile": str(self.env_file)})
        self.pg_env = {
            "PGHOST": "127.0.0.1",
            "PGPORT": credentials["port"],
            "PGUSER": "wasalx",
            "PGPASSWORD": credentials["password"],
            "PGCONNECT_TIMEOUT": "10",
        }
        if action == "prepare":
            record(self.work / "compose.prepared.json", current)
            return "PREPARED"
        state = (
            json.loads(self.journal.read_bytes())
            if self.journal.exists()
            else {
                "phase": "unchanged",
                "env": env_digest,
                "recipe": binding(self.config["recipe"]),
            }
        )
        require(
            state["env"] == env_digest
            and state["recipe"] == binding(self.config["recipe"]),
            "deployment inputs changed during the transaction",
        )
        phase = state["phase"]
        if phase == "healthy":
            self.activate(current)
            self.health(current)
            return "HEALTHY"
        old = self.baseline()
        if action == "recover":
            return self.recover(old, state)
        require(phase == "unchanged", "interrupted deployment requires recover")

        self.activate(old)
        self.snapshot_database()
        try:
            ledger = json.loads(
                self.postgres(
                    "psql",
                    "-XqwAt",
                    "--dbname=wasalx",
                    "-v",
                    "ON_ERROR_STOP=1",
                    "-c",
                    PG_QUERY,
                )
            )
            pending = self.stage("admit-hosted", {"ledger": ledger})
            self.activate(current)
            self.compose("pull", seconds=720)
        except ValueError as error:
            self.activate(old)
            self.health(old)
            print(
                f"DEV_CONTAINER_ADMISSION_FAILED: {error if isinstance(error, Refusal) else type(error).__name__}",
                file=sys.stderr,
            )
            return "GATE_FAILED"

        state.update(phase="preparing", pending=pending)
        record(self.journal, state)
        if pending:
            # Refresh the snapshot with application writers stopped.
            self.activate(old)
            self.compose("down", seconds=180)
            self.up(self.database_only(old))
            self.snapshot_database()
        state.update(phase="replacing", snapshot=binding(self.snapshot))
        record(self.journal, state)
        self.up(current)
        self.health(current)
        record(self.journal, {**state, "phase": "healthy"})
        return "HEALTHY"

    def recover(self, old, state):
        phase = state["phase"]
        if phase in ("unchanged", "restored"):
            self.activate(old)
            self.health(old)
            return "UNCHANGED" if phase == "unchanged" else "RESTORED"
        if phase == "replacing" and state["pending"]:
            marker = f"DEV_MIGRATION_STARTED={self.offer['id']}"
            logs = self.compose("logs", seconds=90).decode(errors="replace")
            require(
                any(
                    "migrate" in line.partition("|")[0]
                    and line.partition("|")[2].strip() == marker
                    for line in logs.splitlines()
                ),
                "pending migration start has no durable evidence",
            )
            state["phase"] = phase = "restore-database"
            record(self.journal, state)
        if phase == "restore-database":
            self.compose("down", seconds=180)
            self.up(self.database_only(old))
            require(
                binding(self.snapshot) == state["snapshot"],
                "snapshot checksum mismatch",
            )
            with self.snapshot.open("rb") as source:
                self.postgres("pg_restore", "--list", source=source)
                source.seek(0)
                self.postgres(
                    "pg_restore",
                    "--clean",
                    "--if-exists",
                    "--create",
                    "--exit-on-error",
                    "-w",
                    "--dbname=postgres",
                    source=source,
                    seconds=1200,
                )
            state["phase"] = "database-restored"
            record(self.journal, state)
        else:
            require(
                phase in ("preparing", "replacing", "database-restored"),
                "unknown recovery phase",
            )
        self.activate(old)
        self.compose("pull", seconds=720)
        self.up(old)
        self.health(old)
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
        config = config_from_environment()
        with config["lock_file"].open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = Installation(config, args.candidate_dir, lock.fileno()).execute(
                args.action
            )
        print(f"DEV_DEPLOY_{result}")
        return 0
    except (OSError, KeyError, TypeError, ValueError) as error:
        reason = str(error) if isinstance(error, Refusal) else type(error).__name__
        print(f"DEV_CONTAINER_{args.action.upper()}_FAILED: {reason}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
