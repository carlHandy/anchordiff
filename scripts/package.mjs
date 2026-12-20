// Zips the builds for release: dist/ for the Chrome Web Store, dist-firefox/ for
// addons.mozilla.org. Only what the browser needs to run the extension is in those
// folders, so nothing has to be excluded here. AMO also asks for the source of bundled
// code, so the tracked files at HEAD are archived alongside.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";

const { version } = JSON.parse(readFileSync("dist/manifest.json", "utf8"));

function report(out) {
  console.log(`${path.basename(out)}  ${(statSync(out).size / 1024).toFixed(1)} KB`);
}

for (const [dir, suffix] of [["dist", ""], ["dist-firefox", "-firefox"]]) {
  const out = path.resolve(`anchordiff-${version}${suffix}.zip`);
  rmSync(out, { force: true });
  execFileSync("zip", ["-r", "-X", "-q", out, "."], { cwd: dir, stdio: "inherit" });
  report(out);
}

const source = path.resolve(`anchordiff-${version}-source.zip`);
rmSync(source, { force: true });
execFileSync("git", ["archive", "--format=zip", "-o", source, "HEAD"], { stdio: "inherit" });
report(source);
