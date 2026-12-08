import { execFileSync } from "node:child_process";
import type { NextConfig } from "next";

const GIT_TREE = /^[0-9a-f]{40}$/u;

// Identical sources must build identical client bytes (#1429). Without a
// build id vinext mints a random one per build, and its RSC compatibility id
// (baked into an /app first-load chunk) is derived from the build id by
// patches/vinext@1.0.0-beta.5.patch. The source tree changes with every
// source change, so deploy-skew detection still works. Image builds pass the
// tree; checkouts read it from Git. Without either, the ids stay random.
function sourceTree(): string | undefined {
  const candidate = process.env.WASALX_CANDIDATE_TREE;
  if (candidate && GIT_TREE.test(candidate)) return candidate;
  try {
    const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    return GIT_TREE.test(tree) ? tree : undefined;
  } catch {
    return undefined;
  }
}

const tree = sourceTree();

const nextConfig: NextConfig = {
  ...(tree ? { generateBuildId: () => tree } : {}),
  async headers() {
    // Scoped public receipt surface: no third-party scripts, analytics or sends.
    // Next's incumbent inline bootstrap/style remain allowed; this is not a
    // claim of nonce-based XSS protection or a whole-product CSP certificate.
    const values = [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "Cache-Control", value: "no-store, max-age=0" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'" },
    ];
    return [{ source: "/privacy/meta-deletion", headers: values }, { source: "/api/meta-deletion/status", headers: values }];
  },
};

export default nextConfig;
