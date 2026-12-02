#!/usr/bin/env python3
"""Exercise the sealed guest trust boundaries and prove the refusals detect mutations."""

from contextlib import redirect_stdout
from copy import deepcopy
import hashlib
import io
import json
import os
from pathlib import Path
import re
from runpy import run_path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock


HERE = Path(__file__).resolve().parent
TEMPLATES = HERE / "templates"
COMMIT = "1" * 40
TREE = "2" * 40
PROJECT = "fixture"
HELD = ("connector-worker", "invitation-mailer")
STARTED = "2000-01-01T00:00:00Z"
NEVER = "0001-01-01T00:00:00Z"


def container(name, image_id, *, project=PROJECT):
    return {
        "Id": image_id,
        "Config": {
            "Labels": {
                "com.docker.compose.project": project,
                "com.docker.compose.service": name,
            }
        },
        "HostConfig": {"RestartPolicy": {"Name": "no", "MaximumRetryCount": 0}},
        "RestartCount": 0,
        "State": {
            "Status": "created",
            "Pid": 0,
            "Running": False,
            "Restarting": False,
            "Paused": False,
            "Dead": False,
            "StartedAt": NEVER,
            "ExitCode": 0,
        },
    }


def namespace(source, **values):
    scope = {"__file__": str(TEMPLATES / "fixture.py"), **values}
    exec(compile(source, "<guest fixture>", "exec"), scope)
    return scope


