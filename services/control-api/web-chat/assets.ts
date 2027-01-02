import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { Manifest } from "vite";

const types = new Map([
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".woff2", "font/woff2"],
]);

// Pin the complete frame graph at startup. Never resolve a request path on disk
// or serve the website entry, arbitrary build leftovers, maps or the manifest.
export async function loadFrameAssets(directory: string) {
  const manifest: Manifest = JSON.parse(
    await readFile(join(directory, ".vite/manifest.json"), "utf8"),
  );
  const files = new Set<string>();
  function include(key: string) {
    const chunk = manifest[key];
    if (files.has(chunk.file)) return;
    files.add(chunk.file);
    for (const file of [...(chunk.css ?? []), ...(chunk.assets ?? [])])
      files.add(file);
    for (const dependency of chunk.imports ?? []) include(dependency);
  }
  include("app/web-chat/embed/frame.tsx");
  if (!files.has("frame.js") || !files.has("frame.css"))
    throw new Error("Incomplete web chat build");

  const assets = new Map<string, { type: string; body: Buffer }>();
  for (const file of files) {
    const type = types.get(extname(file));
    if (!type || !/^(?:assets\/)?[\w-]+\.[\w]+$/u.test(file))
      throw new Error("Invalid web chat asset");
    const body = await readFile(join(directory, file));
    assets.set("/web-chat/" + file, { type, body });
  }
  return assets;
}
