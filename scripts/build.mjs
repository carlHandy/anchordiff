// Bundles the extension twice: dist/ for Chrome ("Load unpacked") and dist-firefox/ for
// Firefox ("Load Temporary Add-on"). The code is the same; only the manifest and the
// esbuild target differ.
import { build, context } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const watch = process.argv.includes("--watch");

/**
 * Oldest Firefox that understands `data_collection_permissions`, which AMO requires: 140 on
 * desktop, 142 on Android. The higher one is used because this minimum covers both.
 */
const FIREFOX_MIN = "142.0";

const browsers = [
  { dir: "dist", target: "chrome116", manifest: (m) => m, plugins: [] },
  { dir: "dist-firefox", target: "firefox142", manifest: firefoxManifest, plugins: [firefoxPlugin()] },
];

/**
 * Keeps the Firefox bundles free of code addons.mozilla.org's validator objects to:
 *  - src/shared/panel.ts (chrome.sidePanel, which Firefox lacks) is replaced by panel.firefox.ts;
 *  - Preact's `dangerouslySetInnerHTML` support, its one innerHTML assignment, is turned off.
 *    Nothing here uses that prop, and the build fails if that changes.
 */
function firefoxPlugin() {
  const INNER_HTML = /\b\w+\.innerHTML=\w+\.__html/g;
  return {
    name: "firefox",
    setup(b) {
      b.onResolve({ filter: /\/shared\/panel$/ }, (args) => ({
        path: path.resolve(args.resolveDir, `${args.path}.firefox.ts`),
      }));
      b.onLoad({ filter: /[\\/]preact[\\/]dist[\\/]preact\.mjs$/ }, async (args) => {
        const source = await readFile(args.path, "utf8");
        if (source.match(INNER_HTML)?.length !== 1) {
          throw new Error("Preact's innerHTML assignment was not found where expected; update firefoxPlugin in scripts/build.mjs");
        }
        return { contents: source.replace(INNER_HTML, "void 0"), loader: "js" };
      });
      b.onLoad({ filter: /[\\/]src[\\/].*\.tsx$/ }, async (args) => {
        const contents = await readFile(args.path, "utf8");
        if (contents.includes("dangerouslySetInnerHTML")) {
          throw new Error(`${args.path}: dangerouslySetInnerHTML does nothing in the Firefox build (see firefoxPlugin)`);
        }
        return { contents, loader: "tsx" };
      });
    },
  };
}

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

function targets({ dir, target, plugins }) {
  const common = { bundle: true, target, plugins, logLevel: "info", sourcemap: watch ? "inline" : false };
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
  for (const file of ["pin.webm", "pin.vtt", "pin-poster.jpg"]) await cp(`src/tutorial/${file}`, `${dir}/tutorial/${file}`);
}

for (const browser of browsers) {
  await copyStatic(browser);
  if (watch) for (const t of targets(browser)) await (await context(t)).watch();
  else await Promise.all(targets(browser).map((t) => build(t)));
}
if (watch) console.log("watching for changes (static files are copied once at start)");
