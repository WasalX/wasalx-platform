"""Keep only Playwright action metadata in a public browser trace."""

import json
import re
import sys
from pathlib import PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile


def public_events(data):
    fields = {
        "context-options": (
            "version",
            "origin",
            "browserName",
            "playwrightVersion",
            "platform",
            "wallTime",
            "monotonicTime",
            "sdkLanguage",
            "contextId",
        ),
        "before": (
            "callId",
            "startTime",
            "class",
            "method",
            "pageId",
            "stepId",
            "parentId",
        ),
        "after": ("callId", "endTime"),
    }
    events = []
    for line in data.splitlines():
        event = json.loads(line)
        kind = event["type"]
        if kind not in fields:
            continue
        public = {
            "type": kind,
            **{key: event[key] for key in fields[kind] if key in event},
        }
        if kind == "context-options":
            public["options"] = {}
        if kind == "before":
            public["params"] = {}
        if kind == "after" and event.get("error"):
            public["error"] = {
                "name": "Error",
                "message": "Action failed. See the CI job log.",
            }
        events.append(public)
    return "".join(json.dumps(event) + "\n" for event in events)


def public_stacks(data):
    original = json.loads(data)
    stacks = {"files": [], "stacks": []}
    for file in original["files"]:
        path = PurePosixPath(file)
        stacks["files"].append(
            f"tests/{path.name}"
            if path.parent.name == "tests" and path.name.endswith("-browser.mjs")
            else ""
        )
    for call, frames in original["stacks"]:
        safe_frames = [
            [index, line, column, ""]
            for index, line, column, _ in frames
            if stacks["files"][index]
        ]
        if safe_frames:
            stacks["stacks"].append([call, safe_frames])
    return json.dumps(stacks)


def public_trace(raw, output):
    # Playwright Test merges the test runner and numbered browser traces in one ZIP.
    with ZipFile(raw) as archive:
        events = {
            name: public_events(archive.read(name))
            for name in archive.namelist()
            if re.fullmatch(r"test\.trace|(?:[0-9]+-)?trace\.trace", name)
        }
        if not events:
            raise ValueError("No Playwright action trace found")
        stacks = {
            name: public_stacks(archive.read(name))
            for name in archive.namelist()
            if re.fullmatch(r"(?:[0-9]+-)?trace\.stacks", name)
        }

    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        for name, data in (events | stacks).items():
            archive.writestr(name, data)


if __name__ == "__main__":
    public_trace(*sys.argv[1:])
