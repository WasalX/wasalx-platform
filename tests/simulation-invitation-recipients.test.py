import ast
import io
import json
import pathlib
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

source = (
    pathlib.Path(__file__).resolve().parents[1]
    / "scripts/release/simulation-invitation-mail/prepare-invitation-smtps.py"
).read_text()
nodes = [
    n
    for n in ast.parse(source).body
    if isinstance(n, ast.FunctionDef)
    and n.name
    in [
        "controlled_recipients",
        "validate_checkout_boundary",
        "bind_smtp_parent",
        "require_internal_smtp_networks",
    ]
]
ns = {"pathlib": pathlib}
exec(compile(ast.Module(body=nodes, type_ignores=[]), "guard", "exec"), ns)


class Tests(unittest.TestCase):
    def test_preparation_stdout_is_status_only(self):
        stdout = io.StringIO()
        statement = ast.parse(source).body[-1]
        receipt = {
            "prepared": True,
            "credentialSource": "secret://synthetic/invitation-provider",
            "password": "synthetic-fixture-value",
        }
        with redirect_stdout(stdout):
            exec(
                compile(
                    ast.Module(body=[statement], type_ignores=[]), "status", "exec"
                ),
                {"json": json, "receipt": receipt},
            )
        self.assertEqual(json.loads(stdout.getvalue()), {"prepared": True})

    def test_single(self):
        self.assertEqual(
            ns["controlled_recipients"]({"recipient": "synthetic@example.test"}),
            ["synthetic@example.test"],
        )

    def test_pair(self):
        self.assertEqual(
            len(
                ns["controlled_recipients"](
                    {
                        "recipient": "synthetic@example.test",
                        "recipients": [
                            "synthetic@example.test",
                            "synthetic-isolation@example.test",
                        ],
                    }
                )
            ),
            2,
        )

    def test_other(self):
        with self.assertRaises(AssertionError):
            ns["controlled_recipients"](
                {
                    "recipient": "synthetic@example.test",
                    "recipients": ["synthetic@example.test", "other@example.test"],
                }
            )

    def test_injection(self):
        with self.assertRaises(AssertionError):
            ns["controlled_recipients"]({"recipient": "synthetic\n@example.test"})

    def test_checkout_roots(self):
        private = pathlib.PurePosixPath("/srv/wasalx-fast/wasalx-simulation-test")
        # These are lexical boundaries; filesystem canonicality is handled by the caller.
        with patch_path():
            for path in [
                "/srv/wasalx-fast/candidates/source",
                "/srv/wasalx-fast/qualification/run/source",
            ]:
                ns["validate_checkout_boundary"](pathlib.PurePosixPath(path), private)
            for path in [
                "/tmp/source",
                "/srv/wasalx-fast/qualification-other/source",
                "/srv/wasalx-fast/qualification",
            ]:
                with self.assertRaises(AssertionError):
                    ns["validate_checkout_boundary"](
                        pathlib.PurePosixPath(path), private
                    )

    def test_smtp_networks_require_boolean_true(self):
        rendered = {
            "services": {
                "alpha-smtps": {"networks": ["sink"]},
                "invitation-mailer": {"networks": ["mailer"]},
            },
            "networks": {"sink": {"internal": True}, "mailer": {"internal": True}},
        }
        check = ns["require_internal_smtp_networks"]
        check(rendered)

        for name, network in rendered["networks"].items():
            for value in (False, 1, "true", None):
                with self.subTest(network=name, internal=value):
                    network["internal"] = value
                    with self.assertRaisesRegex(
                        AssertionError, "Noninternal network refused"
                    ):
                        check(rendered)
            network["internal"] = True

    def test_parent_inheritance(self):
        sink = {
            "services": {
                "alpha-smtps": {"image": "unchanged", "environment": {"PORT": "465"}}
            }
        }
        ns["bind_smtp_parent"](sink, {"cgroup_parent": "owned.slice"})
        self.assertEqual(
            sink["services"]["alpha-smtps"],
            {
                "image": "unchanged",
                "environment": {"PORT": "465"},
                "cgroup_parent": "owned.slice",
            },
        )
        with self.assertRaises(AssertionError):
            ns["bind_smtp_parent"](sink, {"cgroup_parent": "foreign.slice"})

    def test_unscoped_parent_unchanged(self):
        sink = {"services": {"alpha-smtps": {"image": "unchanged"}}}
        ns["bind_smtp_parent"](sink, {})
        self.assertEqual(sink, {"services": {"alpha-smtps": {"image": "unchanged"}}})


def patch_path():
    return patch.dict(
        ns, {"pathlib": type("Paths", (), {"Path": pathlib.PurePosixPath})}
    )


unittest.main()
