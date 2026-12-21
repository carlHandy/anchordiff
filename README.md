# AnchorDiff

A Manifest V3 extension for Chrome and Firefox that remembers where you stopped reading — as a quoted passage, not a pixel offset — on web pages, in-page reader views and PDFs, and reports what changed since you left when it can honestly tell.

[![Watch the 50-second AnchorDiff demo on YouTube](store-assets/video-thumbnail.jpg)](https://www.youtube.com/watch?v=8vHJu6MN-O0)

**[▶ Watch the 50-second demo](https://www.youtube.com/watch?v=8vHJu6MN-O0)**

Local only: no backend, no accounts, no telemetry, no network requests except re-reading a PDF you already have open to fingerprint it.

## Install

### Chrome (116+)

Install it from the [Chrome Web Store](https://chromewebstore.google.com/detail/anchordiff/pbpngfmceiiejkmbkjbiahbmdllfinbf): choose **Add to Chrome**. Updates arrive automatically.

**Manual install from a release zip.** No clone or build needed; useful for trying a version before it reaches the store.

1. Download `anchordiff-<version>.zip` from the [latest release](https://github.com/carlHandy/anchordiff/releases/latest).
2. Unzip it into a folder you will keep; Chrome loads the extension from that folder each time it starts.
3. Open `chrome://extensions` and enable **Developer mode**.
4. Choose **Load unpacked** and select the unzipped folder (the one containing `manifest.json`).

To update, download the newer zip, replace the folder's contents and press the reload button on the AnchorDiff card in `chrome://extensions`.

### Firefox (142+, desktop)

In Firefox the panel is a sidebar, opened the same way as in Chrome: by clicking the toolbar icon.

**Temporary install (any Firefox).** Lasts until Firefox is closed, then has to be loaded again.

1. Download `anchordiff-<version>-firefox.zip` from the [latest release](https://github.com/carlHandy/anchordiff/releases/latest). Do not unzip it.
2. Open `about:debugging#/runtime/this-firefox`.
3. Choose **Load Temporary Add-on…** and select the zip.

The tutorial opens straight away. To keep the icon in view, click the puzzle-piece button in the toolbar, then the gear next to AnchorDiff, and choose **Pin to Toolbar**.

To update, download the newer zip, remove the old entry in `about:debugging` and load the new one.

**Permanent install.** Release and Beta builds of Firefox only keep add-ons signed by Mozilla, and the zip from a release is unsigned. It can be installed permanently in Firefox Developer Edition or Nightly (ESR also works):

1. Open `about:config` and set `xpinstall.signatures.required` to `false`.
2. Open `about:addons`, click the gear and choose **Install Add-on From File…**.
3. Select `anchordiff-<version>-firefox.zip`.

**Private windows.** Firefox keeps extensions out of private windows by default. To use AnchorDiff there, open `about:addons`, choose AnchorDiff, set **Run in Private Windows** to **Allow**, and then turn on **Save positions in private windows** in AnchorDiff's own Settings.

## Build from source

```sh
npm install
npm run build        # bundles into dist/ (Chrome) and dist-firefox/ (Firefox)
```

Then load `dist/` with **Load unpacked** in Chrome, or `dist-firefox/manifest.json` with **Load Temporary Add-on…** in Firefox, as above.

Both builds come from the same source. `manifest.json` is written for Chrome; `scripts/build.mjs` derives the Firefox manifest from it (event page instead of service worker, `sidebar_action` instead of `side_panel`, add-on ID and data-collection declaration), swaps `src/shared/panel.ts` for `panel.firefox.ts`, and drops Preact's unused `innerHTML` path so the bundle passes AMO validation cleanly. `src/shared/browser.ts` picks browser-specific wording at run time.

| Command | What it does |
| :-- | :-- |
| `npm run build` / `npm run watch` | Bundle with esbuild into `dist/` and `dist-firefox/` |
| `npm run lint` | `tsc --noEmit` (strict) |
| `npm test` | Unit tests (vitest) |
| `npm run check` | Lint, test and build |
| `npm run icons` | Regenerate `icons/*.png` |
| `npm run package` | Check, build and zip: `anchordiff-<version>.zip` (Chrome Web Store), `-firefox.zip` (addons.mozilla.org) and `-source.zip` (source for AMO review) |

## Using it

A hands-on tutorial opens after installation and can be reopened from **Tutorial** at the top of the side panel.

Clicking the toolbar icon opens the side panel and activates AnchorDiff on that tab (`activeTab`; nothing else is granted). To have positions saved and restored without clicking, grant site access from the panel, for one site or all sites. Access can be removed again under Settings.

By default the saved position is the text at the top of the window. To choose it yourself, select some text and pick **Save as reading position** from the right-click menu, or **Save selected text as position** in the side panel. The position then stays at that text for the rest of the visit, however far you scroll; **Save position now** goes back to following the page. This works on web pages, reader views and pdf.js viewers, not in Chrome's built-in PDF viewer.

## What each surface supports

| Surface | Capture | Restore | Diff |
| :-- | :-- | :-- | :-- |
| Web page (`html`) | Quote, heading path, ratio | Tiered fallback with a 1.5–3 s grace window | Paragraph / heading / code-block counts |
| In-page reader view (`reader`) | Same, once the container settles | Same; shares its anchor with the page it came from | When a baseline exists |
| pdf.js viewer (`pdf_js`) | Page, text-layer quote, box on page | Page + quote, else box on page | None kept |
| Chrome's built-in PDF viewer (`pdf_native`) | Page number from `#page=N` or typed into the panel | Reload at that page (the viewer only reads `#page=N` on load) | Never: reported as "Diff unavailable (built-in PDF)" |

The side panel always shows which restore tier was used, and marks approximate ones.

## Limits worth knowing

- Chrome's own Reading mode runs in a browser side panel that extensions cannot see. "Reader" here means reader views rendered inside the page's DOM; ones rendered in an iframe or closed shadow root are not detected.
- Chrome's built-in PDF viewer exposes neither text nor scroll position, so the page number is only known if the URL carries it or you enter it.
- Firefox does not let extensions run in its built-in PDF viewer at all, so `pdf_native` is Chrome-only; the panel shows "Not active" on PDFs opened there. PDFs shown by a website's own pdf.js viewer work in both browsers.
- An edited paragraph counts as one added and one removed. Reordering is not counted.
- Feeds and pages that keep rewriting themselves are reported as dynamic instead of being given a change count. A page that only rewrites a line or two (a clock, a live counter) keeps its count, with that text left out.
- A short line that differs on every visit in its numbers only ("3 hours ago", a view count) is counted the first time, and left out from the next visit on if it does so again. A line that changes in words is always counted.
- On pages that load more text as you scroll, only the part loaded on both visits is compared, and restoring scrolls to the end of the page for up to 8 seconds to make it load as far as the saved position. If the page stops loading first, the panel says the position was not reached.
- After a link inside a single-page app, a saved position is not restored once you have started scrolling the new page.

## Where things live

```
src/shared/      types, docKey rules, text normalisation, storage (LRU), settings/denylist, browser differences
src/content/     entry point, HTML/reader capture + restore, diff engine, grace window, scroller
src/pdf/         PDF fingerprint, pdf.js adapter, built-in viewer adapter
src/background/  service worker (event page in Firefox): message routing, content-script registration, prune alarms
src/sidepanel/   Preact UI
src/tutorial/    First-run tutorial; its practice steps run the real capture/restore/diff code
tests/           doc-key, quote-matcher, diff-engine, storage, grace window
```

Anchors are stored in `chrome.storage.local`, block digests in IndexedDB. Defaults: 500 anchors, 25 MB, 180-day expiry, least recently used evicted first (`DEFAULT_LIMITS` in `src/shared/storage.ts`).

## Publishing

`docs/privacy.md` is the privacy policy, published at <https://carlhandy.github.io/anchordiff/privacy/>; `store-assets/` has the icon, screenshots and promo tile.
