import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst, type Plugin } from "vite";

type AstNode = {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
};

const runtime = fileURLToPath(
  new URL("./lazy-view-styles.ts", import.meta.url),
);

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as AstNode).type === "string";

function walk(node: unknown, visit: (node: AstNode) => void) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!isNode(node)) return;
  visit(node);
  for (const [key, child] of Object.entries(node)) {
    if (
      key !== "type" &&
      key !== "start" &&
      key !== "end" &&
      typeof child === "object"
    )
      walk(child, visit);
  }
}

// Local names bound to React's `lazy` by `import { lazy as name } from "react"`.
function lazyNames(program: AstNode) {
  const names = new Set<string>();
  for (const statement of program.body as AstNode[]) {
    if (
      statement.type !== "ImportDeclaration" ||
      (statement.source as { value?: unknown }).value !== "react"
    )
      continue;
    for (const specifier of statement.specifiers as AstNode[]) {
      const imported = specifier.imported as
        { name?: string; value?: string } | undefined;
      if (
        specifier.type === "ImportSpecifier" &&
        (imported?.name ?? imported?.value) === "lazy"
      ) {
        names.add((specifier.local as { name: string }).name);
      }
    }
  }
  return names;
}

/**
 * SSR-only build step: wraps every `lazy(() => import("./View"))` in app code so
 * that server rendering links the lazy module's stylesheets (#1464). The client
 * build is untouched; the browser still loads each view's chunk and CSS on demand.
 */
export function lazyViewStyles(): Plugin {
  let root = process.cwd();
  return {
    name: "wasalx:lazy-view-styles",
    apply: "build",
    applyToEnvironment: (environment) => environment.name === "ssr",
    configResolved(config) {
      root = config.root;
    },
    transform: {
      filter: {
        id: { include: /\.[jt]sx?$/u, exclude: /node_modules/u },
        code: "lazy",
      },
      async handler(code, id) {
        const file = id.split("?")[0];
        const local = relative(root, file);
        if (
          id.startsWith("\0") ||
          !local.startsWith(`app${sep}`) ||
          isAbsolute(local)
        )
          return null;
        const program = parseAst(code) as unknown as AstNode;
        const names = lazyNames(program);
        if (names.size === 0) return null;
        const calls: { start: number; end: number; specifiers: string[] }[] =
          [];
        walk(program, (node) => {
          const callee = node.callee as AstNode | undefined;
          if (
            node.type !== "CallExpression" ||
            callee?.type !== "Identifier" ||
            !names.has(callee.name as string)
          )
            return;
          const specifiers: string[] = [];
          walk(node.arguments, (inner) => {
            const source = inner.source as
              { type?: string; value?: unknown } | undefined;
            if (
              inner.type === "ImportExpression" &&
              source?.type === "Literal" &&
              typeof source.value === "string"
            ) {
              specifiers.push(source.value);
            }
          });
          if (specifiers.length)
            calls.push({ start: node.start, end: node.end, specifiers });
        });
        if (calls.length === 0) return null;
        let output = code;
        for (const call of calls.sort(
          (left, right) => right.start - left.start,
        )) {
          const modules: string[] = [];
          for (const specifier of call.specifiers) {
            const resolved = await this.resolve(specifier, file, {
              skipSelf: true,
            });
            const moduleId =
              resolved &&
              relative(root, resolved.id.split("?")[0]).split(sep).join("/");
            if (
              !moduleId ||
              moduleId.startsWith("../") ||
              isAbsolute(moduleId)
            ) {
              return this.error(
                `Cannot resolve lazy import ${JSON.stringify(specifier)} in ${local} inside the project root.`,
              );
            }
            modules.push(moduleId);
          }
          output = `${output.slice(0, call.start)}__withLazyViewStyles(${output.slice(call.start, call.end)}, ${JSON.stringify(modules)})${output.slice(call.end)}`;
        }
        output += `\nimport { withLazyViewStyles as __withLazyViewStyles } from ${JSON.stringify(runtime)};\n`;
        return { code: output, map: null };
      },
    },
  };
}
