"""One VM-side writer for review-verdict, using the dedicated App signing route."""

import argparse
from contextlib import closing, contextmanager
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from uuid import uuid4


_spec = importlib.util.spec_from_file_location(
    "critical_review", Path(__file__).resolve().with_name("critical-review.py")
)
review = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(review)
BLOCKING = frozenset({"NO_GO", "WITHDRAWN", "INVALID"})
SCHEMA = """
CREATE TABLE IF NOT EXISTS decisions (
    pr INTEGER PRIMARY KEY, generation INTEGER NOT NULL, decision TEXT NOT NULL,
    head TEXT NOT NULL, origin TEXT NOT NULL, fingerprint TEXT, evidence TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS candidates (
    sha TEXT PRIMARY KEY, pr INTEGER NOT NULL, head TEXT NOT NULL,
    scope TEXT NOT NULL, payload TEXT NOT NULL, receipt INTEGER
);
CREATE INDEX IF NOT EXISTS candidate_heads ON candidates(head);
CREATE INDEX IF NOT EXISTS candidate_prs ON candidates(pr);
"""


class Hold(ValueError):
    """The signer cannot safely grant or confirm admission."""


@contextmanager
def journal(database, repository):
    # Both the timer and reviewer commands use the same local journal and lock.
    os.umask(0o077)
    with open(str(database) + ".lock", "a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with closing(sqlite3.connect(database)) as db:
            db.row_factory = sqlite3.Row
            with db:
                db.execute(
                    "CREATE TABLE IF NOT EXISTS repository (name TEXT PRIMARY KEY)"
                )
                db.execute("INSERT OR IGNORE INTO repository VALUES (?)", (repository,))
                if db.execute("SELECT count(*) FROM repository").fetchone()[0] != 1:
                    raise Hold("This publisher journal belongs to another repository")
                db.executescript(SCHEMA)
            yield db


def read_candidate(row):
    return review.AdmissionScope(*json.loads(row["scope"]))


def open_requests(repo, target):
    pages = review.github(
        "--paginate", "--slurp", f"{repo}/pulls?state=open&per_page=100"
    )
    return [row for page in pages for row in page if row["base"]["ref"] == target]


def confirm_current(repo, scope):
    if review.current_scope(repo, scope.number) != scope:
        raise Hold(f"PR #{scope.number} now has a different protected test merge")
    branch = review.github(f"{repo}/branches/{scope.target}")
    if branch.get("protected") is not True or branch["commit"]["sha"] != scope.base:
        raise Hold(
            f"PR #{scope.number} test merge does not use the current protected base"
        )


def critical_fingerprint(repo, scope, paths):
    """Compare modes and object IDs on both sides of the exact protected diff."""
    sides = []
    for sha in (scope.base, scope.candidate):
        tree, _ = review.queue_commit_identity(repo, sha)
        doc = review.github(f"{repo}/git/trees/{tree}?recursive=1")
        if doc["sha"] != tree or doc["truncated"] is not False:
            raise Hold(f"PR #{scope.number} critical scope tree is incomplete")
        entries = {
            row["path"]: (row["mode"], review.commit_sha(row["sha"]))
            for row in doc["tree"]
            if row["type"] != "tree" and row["path"] in paths
        }
        sides.append([entries.get(path) for path in sorted(paths)])
    material = json.dumps([scope.target, sorted(paths), sides], separators=(",", ":"))
    return hashlib.sha256(material.encode()).hexdigest()


def write_receipt(db, repo, account, row):
    """Recover only the exact pending write. Never repeat an uncertain POST."""
    payload = json.loads(row["payload"])
    newest = next(review.reviewer_statuses(repo, row["sha"], account), None)
    if newest is None or any(
        newest.get(key) != value for key, value in payload.items()
    ):
        raise Hold(
            f"PR #{row['pr']} has an unconfirmed reviewer App write at {row['sha']}"
        )
    with db:
        db.execute(
            "UPDATE candidates SET receipt = ? WHERE sha = ?",
            (newest["id"], row["sha"]),
        )
    return newest["id"]


def recover_writes(db, repo, account, number):
    for row in db.execute(
        "SELECT * FROM candidates WHERE pr = ? AND receipt IS NULL", (number,)
    ).fetchall():
        write_receipt(db, repo, account, row)


def candidate_owner(db, scope):
    other = db.execute(
        "SELECT pr FROM candidates WHERE (sha = ? OR head = ?) AND pr != ? LIMIT 1",
        (scope.candidate, scope.head, scope.number),
    ).fetchone()
    if other:
        raise Hold(
            f"PR #{scope.number} shares a revision already reserved to PR #{other['pr']}"
        )
    return db.execute(
        "SELECT * FROM candidates WHERE sha = ?", (scope.candidate,)
    ).fetchone()


def append_status(db, repo, account, scope, decision, evidence, post):
    existing = candidate_owner(db, scope)
    newest = next(review.reviewer_statuses(repo, scope.candidate, account), None)
    if (newest and newest["id"]) != (existing and existing["receipt"]):
        raise Hold(
            f"PR #{scope.number} App status does not match its local publication journal"
        )
    payload = {
        "context": review.VERDICT_CONTEXT,
        "state": review.STATUS_RECORDS[decision][0],
        "description": review.status_description(scope, decision, uuid4().hex[:16]),
        "target_url": evidence,
    }
    if len(payload["description"]) > 140:
        raise Hold(f"PR #{scope.number} status description exceeds GitHub's limit")
    with db:
        db.execute(
            """INSERT INTO candidates VALUES (?, ?, ?, ?, ?, NULL)
               ON CONFLICT(sha) DO UPDATE SET payload = excluded.payload, receipt = NULL""",
            (
                scope.candidate,
                scope.number,
                scope.head,
                json.dumps(scope),
                json.dumps(payload),
            ),
        )
    row = candidate_owner(db, scope)
    try:
        post(
            scope.candidate,
            payload["state"],
            payload["description"],
            payload["target_url"],
        )
    except (OSError, subprocess.SubprocessError):
        # The signing route can lose the response after GitHub commits the write.
        pass
    return write_receipt(db, repo, account, row)


class Publisher:
    def __init__(self, db, repository, server, account, post):
        self.db, self.repository, self.server, self.account, self.post = (
            db,
            repository,
            server,
            account,
            post,
        )
        self.repo = f"repos/{repository}"

    def decision(self, number):
        return self.db.execute(
            "SELECT * FROM decisions WHERE pr = ?", (number,)
        ).fetchone()

    def inspect(self, scope):
        row = self.decision(scope.number)
        return {
            "number": scope.number,
            "head": scope.head,
            "base": scope.base,
            "candidate": scope.candidate,
            "generation": row["generation"] if row else 0,
        }

    def publish(self, scope, decision, evidence):
        receipt = append_status(
            self.db, self.repo, self.account, scope, decision, evidence, self.post
        )
        print(
            f"PR #{scope.number} test merge {scope.candidate}: {decision}, App status {receipt}"
        )
        return receipt

    def block_candidate(self, scope, decision, evidence):
        row = candidate_owner(self.db, scope)
        if row is None or json.loads(row["payload"])["state"] == "success":
            self.publish(scope, decision, evidence)

    def block_previous(self, number, decision, evidence, except_candidate=None):
        rows = self.db.execute(
            "SELECT * FROM candidates WHERE pr = ?", (number,)
        ).fetchall()
        for row in rows:
            if row["sha"] != except_candidate:
                self.block_candidate(read_candidate(row), decision, evidence)

    def unique_open_head(self, scope, requests):
        return [
            row["number"] for row in requests if row["head"]["sha"] == scope.head
        ] == [scope.number]

    def classify(self, scope):
        return review.critical_changes(
            self.repo, scope.number, scope.head, scope.target, scope.base
        )

    def confirmed_go(self, prior):
        row = self.db.execute(
            "SELECT * FROM candidates WHERE sha = ? AND pr = ?",
            (prior["origin"], prior["pr"]),
        ).fetchone()
        if not row or row["receipt"] is None:
            return False
        origin = read_candidate(row)
        status = review.latest_review_status(self.repo, origin, self.account)
        if status["id"] != row["receipt"]:
            raise Hold(f"PR #{origin.number} review origin differs from the journal")
        return (
            review.status_decision(status, origin, self.repository, self.server) == "GO"
        )

    def decide(self, ticket, record):
        number, head = ticket["number"], review.commit_sha(ticket["head"])
        if type(number) is not int or number <= 0:
            raise Hold("Expected a positive PR number in the decision ticket")
        recover_writes(self.db, self.repo, self.account, number)
        url = review.pr_url(self.server, self.repository, number)
        try:
            choice, evidence = review.parse_review_record(record, head, url)
        except ValueError as error:
            print(f"PR #{number} status will block: {error}", file=sys.stderr)
            choice, evidence = "INVALID", url

        try:
            scope = review.current_scope(self.repo, number)
        except ValueError:
            row = self.db.execute(
                "SELECT * FROM candidates WHERE sha = ? AND pr = ?",
                (ticket["candidate"], number),
            ).fetchone()
            if choice not in BLOCKING or row is None:
                raise
            scope = read_candidate(row)
        if ticket != self.inspect(scope):
            raise Hold(f"PR #{number} decision ticket has been superseded")
        candidate_owner(self.db, scope)
        fingerprint = None
        if choice == "GO":
            if not self.unique_open_head(scope, open_requests(self.repo, scope.target)):
                self.block_previous(scope.number, "INVALID", url)
                raise Hold(f"PR #{scope.number} has an ambiguous source head")
            paths = self.classify(scope)
            if not paths:
                raise Hold(
                    f"PR #{scope.number} needs routine admission instead of a review"
                )
            fingerprint = critical_fingerprint(self.repo, scope, paths)
            confirm_current(self.repo, scope)
        with self.db:
            self.db.execute(
                """INSERT INTO decisions VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(pr) DO UPDATE SET
                   generation = excluded.generation, decision = excluded.decision,
                   head = excluded.head, origin = excluded.origin,
                   fingerprint = excluded.fingerprint, evidence = excluded.evidence""",
                (
                    number,
                    ticket["generation"] + 1,
                    choice,
                    head,
                    scope.candidate,
                    fingerprint,
                    evidence,
                ),
            )
        # Current ruleset admission is revoked first. Older recorded candidates
        # also lose their status before a withdrawal can be reported complete.
        receipt = self.publish(scope, choice, evidence)
        if choice in BLOCKING:
            self.block_previous(scope.number, choice, evidence, scope.candidate)
        return receipt

    def reconcile_one(self, scope, requests):
        recover_writes(self.db, self.repo, self.account, scope.number)
        url = review.pr_url(self.server, self.repository, scope.number)
        existing = candidate_owner(self.db, scope)
        prior = self.decision(scope.number)
        if prior and prior["decision"] in BLOCKING:
            self.block_previous(scope.number, prior["decision"], prior["evidence"])
        if not self.unique_open_head(scope, requests):
            self.block_previous(scope.number, "INVALID", url)
            raise Hold(f"PR #{scope.number} has an ambiguous source head")
        if existing:
            return
        if prior and prior["decision"] in BLOCKING and prior["head"] == scope.head:
            self.publish(scope, prior["decision"], prior["evidence"])
            return
        paths = self.classify(scope)
        if paths:
            if not prior or prior["decision"] != "GO":
                return
            if (
                not self.confirmed_go(prior)
                or critical_fingerprint(self.repo, scope, paths) != prior["fingerprint"]
            ):
                return
            decision, evidence = "GO", prior["evidence"]
        else:
            decision, evidence = "NOT_REQUIRED", url
        confirm_current(self.repo, scope)
        self.publish(scope, decision, evidence)

    def reconcile(self):
        target = review.github(self.repo)["default_branch"]
        requests = open_requests(self.repo, target)
        counts = {}
        for row in requests:
            head = row["head"]["sha"]
            counts[head] = counts.get(head, 0) + 1
        unresolved = []
        for row in requests:
            number = row["number"]
            if (row["head"].get("repo") or {}).get("full_name") != self.repository:
                continue
            known = self.db.execute(
                "SELECT receipt FROM candidates WHERE sha = ? AND pr = ? AND head = ?",
                (row.get("merge_commit_sha"), number, row["head"]["sha"]),
            ).fetchone()
            if known and known["receipt"] and counts[row["head"]["sha"]] == 1:
                pending = self.db.execute(
                    "SELECT 1 FROM candidates WHERE pr = ? AND receipt IS NULL",
                    (number,),
                ).fetchone()
                latest = self.decision(number)
                if not pending and not (latest and latest["decision"] in BLOCKING):
                    continue
            try:
                scope = review.current_scope(self.repo, number)
                self.reconcile_one(scope, requests)
            except (Hold, subprocess.SubprocessError) as why:
                unresolved.append(number)
                print(f"PR #{number}: {why}", file=sys.stderr)
            except ValueError as why:
                print(f"PR #{number}: {why}", file=sys.stderr)
        if unresolved:
            raise Hold(
                f"Reconciliation could not confirm PRs {', '.join(map(str, unresolved))}"
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="operation", required=True)
    commands.add_parser("reconcile")
    commands.add_parser("inspect").add_argument("number", type=int)
    decide = commands.add_parser("decide")
    decide.add_argument("ticket", type=Path)
    decide.add_argument("record", type=Path)
    args = parser.parse_args()

    repository = os.environ["GITHUB_REPOSITORY"]
    account = review.app_account_id(os.environ[review.VERDICT_ACCOUNT_VAR])
    signer = os.environ["REVIEW_VERDICT_SIGNER"]
    org, name = repository.split("/")

    def read(*args):
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                signer,
                "--org",
                org,
                "--repo",
                name,
                "gh",
                "api",
                *args,
            ],
            cwd="/tmp",
            stdout=subprocess.PIPE,
            check=True,
            timeout=35,
        )
        return json.loads(result.stdout)

    def post(candidate, state, description, url):
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8") as payload:
            json.dump(
                {
                    "context": review.VERDICT_CONTEXT,
                    "state": state,
                    "description": description,
                    "target_url": url,
                },
                payload,
            )
            payload.flush()
            subprocess.run(
                [
                    sys.executable,
                    "-I",
                    signer,
                    "--review-verdict-status",
                    repository,
                    candidate,
                    payload.name,
                ],
                cwd="/tmp",
                check=True,
                timeout=45,
                stdout=subprocess.DEVNULL,
            )

    review.github = read
    with journal(Path(os.environ["REVIEW_VERDICT_JOURNAL"]), repository) as db:
        publisher = Publisher(
            db, repository, os.environ["GITHUB_SERVER_URL"], account, post
        )
        if args.operation == "reconcile":
            publisher.reconcile()
        elif args.operation == "inspect":
            scope = review.current_scope(publisher.repo, args.number)
            print(json.dumps(publisher.inspect(scope)))
        else:
            ticket = json.loads(args.ticket.read_bytes())
            record = args.record.read_bytes().decode("utf-8", errors="replace")
            publisher.decide(ticket, record)


if __name__ == "__main__":
    try:
        main()
    except (
        KeyError,
        TypeError,
        ValueError,
        OSError,
        sqlite3.Error,
        subprocess.SubprocessError,
    ) as exc:
        sys.exit(f"Reviewer status publication held: {exc}")
