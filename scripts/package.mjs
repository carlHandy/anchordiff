// Zips dist/ for upload to the Chrome Web Store. Only what Chrome needs to run the
// extension is in dist/, so nothing has to be excluded here.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";

const { version } = JSON.parse(readFileSync("dist/manifest.json", "utf8"));
const out = path.resolve(`anchordiff-${version}.zip`);
rmSync(out, { force: true });
execFileSync("zip", ["-r", "-X", "-q", out, "."], { cwd: "dist", stdio: "inherit" });
console.log(`${path.basename(out)}  ${(statSync(out).size / 1024).toFixed(1)} KB`);
