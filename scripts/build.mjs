// Bundles the extension into dist/, which is the folder to "Load unpacked".
import { build, context } from "esbuild";
import { cp, mkdir, rm } from "node:fs/promises";

const watch = process.argv.includes("--watch");
const common = { bundle: true, target: "chrome116", logLevel: "info", sourcemap: watch ? "inline" : false };

const targets = [
  // Content scripts are classic scripts: one self-contained IIFE.
  { ...common, entryPoints: ["src/content/main.ts"], outfile: "dist/content.js", format: "iife" },
  { ...common, entryPoints: ["src/background/service-worker.ts"], outfile: "dist/service-worker.js", format: "esm" },
  {
    ...common,
    entryPoints: ["src/sidepanel/main.tsx"],
    outfile: "dist/sidepanel/main.js",
    format: "esm",
    jsx: "automatic",
    jsxImportSource: "preact",
  },
  {
    ...common,
    entryPoints: ["src/tutorial/main.tsx"],
    outfile: "dist/tutorial/main.js",
    format: "esm",
    jsx: "automatic",
    jsxImportSource: "preact",
  },
];

async function copyStatic() {
  await mkdir("dist/sidepanel", { recursive: true });
  await cp("manifest.json", "dist/manifest.json");
  await cp("icons", "dist/icons", { recursive: true });
  await cp("src/sidepanel/index.html", "dist/sidepanel/index.html");
  await cp("src/sidepanel/styles.css", "dist/sidepanel/styles.css");
  await mkdir("dist/tutorial", { recursive: true });
  await cp("src/tutorial/index.html", "dist/tutorial/index.html");
  await cp("src/tutorial/tutorial.css", "dist/tutorial/tutorial.css");
}

await rm("dist", { recursive: true, force: true });
await copyStatic();

if (watch) {
  for (const t of targets) await (await context(t)).watch();
  console.log("watching for changes (static files are copied once at start)");
} else {
  await Promise.all(targets.map((t) => build(t)));
}
