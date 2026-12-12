// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 WasalX
import { readFileSync, writeFileSync } from "node:fs";
import dockerfile from "@dprint/dockerfile";
import { createContext } from "@dprint/formatter";

const [mode, ...files] = process.argv.slice(2);
if (!["--check", "--write"].includes(mode) || files.length === 0) {
  console.error("Use --check or --write followed by Dockerfile paths.");
  process.exit(2);
}

const formatter = createContext().addPlugin(readFileSync(dockerfile.getPath()));
for (const filePath of files) {
  const source = readFileSync(filePath, "utf8");
  try {
    const formatted = formatter.formatText({ filePath, fileText: source });
    if (source === formatted) continue;
    if (mode === "--write") {
      writeFileSync(filePath, formatted);
    } else {
      console.error(`${filePath}: requires Dockerfile formatting`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`${filePath}: ${error.message}`);
    process.exitCode = 1;
  }
}
