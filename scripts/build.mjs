// Bundles the extension twice: dist/ for Chrome ("Load unpacked") and dist-firefox/ for
// Firefox ("Load Temporary Add-on"). The code is the same; only the manifest and the
// esbuild target differ.
import { build, context } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

const watch = process.argv.includes("--watch");

/** Oldest Firefox that understands `data_collection_permissions`, which AMO requires. */
const FIREFOX_MIN = "140.0";

const browsers = [
  { dir: "dist", target: "chrome116", manifest: (m) => m },
  { dir: "dist-firefox", target: "firefox140", manifest: firefoxManifest },
];

/** manifest.json is written for Chrome; this is the same extension in Firefox's terms. */
function firefoxManifest(chrome) {
  const { minimum_chrome_version, side_panel, background, permissions, ...rest } = chrome;
  return {
    ...rest,
    // Firefox has no sidePanel permission or extension service workers.
    permissions: permissions.filter((p) => p !== "sidePanel"),
    background: { scripts: [background.service_worker], type: background.type },
    sidebar_action: {
      default_panel: side_panel.default_path,
      default_title: chrome.name,
      default_icon: chrome.action.default_icon,
      // Opened from the toolbar icon, like Chrome's side panel, not on install.
      open_at_install: false,
    },
    browser_specific_settings: {
      gecko: {
        id: "anchordiff@carlhandy.github.io",
        strict_min_version: FIREFOX_MIN,
        data_collection_permissions: { required: ["none"] },
      },
    },
  };
}

function targets({ dir, target }) {
  const common = { bundle: true, target, logLevel: "info", sourcemap: watch ? "inline" : false };
  const page = { ...common, format: "esm", jsx: "automatic", jsxImportSource: "preact" };
  return [
    // Content scripts are classic scripts: one self-contained IIFE.
    { ...common, entryPoints: ["src/content/main.ts"], outfile: `${dir}/content.js`, format: "iife" },
    { ...common, entryPoints: ["src/background/service-worker.ts"], outfile: `${dir}/service-worker.js`, format: "esm" },
    { ...page, entryPoints: ["src/sidepanel/main.tsx"], outfile: `${dir}/sidepanel/main.js` },
    { ...page, entryPoints: ["src/tutorial/main.tsx"], outfile: `${dir}/tutorial/main.js` },
  ];
}

async function copyStatic({ dir, manifest }) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(`${dir}/sidepanel`, { recursive: true });
  await mkdir(`${dir}/tutorial`, { recursive: true });
  const source = JSON.parse(await readFile("manifest.json", "utf8"));
  await writeFile(`${dir}/manifest.json`, `${JSON.stringify(manifest(source), null, 2)}\n`);
  await cp("icons", `${dir}/icons`, { recursive: true });
  await cp("src/sidepanel/index.html", `${dir}/sidepanel/index.html`);
  await cp("src/sidepanel/styles.css", `${dir}/sidepanel/styles.css`);
  await cp("src/tutorial/index.html", `${dir}/tutorial/index.html`);
  await cp("src/tutorial/tutorial.css", `${dir}/tutorial/tutorial.css`);
}

for (const browser of browsers) {
  await copyStatic(browser);
  if (watch) for (const t of targets(browser)) await (await context(t)).watch();
  else await Promise.all(targets(browser).map((t) => build(t)));
}
if (watch) console.log("watching for changes (static files are copied once at start)");
