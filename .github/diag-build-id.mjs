// Temporary #1459 diagnostic: which dist strings change with the build id alone.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const [a, b] = process.argv.slice(2);
const trees = { a: "a".repeat(40), b: "b".repeat(40) };
const compat = Object.fromEntries(Object.entries(trees).map(([k, t]) =>
  [k, createHash("sha256").update(`vinext-rsc-compatibility:${t}`).digest("hex").slice(0, 32)]));
const walk = (dir) => readdirSync(dir).flatMap((n) => statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]);
const files = (root) => walk(root).map((f) => relative(root, f));
const key = (f) => f.replace(/-[A-Za-z0-9_-]{8}(\.[a-z]+)$/u, "-#$1");

for (const [k, root] of [["a", a], ["b", b]]) {
  console.log(`== dist ${k}: tree ${trees[k]} compat ${compat[k]}`);
  for (const f of files(root)) {
    const s = readFileSync(join(root, f), "latin1");
    const hits = [trees[k], compat[k]].map((id) => s.split(id).length - 1);
    if (hits[0] || hits[1] || /BUILD_ID/u.test(f)) console.log(`  ${f}: tree x${hits[0]}, compat x${hits[1]}${/BUILD_ID/u.test(f) ? ` content=${s.trim().slice(0, 80)}` : ""}`);
  }
}
for (const sub of ["client"]) {
  const fa = files(join(a, sub)), fb = files(join(b, sub));
  const ma = new Map(fa.map((f) => [key(f), f])), mb = new Map(fb.map((f) => [key(f), f]));
  console.log(`== ${sub}: ${fa.length} vs ${fb.length} files`);
  for (const [k2, f] of ma) {
    const g = mb.get(k2);
    if (!g) { console.log(`  only a: ${f}`); continue; }
    const sa = readFileSync(join(a, sub, f), "latin1"), sb = readFileSync(join(b, sub, g), "latin1");
    if (f !== g || sa !== sb) {
      const ta = new Set(sa.match(/[A-Za-z0-9_$-]{6,}/gu) ?? []), tb = new Set(sb.match(/[A-Za-z0-9_$-]{6,}/gu) ?? []);
      const onlyA = [...ta].filter((t) => !tb.has(t)), onlyB = [...tb].filter((t) => !ta.has(t));
      console.log(`  ${f} -> ${g}: name ${f === g ? "same" : "differs"}, bytes ${sa.length}/${sb.length}, content ${sa === sb ? "same" : "differs"}`);
      if (sa !== sb) console.log(`    only a: ${onlyA.slice(0, 30).join(" ")}\n    only b: ${onlyB.slice(0, 30).join(" ")}`);
    }
  }
  for (const [k2, g] of mb) if (!ma.has(k2)) console.log(`  only b: ${g}`);
}
