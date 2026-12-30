import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, posix } from "node:path";
import ts from "typescript";
import { isSelectionTest, readPrDiff } from "./ci-selection.mjs";

const moduleFile = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const scriptFile = /\.(?:rb|py|sh)$/u;
const declarationFile = /\.d\.[cm]?ts$/u;
const testModule = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const documentation = /^docs\/.*\.md$/u;
const sourcePath = /^(?:app\/|lib\/|(?:packages|services)\/[^/]+\/src\/)/u;
const sharedPath =
  /(?:^|\/)[^/]*(?:config|fixture)[^/]*(?:\/|$)|\.d\.[cm]?ts$/iu;
const builtWorkspace = /^((?:services|packages)\/[^/]+)\/dist(?:\/(.*))?$/u;
const builtins = new Set(builtinModules);
const extensions = [
  ...[".ts", ".tsx", ".mts", ".js", ".mjs", ".jsx"],
  ...["/index.ts", "/index.tsx", "/index.js"],
];

const inventoryFile = "scripts/test-unit.mjs";
const inventoryList = /export const unitFiles = \[[^\]]*\];/u;
const rubyLaunch = /["'\x60]ruby["'\x60]\s*,\s*(?:\[|["'\x60]-)|\bruby\s+-/u;
const addonInput =
  /["'\x60](?:\.\.?\/)*(?:\.zammad-addon|zammad-package|build\/zammad)[/"'\x60]/u;
const rubyScriptInput = /["'\x60][\w./-]+\.rb["'\x60]/u;

export function unitFilesNeedRubyOrAddon(files, cwd = process.cwd()) {
  return files.some((file) => {
    let contents;
    try {
      contents = readFileSync(join(cwd, file), "utf8");
    } catch {
      // A non-checkout caller cannot prove that a selected test is pure Node.
      // Keep the prerequisite fail-closed and let the add-on validator report
      // the actionable missing input.
      return true;
    }
    return (
      rubyLaunch.test(contents) ||
      addonInput.test(contents) ||
      rubyScriptInput.test(contents)
    );
  });
}
// Every unit worker loads this module before its test file.
const preload = "tests/helpers/operator-input-fixtures.mjs";
// These name loaders and folders in patterns, or list files only in a repository
// that the caller passes. Unit tests pass temporary ones. An edit to one of them
// runs everything.
const namesOnly = new Set([
  "scripts/affected-unit-tests.mjs",
  "scripts/check-changed.mjs",
  "scripts/ci-selection.mjs",
  "scripts/fetch-zammad-addon.mjs",
  "scripts/hosted-ci.mjs",
]);

// The graph cannot see what these load.
const indirectLoader =
  /\bnew\s+Function\b|\bFunction\s*\(|(?<![.\w"'\x60-])eval\s*\(|\b(?:globalThis|window)\.eval\b|\(\s*0\s*,\s*eval\s*\)|\b(?:_load|_resolveFilename|dlopen|getBuiltinModule|mainModule|runMain)\b|\b(?:require(?:\.resolve)?|import\.meta\.resolve|ssrLoadModule)\s*\(\s*(?!\)|["'][^"'\n]+["']\s*[,)])/u;
// A plain search rules out most files before the pattern runs.
const loaderNames = [
  ...["Function", "eval", "_load", "_resolveFilename", "dlopen"],
  ...["getBuiltinModule", "mainModule", "runMain", "require", "meta.resolve"],
  "ssrLoadModule",
];
const moduleSpecifier =
  /\b(?:from|import|require(?:\.resolve)?|import\.meta\.resolve)\s*\(?\s*(["'])([^"'\n]+)\1/gu;
const dynamicImport =
  /\bimport\s*\(\s*(?!\)|(["'])[^"'\n]+\1\s*[,)])([^;]{0,200})/gu;
// A cache-busting query or a file URL leaves the module path literal.
const literalModule =
  /^(?:\x60([^\x60$?]+)\?|new URL\(\s*["']([^"'\n]+)["']\s*,\s*import\.meta\.url\s*,?\s*\)(?:\.href)?\s*,?\s*\))/u;

// A directory scan starts from a name that the file or its caller spells out, so
// directory references cover it. A pattern or a tracked file list may not.
const unrootedGlob = /\bglob(?:Sync)?\s*\(\s*\[?\s*["'\x60]([*{][^"'\x60]*)/gu;
const trackedList =
  /["']ls-(?:files|tree)["']([^\]]*)|(?<!\\b)\bgit\s+ls-(?:files|tree)\b([^\n]*)/gu;
// Named paths, and patterns that match no product module or document.
const narrowPath =
  /^(?:\.\.?\/)?\.?\w[\w./-]*$|\*[\w.-]*\.(?!md$|[cm]?[jt]sx?$)\w+$|\*\.(?:test|spec)\.\*$|\/(?:Dockerfile|compose)\*(?:\.yaml)?$/u;
const folderAccess =
  /\b(?:readdir|opendir|glob|cp|ls-files|ls-tree)(?:Sync)?\b|(?<![.\w])(?:join|resolve)\s*\(|\b(?:path|posix)\.(?:join|resolve)\s*\(/u;

// With one of these, a path in a string can be run, not only read as text.
const childProcess =
  /\b(?:from|import|require)\s*\(?\s*["'](?:node:)?child_process["']/u;
const childProcessImport =
  /\bimport\s*\{([^}]*)\}\s*from\s*["'](?:node:)?child_process["']/gu;
// Any use other than a direct git command, including a callback.
const programCall =
  /(?<![.\w])(?:exec|execFile|fork|spawn)(?:Sync)?\s*(?:\((?!\s*["']git["'])|[),;:}\]])/u;
// A helper can create the server that a test loads modules with.
const execution =
  /\b(?:from|import|require)\s*\(?\s*["'](?:(?:node:)?(?:cluster|module|vm|worker_threads)|@vitejs\/[^"']*|esbuild|rolldown|vinext|vite)["']|\bssrLoadModule\s*\(/u;
// A file that parses imports can follow them from each path that it names.
const importCrawl =
  /\b(?:moduleSpecifier|preProcessFile|importedFiles)\b|(?:\b|\\b)(?:from|import)\\[sb(]/u;
const fileAccess =
  /\b(?:from|import|require)\s*\(?\s*["'](?:node:)?fs(?:\/promises)?["']/u;
const programFolder =
  /^[./]*(?:app|lib|scripts|services|packages|tools|infra)\/(?!.*\bmigrations\/$)/u;
// A compared name or a data key is not a path.
const bareName =
  /(?<!(?:[=!]=|\.(?:fetch|get|has)\()\s*)(["'\x60])([\w.-]+)\1/gu;
const joinedNames = /(?:(["'])[\w.@-]+\1\s*,\s*)+(["'])[\w./@-]+\2/gu;

const isPathCharacter = new Uint8Array(128);
for (const character of "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_@./-[]")
  isPathCharacter[character.charCodeAt(0)] = 1;

function* pathTokens(contents) {
  for (
    let end = 0, slash = contents.indexOf("/");
    slash !== -1;
    slash = contents.indexOf("/", end)
  ) {
    let start = slash;
    while (start > end && isPathCharacter[contents.charCodeAt(start - 1)])
      start -= 1;
    end = slash + 1;
    while (isPathCharacter[contents.charCodeAt(end)]) end += 1;
    yield { token: contents.slice(start, end), start, end };
  }
}

// Git reads the repository and runs none of it.
function runsPrograms(contents) {
  if (execution.test(contents)) return true;
  if (!childProcess.test(contents)) return false;
  const rest = contents.replace(childProcessImport, (statement, names) =>
    /\sas\s/u.test(names) ? statement : "",
  );
  return childProcess.test(rest) || programCall.test(rest);
}

function scansRepository(contents) {
  for (const [, pattern] of contents.matchAll(unrootedGlob))
    if (!narrowPath.test(pattern)) return true;
  for (const [, list, command] of contents.matchAll(trackedList)) {
    const paths = list
      ? [...list.matchAll(/(["'])([^"'\n]+)\1/gu)].map((match) => match[2])
      : (command ?? "").split(/["'\s)]+/u);
    const named = paths.filter((path) => path && !path.startsWith("-"));
    if (!named.length || !named.every((path) => narrowPath.test(path)))
      return true;
  }
  return false;
}

function parses(file, contents) {
  return !ts.createSourceFile(file, contents, ts.ScriptTarget.Latest)
    .parseDiagnostics.length;
}

function parsedImports(contents) {
  return ts
    .preProcessFile(contents, true, true)
    .importedFiles.map(({ fileName }) => fileName);
}

function createResolver(paths, read) {
  const directories = new Set();
  const workspaces = new Map();
  for (const file of paths) {
    for (
      let directory = posix.dirname(file);
      directory !== "." && !directories.has(directory);
      directory = posix.dirname(directory)
    )
      directories.add(directory);
    if (/^(?:packages|services)\/[^/]+\/package\.json$/u.test(file)) {
      const { name, exports = {} } = JSON.parse(read(file));
      workspaces.set(name, { directory: posix.dirname(file), exports });
    }
  }
  // Compiled output maps to the source that produced it.
  const variants = (path) => {
    const built = path.includes("/dist") && builtWorkspace.exec(path);
    if (!built) return [path];
    const [, workspace, output = ""] = built;
    return /^(?:(?:services|packages)\/[^/]+\/src(?:\/|$)|lib\/)/u.test(output)
      ? [output]
      : [posix.join(workspace, "src", output), posix.join("lib", output)];
  };
  const locate = (path, imported) => {
    if (paths.has(path)) return path;
    // Most text that looks like a path names no tracked folder.
    const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (folder && !directories.has(folder) && !path.includes("/dist"))
      return null;
    for (const variant of variants(path)) {
      if (paths.has(variant)) return variant;
      const compiled = /^(.*)\.([cm]?)js(x?)$/u.exec(variant);
      const candidates = compiled
        ? [
            `${compiled[1]}.${compiled[2]}ts${compiled[3]}`,
            `${compiled[1]}.tsx`,
          ]
        : imported
          ? extensions.map((extension) => variant + extension)
          : [];
      const found = candidates.find((candidate) => paths.has(candidate));
      if (found) return found;
    }
    return null;
  };
  // Returns a tracked path, true for an external module, or null when unknown.
  const resolveImport = (file, specifier) => {
    // Only a manifest or lockfile change, which runs everything, changes these.
    if (specifier.includes("/node_modules/")) return true;
    if (/^\.\.?(?:\/|$)/u.test(specifier))
      return locate(posix.join(posix.dirname(file), specifier), true);
    if (specifier.startsWith("@/")) return locate(specifier.slice(2), true);
    if (specifier.startsWith("node:") || builtins.has(specifier)) return true;
    if (specifier.startsWith("#")) return null;
    if (!specifier.startsWith("@wasalx/")) return true;
    const name = specifier.split("/").slice(0, 2).join("/");
    const workspace = workspaces.get(name);
    const target = workspace?.exports[`.${specifier.slice(name.length)}`];
    const output = typeof target === "string" ? target : target?.default;
    return typeof output === "string"
      ? locate(posix.join(workspace.directory, output), true)
      : null;
  };
  // Resolves a path in text to a tracked file, or to a tracked directory with a
  // trailing slash. An open path continues with a value, so its folder counts.
  const resolveText = (file, token, open) => {
    const path = open ? token.slice(0, token.lastIndexOf("/") + 1) : token;
    const targets = new Set();
    if (!/\w|^\.\//u.test(path)) return targets;
    for (const candidate of [
      posix.join(posix.dirname(file), path),
      posix.normalize(path.replace(/^@?\/+/u, "")),
    ]) {
      const clean = candidate.replace(/\/$/u, "");
      if (!clean || clean === "." || clean.startsWith("..")) continue;
      const target = locate(clean, false);
      if (target) targets.add(target);
      else
        for (const directory of variants(clean))
          if (directories.has(directory)) targets.add(directory + "/");
    }
    return targets;
  };
  return { resolveImport, resolveText };
}

function addEdge(edges, target, importer) {
  if (!edges.has(target)) edges.set(target, new Set());
  edges.get(target).add(importer);
}

// Maps each unit test to the modules that it runs and the files that it reads.
// One lexical pass covers unchanged files and can only over-report. The parser
// checks changed files, and settles import text that may be inside a string.
export function buildUnitGraph(unitFiles, paths, read, changed = new Set()) {
  const { resolveImport, resolveText } = createResolver(paths, read);
  const sources = new Set(unitFiles);
  if (paths.has(preload)) sources.add(preload);
  const dependents = new Map();
  const readers = new Map();
  const opaque = new Map();
  const run = (file, target) => {
    addEdge(dependents, target, file);
    if (
      scriptFile.test(target) ||
      (moduleFile.test(target) && !declarationFile.test(target))
    )
      sources.add(target);
  };
  const refer = (file, contents) => {
    const programs = scriptFile.test(file) || runsPrograms(contents);
    const follows = programs || importCrawl.test(contents);
    const folders = folderAccess.test(contents);
    const complete = new Set();
    const open = new Set();
    for (const { token, start, end } of pathTokens(contents)) {
      const rest = contents.slice(end, end + 80);
      if (!/^(?:\$\{|["']\s*\+)/u.test(rest)) {
        // A route such as "/app" is not a folder unless a value comes before it.
        const before = contents.slice(Math.max(0, start - 14), start);
        if (/\.(?:startsWith|endsWith|includes)\(\s*["']$/u.test(before))
          continue;
        if (
          !/^\/\w[^/]*\/?$/u.test(token) ||
          before.endsWith("}") ||
          (token.endsWith("/") && /\+\s*["']$/u.test(before))
        )
          complete.add(token);
        continue;
      }
      open.add(token);
      // The value can name a program that nothing else names.
      const extension = /^\$\{[^}]*\}(\.\w+)/u.exec(rest)?.[1];
      if (
        programs &&
        programFolder.test(token) &&
        (!extension || moduleFile.test(extension) || scriptFile.test(extension))
      )
        opaque.set(file, `composed program path (${token})`);
    }
    for (const [, , name] of contents.matchAll(bareName)) complete.add(name);
    for (const [names] of contents.matchAll(joinedNames))
      complete.add(names.replace(/["'\s]/gu, "").replaceAll(",", "/"));
    for (const [tokens, isOpen] of [
      [complete, false],
      [open, true],
    ])
      for (const token of tokens)
        for (const target of resolveText(file, token, isOpen)) {
          const folder = target.endsWith("/");
          if (folder && !folders && !token.includes("/", 1)) continue;
          addEdge(readers, target, file);
          // Only a test runner runs a test file. Other files read it as text.
          if (follows && !folder && !testModule.test(target)) run(file, target);
        }
  };

  for (const file of sources) {
    // Importing the unit runner reads its test list and does not run it.
    const contents =
      file === inventoryFile
        ? read(file).replace(inventoryList, "")
        : read(file);
    if (scriptFile.test(file)) {
      if (scansRepository(contents)) opaque.set(file, "repository scan");
      refer(file, contents);
      continue;
    }
    const specifiers = new Set();
    // The parser does not report these imports.
    const literals = new Set();
    for (const [, , specifier] of contents.matchAll(moduleSpecifier))
      specifiers.add(specifier);
    if (!namesOnly.has(file)) {
      if (
        loaderNames.some((name) => contents.includes(name)) &&
        indirectLoader.test(contents)
      )
        opaque.set(file, "indirect loader");
      for (const [, , argument] of contents.matchAll(dynamicImport)) {
        const literal = literalModule.exec(argument);
        // A URL without a leading dot is still relative to the file.
        if (literal) literals.add(literal[1] ?? `./${literal[2]}`);
        else opaque.set(file, "dynamic import");
      }
      if (scansRepository(contents)) opaque.set(file, "repository scan");
    }
    let parsed;
    if (changed.has(file)) {
      if (!parses(file, contents)) opaque.set(file, "parse diagnostics");
      parsed = parsedImports(contents);
      for (const specifier of parsed) specifiers.add(specifier);
    }
    for (const specifier of new Set([...specifiers, ...literals])) {
      const target = resolveImport(file, specifier.split("?")[0]);
      if (target === true) continue;
      if (target) {
        run(file, target);
        continue;
      }
      if (
        literals.has(specifier) ||
        (parsed ??= parsedImports(contents)).includes(specifier)
      )
        opaque.set(file, `unresolved import (${specifier})`);
    }
    if (
      !namesOnly.has(file) &&
      (!sourcePath.test(file) ||
        fileAccess.test(contents) ||
        runsPrograms(contents))
    )
      refer(file, contents);
  }
  return { sources, dependents, readers, opaque };
}

function reachable(seeds, dependents) {
  const reached = new Set(seeds);
  for (const file of reached)
    for (const importer of dependents.get(file) ?? []) reached.add(importer);
  return reached;
}

// Files that name a file, or a directory above it, in text.
function readersOf(file, readers) {
  const found = [...(readers.get(file) ?? [])];
  for (
    let end = file.lastIndexOf("/");
    end > 0;
    end = file.lastIndexOf("/", end - 1)
  )
    found.push(...(readers.get(file.slice(0, end + 1)) ?? []));
  return found;
}

export function affectedUnitFiles(
  unitFiles,
  changed,
  { dependents, readers, opaque },
) {
  const affected = reachable(
    [...changed].flatMap((file) => [file, ...readersOf(file, readers)]),
    dependents,
  );
  if (affected.has(preload)) return unitFiles;
  const uncertain = reachable(opaque.keys(), dependents);
  return unitFiles.filter((file) => affected.has(file) || uncertain.has(file));
}

export function selectUnitFiles(
  unitFiles,
  { event = process.env.GITHUB_EVENT_NAME, cwd = process.cwd() } = {},
) {
  const full = (reason) => ({ files: unitFiles, reason });
  if (event !== "pull_request") return full("full suite for this event");
  try {
    const { changes, tracked } = readPrDiff(cwd, "HEAD^1");
    const tests = new Set(unitFiles);
    const deleted = new Set();
    const changed = new Set();
    const unproven = [];
    const read = (file) => {
      if (deleted.has(file)) return "";
      if (!tracked.has(file) || !lstatSync(join(cwd, file)).isFile())
        throw new Error("tracked module unavailable");
      return readFileSync(join(cwd, file), "utf8");
    };
    for (const { status, file } of changes) {
      changed.add(file);
      if (file === inventoryFile && status === "M") {
        // A test list edit runs the added tests. Other runner edits run everything.
        const base = execFileSync("git", ["show", `HEAD^1:${file}`], {
          cwd,
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const listed = inventoryList.exec(base)?.[0];
        if (
          !listed ||
          base.replace(inventoryList, "") !==
            read(file).replace(inventoryList, "")
        )
          return full("the unit runner changed");
        for (const test of unitFiles)
          if (!listed.includes(JSON.stringify(test))) changed.add(test);
        continue;
      }
      const test = tests.has(file) || isSelectionTest(file);
      const source =
        sourcePath.test(file) &&
        (moduleFile.test(file) || file.endsWith(".css"));
      const support = file.startsWith("tests/") && moduleFile.test(file);
      if (
        !/^[AMD]$/u.test(status) ||
        (!documentation.test(file) &&
          (sharedPath.test(file) || !(source || support)))
      )
        return full(
          "PR diff includes shared, non-source or structural changes",
        );
      // Importers of a deleted file changed too, or still name it.
      if (status === "D") deleted.add(file);
      else if (!test && !documentation.test(file)) unproven.push(file);
    }

    const graph = buildUnitGraph(
      unitFiles,
      new Set([...tracked, ...deleted]),
      read,
      changed,
    );
    const missing = unproven.find(
      (file) =>
        !graph.dependents.has(file) && !readersOf(file, graph.readers).length,
    );
    if (missing)
      return full(
        `source or structural changes without proven test reachability (${missing})`,
      );
    const files = affectedUnitFiles(unitFiles, changed, graph);
    if (!files.length) return full("no unit test covers this change");
    return { files, reason: "affected graph and uncertain importers" };
  } catch (error) {
    return full(
      `could not construct import graph (${error.code ?? error.message})`,
    );
  }
}
