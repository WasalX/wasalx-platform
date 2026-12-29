#!/usr/bin/env python3
"""Install or recover a digest-pinned DEV stack through the scoped Compose wrapper."""

import argparse
import fcntl
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
from contextlib import suppress
from pathlib import Path
from runpy import run_path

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
    config["project_dir"] = path_of(
        config["project_dir"], "project_dir", Path.is_dir, private=False
    )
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
    require(
        offer["composeDigest"] == binding(work / "dev-compose.json"),
        "candidate Compose checksum mismatch",
    )
    return offer


class Installation:
    def __init__(self, config, work, lock):
        self.config, self.work, self.lock = config, work, lock
        require(work.parent == config["state_dir"], "candidate is outside agent state")
        self.offer = candidate(work)
        self.source = work / "source"
        self.journal = work / "container-install.json"
        self.log = config["state_dir"] / "installer.stderr.log"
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
            with (
                self.log.open("ab") as diagnostics,
                subprocess.Popen(
                    args,
                    cwd=cwd or self.config["project_dir"],
                    env=self.env | (env or {}),
                    start_new_session=True,
                    pass_fds=(self.lock,),
                    stderr=diagnostics,
                    stdin=subprocess.PIPE
                    if data is not None
                    else source or subprocess.DEVNULL,
                    stdout=output or subprocess.PIPE,
                ) as child,
            ):
                try:
                    stdout, _ = child.communicate(data, timeout=seconds)
                except subprocess.TimeoutExpired:
                    with suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGTERM)
                    try:
                        child.communicate(timeout=10)
                    except subprocess.TimeoutExpired:
                        with suppress(ProcessLookupError):
                            os.killpg(child.pid, signal.SIGKILL)
                        child.communicate(timeout=10)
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

    def prepare(self):
        model = self.stage("plan", {"offer": self.offer, "work": str(self.work)})
        path = self.work / "compose.prepared.json"
        record(path, model)
        record(
            self.work / "compose.prepared-binding.json",
            {
                "commit": self.offer["commit"],
                "manifestDigest": self.offer["manifestDigest"],
                "composeDigest": self.offer["composeDigest"],
                "preparedDigest": binding(path),
            },
        )

    @staticmethod
    def prepared(work, offer):
        path = work / "compose.prepared.json"
        require(
            json.loads((work / "compose.prepared-binding.json").read_bytes())
            == {
                "commit": offer["commit"],
                "manifestDigest": offer["manifestDigest"],
                "composeDigest": offer["composeDigest"],
                "preparedDigest": binding(path),
            },
            "prepared Compose binding mismatch",
        )
        return json.loads(path.read_bytes())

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
        return self.prepared(path, old)

    def compose(self, *args, seconds=30, source=None, output=None):
        return self.run(
            [*self.config["compose_command"], *args],
            f"Compose {args[0]}",
            seconds=seconds,
            source=source,
            output=output,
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
        self.stage("verify-sign-in", {"envFile": str(self.env_file)})

    def prune_assets(self, current, old):
        active = self.config["state_dir"] / "active.json"
        reason = "active_candidate"
        try:
            if active.exists() or active.is_symlink():
                require(
                    not active.is_symlink()
                    and active.is_file()
                    and json.loads(active.read_bytes())["id"] == self.offer["id"],
                    "another deployment may reference assets",
                )
            reason = "asset_keys"
            keys = self.stage(
                "asset-keys", {"current": current, "previous": old}, source=self.work
            )
        except (OSError, KeyError, TypeError, ValueError):
            print(
                f"DEV_ASSET_PRUNE_SKIPPED candidate={self.offer['id']} reason={reason}",
                file=sys.stderr,
            )
            return

        try:
            result = json.loads(self.compose("prune-assets", *keys, seconds=30))
            removed, deferred = result["removed"], result["deferred"]
            require(
                type(removed) is int and removed >= 0 and type(deferred) is bool,
                "invalid asset prune result",
            )
        except (KeyError, TypeError, ValueError):
            print(
                f"DEV_ASSET_PRUNE_FAILED candidate={self.offer['id']}", file=sys.stderr
            )
            return
        print(
            f"DEV_ASSET_PRUNE_COMPLETE candidate={self.offer['id']} "
            f"removed={removed} deferred={str(deferred).lower()}",
            file=sys.stderr,
        )

    def up(self, model):
        self.activate(model)
        self.compose("up", "-d", "--wait", seconds=720)

    def postgres(self, service, tool, *args, **kwargs):
        require(
            service in {"postgres", "keycloak-postgresql", "zammad-postgresql"}
            and service in self.databases,
            "PostgreSQL service is not supported",
        )
        if (
            service == "postgres"
            and tool == "psql"
            and args
            == (
                "-XqwAt",
                "--dbname=wasalx",
                "-v",
                "ON_ERROR_STOP=1",
                "-c",
                PG_QUERY,
            )
        ):
            require(not kwargs, "unexpected pg-ledger options")
            return self.compose("pg-ledger", seconds=30)

        db = self.databases[service]
        if tool == "pg_dump" and args == (
            "-Fc",
            "-w",
            "--dbname=" + db["database"],
        ):
            output = kwargs.pop("output", None)
            seconds = kwargs.pop("seconds", 1200)
            require(output is not None and not kwargs, "unexpected pg_dump options")
            return self.compose("pg-dump", service, seconds=seconds, output=output)

        if tool == "pg_restore" and args == ("--list",):
            source = kwargs.pop("source", None)
            seconds = kwargs.pop("seconds", 30)
            require(source is not None and not kwargs, "unexpected pg_restore options")
            return self.run([tool, *args], tool, seconds=seconds, source=source)

        if tool == "pg_restore" and args == (
            "--clean",
            "--if-exists",
            "--create",
            "--exit-on-error",
            "-w",
            "--dbname=postgres",
        ):
            source = kwargs.pop("source", None)
            seconds = kwargs.pop("seconds", 1200)
            require(source is not None and not kwargs, "unexpected pg_restore options")
            return self.compose("pg-restore", service, seconds=seconds, source=source)

        raise Refusal("unsupported PostgreSQL invocation")

    def snapshot_path(self, service):
        return self.config["snapshot_dir"] / f"{self.work.name}.{service}.dump"

    def clear_temporary_dumps(self):
        for path in self.config["snapshot_dir"].glob("*.tmp"):
            identifier, separator, service = path.stem.partition(".")
            if (
                separator
                and service in self.databases
                and CANDIDATE_ID.fullmatch(identifier)
            ):
                path.unlink()

    def snapshot_databases(self):
        digests = {}
        for service, db in self.databases.items():
            path = self.snapshot_path(service)
            temporary = path.with_suffix(".tmp")
            with temporary.open("wb") as output:
                self.postgres(
                    service,
                    "pg_dump",
                    "-Fc",
                    "-w",
                    "--dbname=" + db["database"],
                    seconds=1200,
                    output=output,
                )
                require(output.tell() > 0, "pg_dump produced an empty snapshot")
                output.flush()
                os.fsync(output.fileno())
            temporary.replace(path)
            digests[service] = binding(path)
        directory = os.open(self.config["snapshot_dir"], os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        previous = {}
        for path in self.config["snapshot_dir"].glob("*.dump"):
            identifier, separator, service = path.stem.partition(".")
            if (
                separator
                and service in self.databases
                and CANDIDATE_ID.fullmatch(identifier)
                and identifier != self.work.name
            ):
                previous.setdefault(identifier, {})[service] = path
        complete = [
            key
            for key, paths in previous.items()
            if paths.keys() == self.databases.keys()
        ]
        keep = max(
            complete,
            key=lambda key: max(
                path.stat().st_mtime_ns for path in previous[key].values()
            ),
            default=None,
        )
        for identifier, paths in previous.items():
            if identifier != keep:
                for path in paths.values():
                    path.unlink()
        return digests

    def database_only(self, model):
        names = set(self.databases) | {"dev-assets"}
        return {
            **model,
            "services": {
                name: service
                for name, service in model["services"].items()
                if name in names
            },
        }

    def execute(self, action):
        if action == "prepare":
            self.checkout(self.work, self.offer, fetch=True)
            self.run(
                [
                    "node",
                    self.source / "scripts/release/preflight-full-env.mjs",
                    "--env-file",
                    self.env_file,
                ],
                "full environment preflight",
            )
        self.databases = {
            db["service"]: db
            for db in self.stage(
                "host-env", {"envFile": str(self.env_file)}, source=self.work
            )
        }
        self.clear_temporary_dumps()
        if action == "prepare":
            self.prepare()
            return "PREPARED"
        current = self.prepared(self.work, self.offer)
        if action == "verify":
            self.health(current)
            return "HEALTHY"
        env_digest = binding(self.env_file)
        state = (
            json.loads(self.journal.read_bytes())
            if self.journal.exists()
            else {"phase": "unchanged", "env": env_digest}
        )
        require(
            state["env"] == env_digest,
            "deployment environment changed during the transaction",
        )
        phase = state["phase"]
        if phase == "healthy":
            self.activate(current)
            self.health(current)
            return "HEALTHY"
        old = self.baseline()
        if action == "recover":
            return self.recover(current, old, state)
        require(phase == "unchanged", "interrupted deployment requires recover")

        try:
            ledger = json.loads(
                self.postgres(
                    "postgres",
                    "psql",
                    "-XqwAt",
                    "--dbname=wasalx",
                    "-v",
                    "ON_ERROR_STOP=1",
                    "-c",
                    PG_QUERY,
                )
            )
        except Refusal:
            return "RETRYABLE"
        self.checkout(self.work, self.offer)
        admission = self.stage("admit-hosted", {"ledger": ledger})
        if admission.get("refused"):
            self.activate(old)
            self.health(old)
            return "GATE_FAILED"
        self.activate(current)
        try:
            self.compose("pull", seconds=720)
        except Refusal:
            self.activate(old)
            return "RETRYABLE"

        # PostgreSQL, Keycloak and Zammad may all write during startup.
        state["phase"] = "preparing"
        record(self.journal, state)
        self.activate(old)
        self.compose("down", seconds=180)
        self.up(self.database_only(old))
        state.update(phase="replacing", snapshots=self.snapshot_databases())
        record(self.journal, state)
        self.up(current)
        self.health(current)
        record(self.journal, {**state, "phase": "healthy"})
        self.prune_assets(current, old)
        return "HEALTHY"

    def recover(self, current, old, state):
        phase = state["phase"]
        if phase in ("unchanged", "restored"):
            self.activate(old)
            self.health(old)
            return "UNCHANGED" if phase == "unchanged" else "RESTORED"
        if phase in ("replacing", "restore-databases"):
            require(
                set(state["snapshots"]) == self.databases.keys(),
                "snapshot inventory mismatch",
            )
            for service, expected in state["snapshots"].items():
                path = self.snapshot_path(service)
                require(binding(path) == expected, "snapshot checksum mismatch")
                with path.open("rb") as source:
                    self.postgres(service, "pg_restore", "--list", source=source)
            state["phase"] = "restore-databases"
            record(self.journal, state)
            self.activate(current)
            self.compose("down", seconds=180)
            self.up(self.database_only(old))
            for service in self.databases:
                with self.snapshot_path(service).open("rb") as source:
                    self.postgres(
                        service,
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
            state["phase"] = "databases-restored"
            record(self.journal, state)
        else:
            require(
                phase in ("preparing", "databases-restored"), "unknown recovery phase"
            )
        self.activate(old)
        self.compose("pull", seconds=720)
        self.up(old)
        self.health(old)
        record(self.journal, {**state, "phase": "restored"})
        return "RESTORED"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("prepare", "install", "recover", "verify"))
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