class GuestSafetyTest(unittest.TestCase):
    def guest_tool_files(self):
        renderer = run_path(str(HERE / "render.py"))
        identity = renderer["load_identity"](HERE / "fixtures/identity.example.json")
        with tempfile.TemporaryDirectory() as temporary:
            packet = Path(temporary) / "guest-tools"
            renderer["render_guest_tools"](identity, packet)
            header, body = (packet / "cloud-config.yaml").read_text().split("\n", 1)
        self.assertEqual(header, "#cloud-config")
        entries = json.loads(body)["write_files"]
        return renderer, identity, {entry["path"]: entry for entry in entries}

    def test_guest_sudoers_only_grants_root_owned_tools_with_no_arguments(self):
        renderer, identity, files = self.guest_tool_files()
        kit = renderer["GUEST_TOOLS"]
        dropin = files["/etc/sudoers.d/wasalx-kit"]
        self.assertEqual(dropin["permissions"], "0440")
        self.assertEqual(
            dropin["content"].splitlines(),
            [
                f'{identity["guest_user"]} ALL=(root) NOPASSWD: NOSETENV: {kit / name} ""'
                for name in ("env-snapshot", "validate")
            ],
        )
        self.assertTrue(all(entry["owner"] == "root:root" for entry in files.values()))
        self.assertEqual(files[str(kit / "original-env")]["permissions"], "0400")
        self.assertEqual(files[str(kit / "original-env")]["content"], identity["original_env"] + "\n")
        for name in ("env-snapshot", "validate"):
            self.assertEqual(files[str(kit / name)]["permissions"], "0555")
        validator = (renderer["ROOT"] / renderer["ENV_VALIDATOR"]).read_bytes()
        module = files[str(kit / "validators" / (hashlib.sha256(validator).hexdigest() + ".mjs"))]
        self.assertEqual(module["permissions"], "0444")
        self.assertEqual(module["content"].encode(), validator)

    def test_template_sudo_calls_match_policy_or_documented_legacy_calls(self):
        _, _, files = self.guest_tool_files()
        dropin = files["/etc/sudoers.d/wasalx-kit"]["content"]
        allowed = [line.split()[-2] for line in dropin.splitlines()]
        # These existing calls still need the guest provisioning grant.
        expected = {
            "dev-guest-phase.sh": [
                'sudo -n env WASALX_INSTALL_EXPECTED_HOSTNAME=$GUEST_HOSTNAME WASALX_DEV_REVIEW_ORIGIN_SUFFIX=$REVIEW_SUFFIX python3 -B" \\',
                """sudo -n docker info --format "{{.ServerVersion}}"' </dev/null >/dev/null 2>&1; do""",
                """sudo -n docker inspect --type container --format '$format' $keycloak_id $bootstrap_id" </dev/null)" || return 75""",
                'sudo -n python3 -I -B -" </dev/null',
                'sudo -n env $bootstrap_mode /usr/bin/python3 -I -B $GUEST_RUN_SCRIPT --preflight" \\',
                'sudo -n env $bootstrap_mode WASALX_KEYCLOAK_EXPECTED_CONTAINER_ID=$keycloak_id /usr/bin/python3 -I -B $GUEST_RUN_SCRIPT" \\',
                'sudo -n env EXPECT_NEVER_STARTED=$never_started EXPECTED_DEV_COMMIT=$expected python3 -I -B -" </dev/null',
            ],
            "native-driver.py": [
                *(f'sudo -n {command}"' for command in allowed),
                'sudo -n env EXPECTED_DEV_COMMIT={previous} /usr/bin/python3 -I -B -",',
            ],
            # These four probes run on the VM host, as its unprivileged VM user.
            "overlay-action.sh": [
                'sudo -n -u "$VM_USER" test -r "$TOP"',
                'sudo -n -u "$VM_USER" test -w "$TOP"; then exit 1; fi',
                'sudo -n -u "$VM_USER" test -r "$OVERLAY"',
                'sudo -n -u "$VM_USER" test -w "$OVERLAY"',
            ],
            "transfer.sh": [
                "sudo -n bash -c '",
                r"""sudo -n bash -c 'test ! -L $support && test \"\$(stat -c %u:%a -- $support)\" = 0:700 && cd $support && $verify_packet'" </dev/null""",
            ],
        }
        actual = {}
        for path in TEMPLATES.rglob("*"):
            if path.is_file():
                calls = re.findall(r"\bsudo\b[^\n]*", path.read_text(encoding="utf-8"))
                if calls:
                    actual[path.relative_to(TEMPLATES).as_posix()] = calls
        self.assertEqual(actual, expected)

    def mutation(self, name, source, before, after, check):
        self.assertIn(before, source, f"mutation anchor missing for {name}")
        mutant = source.replace(before, after, 1)
        check(source)
        with self.assertRaises(AssertionError):
            check(mutant)
        print(f"DEV_GUEST_MUTATION_RED {name}", flush=True)

    def test_census_refuses_missing_invalid_or_ambiguous_inventory(self):
        source = (TEMPLATES / "old-held-readback.py").read_text()
        ids = ["a" * 64, "b" * 64]
        rows = [
            container(name, identity) for name, identity in zip(HELD, ids, strict=True)
        ]
        for name, requested, inspected, before, after, reason in (
            (
                "empty",
                [],
                [],
                "if not ids or not all(",
                "if False and not all(",
                "missing or invalid",
            ),
            (
                "invalid-id",
                ["invalid"],
                rows[:1],
                "if not ids or not all(",
                "if False and not all(",
                "missing or invalid",
            ),
            (
                "changed",
                ids,
                rows[:1],
                "if len(rows) != len(ids):",
                "if False:",
                "census changed",
            ),
            (
                "duplicate",
                ids,
                [rows[0], rows[0]],
                "or name in services",
                "or False",
                "ambiguous",
            ),
            (
                "wrong-project",
                ids,
                [rows[0], container(HELD[1], ids[1], project="other")],
                'labels[PROJECT_LABEL] != POLICY["project"]',
                "False",
                "ambiguous",
            ),
        ):
            with self.subTest(case=name):

                def check(text):
                    scope = namespace(text)
                    scope["POLICY"] = {"project": PROJECT, "held": HELD}
                    scope["docker"] = Mock(
                        side_effect=[
                            " ".join(requested).encode(),
                            json.dumps(inspected).encode(),
                        ]
                    )
                    with self.assertRaisesRegex(ValueError, reason):
                        scope["containers"]()
                    if name in ("empty", "invalid-id"):
                        self.assertEqual(scope["docker"].call_count, 1)

                self.mutation("census-" + name, source, before, after, check)

    def test_held_readback_refuses_changed_service_state(self):
        source = (TEMPLATES / "old-held-readback.py").read_text()
        fixtures = {
            "running": ("Running", True, "state[key] is not False"),
            "restarting": ("Restarting", True, "state[key] is not False"),
            "paused": ("Paused", True, "state[key] is not False"),
            "dead": ("Dead", True, "state[key] is not False"),
            "status": (
                "Status",
                "running",
                'state["Status"] not in ("created", "exited")',
            ),
            "pid": ("Pid", 20, 'state["Pid"] != 0'),
        }
        for name, (key, value, guard) in fixtures.items():
            with self.subTest(case=name):

                def check(text):
                    scope, rows = self.held_fixture(text)
                    rows[HELD[0]]["State"][key] = value
                    with self.assertRaisesRegex(
                        ValueError, "held dev service is active"
                    ):
                        scope["verify_held"](rows)

                self.mutation("held-" + name, source, guard, "False", check)

    def held_fixture(self, source):
        scope = namespace(source)
        scope["POLICY"] = {"project": PROJECT, "held": HELD}
        rows = {
            name: container(name, str(index) * 64) for index, name in enumerate(HELD, 1)
        }
        scope["verify_held"](rows, never_started=True)
        return scope, rows

    def test_held_readback_refuses_missing_held_and_changed_mailer_policy(self):
        source = (TEMPLATES / "old-held-readback.py").read_text()

        def missing(text):
            scope, rows = self.held_fixture(text)
            del rows[HELD[0]]
            with self.assertRaisesRegex(KeyError, HELD[0]):
                scope["verify_held"](rows)

        self.mutation(
            "held-missing",
            source,
            "        container = rows[name]",
            "        if name not in rows:\n            continue\n        container = rows[name]",
            missing,
        )
        for key, value, guard in (
            ("Name", "always", 'policy["Name"] != "no"'),
            ("MaximumRetryCount", 1, 'policy["MaximumRetryCount"] != 0'),
            ("RestartCount", 1, 'mailer["RestartCount"] != 0'),
        ):
            with self.subTest(field=key):

                def check(text):
                    scope, rows = self.held_fixture(text)
                    mailer = rows["invitation-mailer"]
                    field_owner = (
                        mailer
                        if key == "RestartCount"
                        else mailer["HostConfig"]["RestartPolicy"]
                    )
                    field_owner[key] = value
                    with self.assertRaisesRegex(
                        ValueError, "mailer restart policy changed"
                    ):
                        scope["verify_held"](rows)

                self.mutation("held-mailer-" + key, source, guard, "False", check)

    def test_held_readback_refuses_started_candidate_services(self):
        source = (TEMPLATES / "old-held-readback.py").read_text()
        for field, value, guard in (
            (
                "StartedAt",
                STARTED,
                'not state["StartedAt"].startswith("0001-01-01T00:00:00")',
            ),
            ("Status", "exited", 'state["Status"] != "created"'),
        ):
            with self.subTest(field=field):

                def check(text):
                    scope, rows = self.held_fixture(text)
                    rows[HELD[0]]["State"][field] = value
                    scope["verify_held"](rows)
                    with self.assertRaisesRegex(
                        ValueError, "candidate held service was started"
                    ):
                        scope["verify_held"](rows, never_started=True)

                self.mutation(
                    "held-never-started-" + field, source, guard, "False", check
                )

    def test_guard_refuses_wrong_host_unit_and_rules(self):
        source = (TEMPLATES / "guard-closed.py").read_text()
        rules = {
            "nftables": [{"chain": {"hook": "output"}}, {"chain": {"hook": "forward"}}]
        }
        for name, before, after in (
            ("hostname", 'socket.gethostname() != GUARD["expected_hostname"]', "False"),
            ("inactive", "check=True,", "check=False,"),
            ("digest", 'rule_digest(rules) != GUARD["guard_sha256"]', "False"),
            ("hooks", 'if not {"output", "forward"} <= hooks:', "if False:"),
        ):
            with self.subTest(case=name):

                def check(text):
                    scope = namespace(text)
                    guard = scope["verify_guard"]
                    clean_rules = json.dumps(rules).encode()
                    current = deepcopy(rules)
                    if name == "digest":
                        current["nftables"][0]["chain"]["policy"] = "accept"
                    elif name == "hooks":
                        current["nftables"].pop()
                    scope["GUARD"] = {
                        "expected_hostname": "fixture.example.test",
                        "guard_unit": "fixture.service",
                        "guard_table": "fixture",
                        "guard_sha256": scope["rule_digest"](clean_rules),
                    }
                    if name == "hooks":
                        scope["GUARD"]["guard_sha256"] = hashlib.sha256(
                            json.dumps(
                                current["nftables"],
                                sort_keys=True,
                                separators=(",", ":"),
                            ).encode()
                        ).hexdigest()
                    scope["socket"] = SimpleNamespace(
                        gethostname=lambda: (
                            "other.example.test"
                            if name == "hostname"
                            else "fixture.example.test"
                        )
                    )

                    def unit(argv, *, check, **_):
                        if name == "inactive" and check:
                            raise subprocess.CalledProcessError(3, argv)
                        return subprocess.CompletedProcess(
                            argv, 3 if name == "inactive" else 0
                        )

                    nft = Mock(return_value=json.dumps(current).encode())
                    scope["subprocess"] = SimpleNamespace(
                        run=unit, check_output=nft, DEVNULL=subprocess.DEVNULL
                    )
                    error = (
                        subprocess.CalledProcessError
                        if name == "inactive"
                        else ValueError
                    )
                    with self.assertRaises(error):
                        guard()
                    if name in ("hostname", "inactive"):
                        nft.assert_not_called()

                self.mutation("guard-" + name, source, before, after, check)

    def test_receive_refuses_invalid_mode_before_git(self):
        source = (TEMPLATES / "receive.py").read_text()
        for name, args, uid, before, after in (
            ("unprivileged-sealed", ["--sealed"], 1000, " and os.geteuid() == 0", ""),
            (
                "unexpected-arg",
                ["--invalid"],
                0,
                'sys.argv[1:] == ["--sealed"]',
                "bool(sys.argv[1:])",
            ),
            (
                "extra-arg",
                ["--sealed", "--invalid"],
                0,
                'sys.argv[1:] == ["--sealed"]',
                'sys.argv[1:2] == ["--sealed"]',
            ),
        ):
            with self.subTest(case=name):

                def check(text):
                    with tempfile.TemporaryDirectory() as directory:
                        work = Path(directory).resolve()
                        scope, clone = self.receive_fixture(
                            text, work, args=args, uid=uid
                        )
                        with self.assertRaisesRegex(
                            SystemExit, "invalid guest checkout mode"
                        ):
                            scope["main"]()
                        clone.assert_not_called()

                self.mutation("receive-" + name, source, before, after, check)

    def receive_fixture(self, text, work, *, args=("--sealed",), uid=0):
        (work / "packet.json").write_text(
            json.dumps(
                {
                    "identity": {
                        "guest_user": "fixture",
                        "private_umask": "077",
                        "checkout_umask": "022",
                    },
                    "run": {"tag": "20000101-000000", "commit": COMMIT, "tree": TREE},
                }
            )
        )
        (work / "source.bundle").touch()
        scope = namespace(text, __file__=str(work / "receive.py"))
        scope["os"] = SimpleNamespace(
            geteuid=lambda: uid, umask=Mock(), environ=os.environ
        )
        scope["sys"] = SimpleNamespace(argv=["receive.py", *args])
        clone = Mock()
        scope["subprocess"] = SimpleNamespace(
            run=clone,
            check_output=Mock(side_effect=[f"{COMMIT}\n{TREE}\n", ""]),
            DEVNULL=subprocess.DEVNULL,
        )
        return scope, clone

    def test_receive_refuses_unbound_or_dirty_checkout(self):
        source = (TEMPLATES / "receive.py").read_text()
        for name, actual, dirty, before, after, reason in (
            (
                "commit",
                f"{TREE}\n{TREE}\n",
                "",
                '!= [run["commit"], run["tree"]]',
                "and False",
                "identity mismatch",
            ),
            (
                "tree",
                f"{COMMIT}\n{COMMIT}\n",
                "",
                '!= [run["commit"], run["tree"]]',
                "and False",
                "identity mismatch",
            ),
            (
                "dirty",
                f"{COMMIT}\n{TREE}\n",
                "?? file",
                'if git_output("status", "--porcelain"):',
                "if False:",
                "is dirty",
            ),
        ):
            with self.subTest(case=name):

                def check(text):
                    with tempfile.TemporaryDirectory() as directory:
                        scope, _ = self.receive_fixture(text, Path(directory).resolve())
                        scope["subprocess"].check_output.side_effect = [actual, dirty]
                        with self.assertRaisesRegex(SystemExit, reason):
                            scope["main"]()

                self.mutation("receive-" + name, source, before, after, check)

    def test_receive_refuses_missing_or_linked_bundle_before_checkout(self):
        source = (TEMPLATES / "receive.py").read_text()
        for name, before in (
            (
                "missing",
                "not bundle.is_file() or bundle != bundle.resolve(strict=True)",
            ),
            ("symlink", "bundle != bundle.resolve(strict=True)"),
        ):
            with self.subTest(case=name):

                def check(text):
                    with tempfile.TemporaryDirectory() as directory:
                        work = Path(directory).resolve()
                        scope, clone = self.receive_fixture(text, work)
                        bundle = work / "source.bundle"
                        bundle.unlink()
                        if name == "symlink":
                            target = work / "outside.bundle"
                            target.touch()
                            bundle.symlink_to(target)
                        with self.assertRaisesRegex(
                            SystemExit, "canonical local Git bundle"
                        ):
                            scope["main"]()
                        clone.assert_not_called()

                self.mutation("receive-" + name, source, before, "False", check)

    def runner_fixture(self, script, work, *, uid=0, mode="preserve-existing"):
        identity = {
            "original_env": str(work / "full.env"),
            "private_umask": "077",
            "expected_hostname": "fixture.example.test",
            "review_origin_suffix": ".example.test",
            "project": PROJECT,
            "portal_origin": "https://portal.example.test",
            "identity_origin": "https://identity.example.test",
            "probe_seconds": 60,
        }
        (work / "packet.json").write_text(
            json.dumps(
                {
                    "identity": identity,
                    "run": {
                        "commit": COMMIT,
                        "tree": TREE,
                        "env_sha256": "3" * 64,
                        "env_snapshot": str(work / "snapshot.env"),
                    },
                }
            )
        )
        (work / "private").mkdir()
        (work / "private/preimages.json").write_text("{}")
        (work / "images-manifest.json").write_text(
            json.dumps(
                {
                    "images": {
                        "fixture": {
                            "configDigest": "sha256:" + "4" * 64,
                            "pullReference": "ghcr.io/wasalx/portal@sha256:" + "5" * 64,
                        }
                    },
                }
            )
        )
        names = (
            "keycloak",
            "keycloak-bootstrap",
            "zammad-runtime-bootstrap",
            "control-api",
        )
        rows = {
            name: container(name, str(index) * 64)
            for index, name in enumerate(names, 1)
        }
        rows["keycloak"]["State"].update(Status="running", StartedAt=STARTED)
        rows["keycloak-bootstrap"]["State"].update(Status="exited", StartedAt=STARTED)
        rows["keycloak-bootstrap"]["HostConfig"]["NetworkMode"] = (
            "container:" + rows["keycloak"]["Id"]
        )
        rows["control-api"]["State"].update(Status="running", StartedAt=STARTED)
        drained = deepcopy(rows)
        drained["control-api"]["State"].update(Status="exited", ExitCode=143)
        after = deepcopy(rows)
        events = []
        capture = Mock()
        api_stop = Mock(side_effect=lambda *_: events.append("docker stop"))
        census = Mock(side_effect=[rows, drained, after])
        verify_held = Mock()
        guard = Mock()
        env = {
            "PATH": os.defpath,
            "WASALX_KEYCLOAK_EXPECTED_CONTAINER_ID": rows["keycloak"]["Id"],
        }
        if mode is not None:
            env["WASALX_KEYCLOAK_BOOTSTRAP_MODE"] = mode
        kit = {
            "guard-closed.py": {"verify_guard": guard},
            "old-held-readback.py": {
                "containers": census,
                "verify_held": verify_held,
                "docker": api_stop,
            },
            "probe.py": {"capture": capture, "verify_snapshot": Mock()},
            "image_archive.py": {"verify_image_archive": Mock(return_value={})},
        }
        scope = namespace(script, __file__=str(work / "guest-run.py"))
        scope["os"] = SimpleNamespace(environ=env, geteuid=lambda: uid)
        scope["run_path"] = Mock(side_effect=lambda path: kit[Path(path).name])
        return SimpleNamespace(
            scope=scope,
            rows=rows,
            drained=drained,
            after=after,
            capture=capture,
            api_stop=api_stop,
            events=events,
            census=census,
            guard=guard,
            verify_held=verify_held,
        )

    def test_runner_refuses_unprivileged_and_incorrect_keycloak_mode(self):
        source = (TEMPLATES / "guest-run.py").read_text()
        for name, uid, mode, before in (
            ("uid", 1000, "preserve-existing", "os.geteuid() != 0"),
            (
                "mode-unset",
                0,
                None,
                'os.environ.get(KEYCLOAK_MODE) != "preserve-existing"',
            ),
            (
                "mode-incorrect",
                0,
                "create",
                'os.environ.get(KEYCLOAK_MODE) != "preserve-existing"',
            ),
        ):
            with self.subTest(case=name):

                def check(text):
                    with (
                        tempfile.TemporaryDirectory() as directory,
                        redirect_stdout(io.StringIO()) as out,
                    ):
                        fx = self.runner_fixture(
                            text, Path(directory), uid=uid, mode=mode
                        )
                        with self.assertRaisesRegex(
                            ValueError, "preserve-existing mode and root custody"
                        ):
                            fx.scope["run"](preflight_only=True)
                        fx.scope["run_path"].assert_not_called()
                        fx.api_stop.assert_not_called()
                        self.assertEqual(out.getvalue(), "")

                self.mutation("runner-" + name, source, before, "False", check)

    def test_runner_uses_a_separate_replacement_preimage_budget(self):
        source = (TEMPLATES / "guest-run.py").read_text()
        for preflight_only, expected in (
            (True, [60]),
            (False, [90, 60]),
        ):
            with (
                self.subTest(preflight_only=preflight_only),
                tempfile.TemporaryDirectory() as directory,
                redirect_stdout(io.StringIO()),
            ):
                fx = self.runner_fixture(source, Path(directory))
                fx.scope["run"](preflight_only=preflight_only)
                self.assertEqual(
                    [
                        call.args[3]
                        for call in fx.capture.call_args_list
                        if call.args[1][2] == "preflight"
                    ],
                    expected,
                )

    def test_runner_stops_at_each_failed_stage(self):
        source = (TEMPLATES / "guest-run.py").read_text()
        install_order = [
            "verify-hosted",
            "docker stop",
            "capture-preimage",
            "preload-hosted",
            "admit-hosted",
            "capture-dev-preimages",
            "replace",
            "smoke",
        ]
        for stage in [
            "preflight",
            *(name for name in install_order if name != "docker stop"),
        ]:
            with self.subTest(stage=stage):

                def check(text):
                    with (
                        tempfile.TemporaryDirectory() as directory,
                        redirect_stdout(io.StringIO()) as out,
                    ):
                        fx = self.runner_fixture(text, Path(directory))

                        def capture(_repo, argv, _env, _seconds):
                            action = argv[2]
                            for flag in (
                                "--capture-preimage",
                                "--capture-dev-preimages",
                            ):
                                if flag in argv:
                                    action = flag[2:]
                            fx.events.append(action)
                            if action == stage:
                                raise subprocess.CalledProcessError(75, argv)

                        fx.capture.side_effect = capture
                        with self.assertRaises(subprocess.CalledProcessError):
                            fx.scope["run"](preflight_only=(stage == "preflight"))
                        expected = (
                            install_order[: install_order.index(stage) + 1]
                            if stage != "preflight"
                            else [stage]
                        )
                        self.assertEqual(fx.events, expected)
                        self.assertEqual(out.getvalue(), "")

                call = '        probe["capture"](repo, argv, environment, seconds)'
                swallow = (
                    "        try:\n    " + call + "\n"
                    f"        except subprocess.CalledProcessError:\n"
                    f"            if {stage!r} not in (name, *(flag[2:] for flag in flags if flag.startswith('--'))):\n"
                    "                raise"
                )
                self.mutation("runner-stage-" + stage, source, call, swallow, check)

    def test_runner_refuses_unbound_or_failed_api_drain(self):
        source = (TEMPLATES / "guest-run.py").read_text()
        for phase, field, value, before, after in (
            (
                "before",
                "Status",
                "exited",
                'api["State"]["Status"] != "running"',
                "False",
            ),
            (
                "before",
                "Id",
                "invalid",
                'or not re.fullmatch(\n        "[a-f0-9]{64}", api["Id"]\n    )',
                "or False",
            ),
            ("after", "Status", "running", 'api_state["Status"] != "exited"', "False"),
            ("after", "Pid", 7, 'api_state["Pid"] != 0', "False"),
            (
                "after",
                "ExitCode",
                137,
                'api_state["ExitCode"] not in (0, 143)',
                "False",
            ),
        ):
            with self.subTest(phase=phase, field=field):

                def check(text):
                    with (
                        tempfile.TemporaryDirectory() as directory,
                        redirect_stdout(io.StringIO()) as out,
                    ):
                        fx = self.runner_fixture(text, Path(directory))
                        if field == "Id":
                            fx.rows["control-api"]["Id"] = value
                        else:
                            rows = fx.rows if phase == "before" else fx.drained
                            rows["control-api"]["State"][field] = value
                        with self.assertRaisesRegex(
                            ValueError, "API.*(quiesced|drain failed)"
                        ):
                            fx.scope["run"](preflight_only=False)
                        self.assertEqual(fx.capture.call_count, 1)
                        self.assertEqual(fx.api_stop.call_count, int(phase == "after"))
                        self.assertEqual(out.getvalue(), "")

                self.mutation(
                    "runner-api-" + phase + "-" + field, source, before, after, check
                )

    def test_runner_refuses_changed_preserved_identity_or_bootstrap(self):
        source = (TEMPLATES / "guest-run.py").read_text()
        for name, before, after, reason in (
            (
                "identity",
                "identity_snapshot(rows) != identity_snapshot(after)",
                "False",
                "preserved identity containers changed",
            ),
            (
                "bootstrap",
                "or bootstrap_binding(after, expected=expected) != binding",
                "or False",
                "bootstrap binding is unverified",
            ),
        ):
            with self.subTest(case=name):

                def check(text):
                    with (
                        tempfile.TemporaryDirectory() as directory,
                        redirect_stdout(io.StringIO()) as out,
                    ):
                        fx = self.runner_fixture(text, Path(directory))
                        if name == "identity":
                            fx.after["zammad-runtime-bootstrap"]["State"][
                                "StartedAt"
                            ] = "2000-01-02T00:00:00Z"
                        else:
                            fx.after["keycloak-bootstrap"]["State"]["ExitCode"] = 1
                        with self.assertRaisesRegex(ValueError, reason):
                            fx.scope["run"](preflight_only=False)
                        self.assertEqual(fx.capture.call_args.args[1][2], "smoke")
                        self.assertEqual(out.getvalue(), "")

                self.mutation("runner-changed-" + name, source, before, after, check)

    def test_runner_checks_exact_untagged_image_load_before_preload(self):
        source = (TEMPLATES / "guest-run.py").read_text()
        expected = "Loaded image ID: sha256:" + "4" * 64 + "\n"
        for name, output in (
            ("tagged", "Loaded image: fixture/candidate:new\n"),
            ("missing", ""),
            ("extra", expected + "Loaded image ID: sha256:" + "5" * 64 + "\n"),
        ):
            with self.subTest(case=name):

                def check(text):
                    with (
                        tempfile.TemporaryDirectory() as directory,
                        redirect_stdout(io.StringIO()) as out,
                    ):
                        work = Path(directory)
                        fx = self.runner_fixture(text, work)
                        (work / "images.tar").touch()
                        load = Mock(return_value=SimpleNamespace(stdout=expected))
                        fx.scope["subprocess"] = SimpleNamespace(
                            run=load,
                            PIPE=subprocess.PIPE,
                            DEVNULL=subprocess.DEVNULL,
                        )
                        fx.scope["load_candidate_images"](
                            work / "images.tar", work / "images-manifest.json"
                        )
                        load.return_value.stdout = output
                        with self.assertRaisesRegex(
                            ValueError,
                            "only the verified, untagged candidate image IDs",
                        ):
                            fx.scope["run"](preflight_only=False)
                        self.assertEqual(fx.capture.call_args.args[1][2], "preflight")
                        self.assertIn(
                            "--capture-preimage", fx.capture.call_args.args[1]
                        )
                        self.assertEqual(out.getvalue(), "")

                self.mutation(
                    "runner-load-" + name,
                    source,
                    "if len(lines) != len(set(lines)) or set(lines) not in expected:",
                    "if False:",
                    check,
                )

    def transfer_result(self, text, *, case):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            guest, staging, commands = (
                work / name for name in ("guest", "staging", "bin")
            )
            for path in (guest, staging, commands):
                path.mkdir()
            original = b"signed guest member\n"
            (guest / "packet.json").write_bytes(
                b"tampered\n" if case == "tampered" else original
            )
            (guest / "SHA256SUMS").write_text(
                f"{hashlib.sha256(original).hexdigest()}  packet.json\n", newline="\n"
            )
            fake = """#!/usr/bin/env bash
set -eu
name="${0##*/}"
printf '%s\\n' "$name" >> "$TRACE"
printf '%s %s\\n' "$name" "$*" >> "$COMMANDS"
case "$name:$*" in
tar:*) exec /usr/bin/tar "$@" ;;
ssh:*'mktemp -d '*) printf '%s\\n' "$REMOTE" ;;
ssh:*'receive.py --sealed'*) exit "$REMOTE_EXIT" ;;
esac
"""
            for name in ("tar", "scp", "ssh"):
                path = commands / name
                path.write_text(fake, newline="\n")
                path.chmod(0o700)
            script = staging / "transfer.sh"
            script.write_text(text, newline="\n")
            runner = "/var/lib/wasalx-dev-install/20000101-000000/guest-run.py"
            if case == "support":
                runner = "/var/lib/wasalx-dev-install/invalid/guest-run.py"
            elif case == "runner":
                runner = runner.replace("guest-run.py", "other.py")
            digest = hashlib.sha256((guest / "SHA256SUMS").read_bytes()).hexdigest()
            trace, argv = work / "trace", work / "commands"
            env = os.environ | {
                "PATH": f"{commands}:{os.environ['PATH']}",
                "STAGING": str(staging),
                "GUEST_RUN_SCRIPT": runner,
                "GUEST_PACKET_SHA256": "8" * 64 if case == "hash" else digest,
                "GUEST_ADDRESS": "guest.example.test",
                "GUEST_USER": "fixture",
                "GUEST_PORT": "22",
                "GUEST_KEY": str(work / "key"),
                "GUEST_KNOWN_HOSTS": str(work / "known-hosts"),
                "TRACE": str(trace),
                "COMMANDS": str(argv),
                "REMOTE": "/tmp/fixture"
                if case == "remote"
                else "/tmp/wasalx-dev.abcdefghij",
                "REMOTE_EXIT": "75" if case == "failed-remote" else "0",
            }
            result = subprocess.run(
                ["bash", script, "checkout"],
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            return (
                result,
                trace.read_text().splitlines() if trace.exists() else [],
                argv.read_text() if argv.exists() else "",
            )

    def test_transfer_refuses_bad_packet_or_support_before_transport(self):
        source = (TEMPLATES / "transfer.sh").read_text()
        for case, before, after, calls in (
            (
                "hash",
                "    printf '%s  %s\\n' \"$GUEST_PACKET_SHA256\" SHA256SUMS | sha256sum --check --strict --quiet",
                "    :",
                [],
            ),
            (
                "tampered",
                "    sha256sum --check --strict --quiet SHA256SUMS",
                "    :",
                [],
            ),
            (
                "support",
                '[[ "$support" =~ ^/var/lib/wasalx-dev-install/[0-9]{8}-[0-9]{6}$ ]]',
                ":",
                [],
            ),
            ("runner", 'test "$runner" = "$support/guest-run.py"', ":", []),
            (
                "remote",
                r'[[ "$incoming" =~ ^/tmp/wasalx-dev\.[a-zA-Z0-9]{10}$ ]]',
                ":",
                ["tar", "ssh"],
            ),
        ):
            with self.subTest(case=case):

                def check(text):
                    result, trace, _ = self.transfer_result(text, case=case)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(trace, calls)
                    self.assertNotIn("GUEST_CHECKOUT=PASS", result.stdout)

                self.mutation("transfer-" + case, source, before, after, check)

    def test_transfer_uses_root_owned_extraction_and_reaps_remote_upload(self):
        source = (TEMPLATES / "transfer.sh").read_text()
        for case in ("valid", "failed-remote"):
            with self.subTest(case=case):
                result, trace, commands = self.transfer_result(source, case=case)
                self.assertEqual(trace, ["tar", "ssh", "scp", "ssh", "ssh"])
                self.assertIn(
                    "tar --extract --no-same-owner --file=packet.tar", commands
                )
                self.assertIn("ServerAliveInterval=5", commands)
                self.assertIn("ServerAliveCountMax=3", commands)
                self.assertIn(
                    "rm -f -- /tmp/wasalx-dev.abcdefghij/packet.tar", commands
                )
                if case == "valid":
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("GUEST_CHECKOUT=PASS", result.stdout)
                else:
                    self.assertEqual(result.returncode, 75, result.stderr)
                    self.assertNotIn("GUEST_CHECKOUT=PASS", result.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
