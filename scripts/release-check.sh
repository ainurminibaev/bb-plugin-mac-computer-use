#!/usr/bin/env bash
# Local pre-release gate: run before tagging vX.Y.Z. Changes nothing remote.
set -euo pipefail
cd "$(dirname "$0")/.."
v=$(node -p "require('./package.json').version")
grep -q "^## \[$v\]" CHANGELOG.md || { echo "CHANGELOG.md has no section for $v"; exit 1; }
git diff --quiet && git diff --cached --quiet || { echo "Uncommitted changes"; exit 1; }
git rev-parse "v$v" >/dev/null 2>&1 && { echo "Tag v$v already exists"; exit 1; }
npm ci && npm run typecheck && npm test && bb plugin build .
# The pinned Cua Driver (driver.ts) must still match its release; a newer upstream one is a reminder, not a failure.
node --experimental-strip-types -e '
import("./driver.ts").then(async ({ DRIVER, newerUpstream }) => {
  const base = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${DRIVER.version}`;
  const sums = await (await fetch(`${base}/SHA256SUMS`)).text();
  for (const [t, sha] of Object.entries(DRIVER.sha256)) {
    const line = sums.split("\n").find(l => l.trim().endsWith(`cua-driver-rs-${DRIVER.version}-${t}.tar.gz`));
    if (!line || line.split(/\s+/)[0] !== sha) { console.error(`Cua Driver ${DRIVER.version} ${t}: sha256 differs from the release`); process.exit(1); }
  }
  const list = await (await fetch("https://api.github.com/repos/trycua/cua/releases?per_page=100", { headers: { "user-agent": "bb-plugin-mac-computer-use" } })).json();
  const latest = list.map(r => /^cua-driver-rs-v(\d+\.\d+\.\d+)$/.exec(r.tag_name)?.[1]).find(Boolean) ?? null;
  const newer = newerUpstream(latest);
  console.log(`Cua Driver pinned ${DRIVER.version}: sha256 ok` + (newer ? `; upstream has ${newer} — consider checking it and raising driver.ts` : ""));
});'
echo "Ready: git tag -a v$v -m 'Release v$v' && git push origin HEAD v$v"
