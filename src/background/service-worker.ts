import { openPanel } from "../shared/browser";
import type { CheckResponse, ContentRequest, LoadResponse } from "../shared/messages";
import { isDenied, loadSettings } from "../shared/settings";
import { createAnchorStore } from "../shared/storage";

/**
 * MV3 background: a service worker in Chrome, an event page in Firefox. Either
 * is started and killed at will, so nothing here lives in memory: every handler reads what it needs from chrome.storage / IndexedDB
 * and scheduling is done with chrome.alarms.
 */

const CONTENT_SCRIPT_ID = "anchordiff-content";
const CONTENT_SCRIPT_FILE = "content.js";
const TUTORIAL_PAGE = "tutorial/index.html";
const ALARM_DAILY = "prune-daily";
const ALARM_SOON = "prune-soon";
/** Digests above this are refused rather than stored (the extraction cap keeps real ones far below). */
const MAX_DIGEST_BYTES = 2 * 1024 * 1024;

const store = createAnchorStore(); // stateless handle over persistent storage

/* --------------------------- pruning schedule --------------------------- */

async function ensureDailyAlarm(): Promise<void> {
  if (!(await chrome.alarms.get(ALARM_DAILY))) {
    await chrome.alarms.create(ALARM_DAILY, { delayInMinutes: 5, periodInMinutes: 24 * 60 });
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_DAILY && alarm.name !== ALARM_SOON) return;
  void (async () => {
    try {
      await store.prune();
    } catch (err) {
      console.warn("[AnchorDiff] prune failed", err);
    }
  })();
});

/* ------------------- content script registration ------------------- */

/**
 * Keeps the registered content script in line with the site access the user
 * has granted. With no grants the extension only runs when its toolbar icon
 * is clicked (activeTab).
 */
async function syncContentScripts(): Promise<void> {
  try {
    const { origins = [] } = await chrome.permissions.getAll();
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [CONTENT_SCRIPT_ID] });
    if (!origins.length) {
      if (existing.length) await chrome.scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] });
      return;
    }
    const script: chrome.scripting.RegisteredContentScript = {
      id: CONTENT_SCRIPT_ID,
      js: [CONTENT_SCRIPT_FILE],
      matches: origins,
      runAt: "document_idle",
      allFrames: false,
      persistAcrossSessions: true,
    };
    if (existing.length) await chrome.scripting.updateContentScripts([script]);
    else await chrome.scripting.registerContentScripts([script]);
  } catch (err) {
    console.warn("[AnchorDiff] could not sync content scripts", err);
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  void ensureDailyAlarm();
  void syncContentScripts();
  // First install only (not updates): show the tutorial. It can be reopened from the side panel.
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL(TUTORIAL_PAGE) });
});
chrome.runtime.onStartup.addListener(() => {
  void ensureDailyAlarm();
  void syncContentScripts();
});
chrome.permissions.onAdded.addListener(() => void syncContentScripts());
chrome.permissions.onRemoved.addListener(() => void syncContentScripts());

/* ----------------------------- toolbar icon ----------------------------- */

async function onActionClicked(tab: chrome.tabs.Tab): Promise<void> {
  // Opening the panel must be the first call in the gesture: nothing may be awaited before it.
  try {
    await openPanel(tab.windowId);
  } catch (err) {
    console.warn("[AnchorDiff] could not open side panel", err);
  }
  if (tab.id === undefined) return;
  try {
    // activeTab covers this tab. The flag tells the content script it was invited into a page
    // already in use, so it offers the saved position instead of jumping to it.
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        if (!globalThis.__anchordiffLoaded) globalThis.__anchordiffManual = true;
      },
    });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [CONTENT_SCRIPT_FILE] });
  } catch {
    // Pages extensions cannot run on (chrome://, about:, the add-on stores, ...). The side panel explains.
  }
}

chrome.action.onClicked.addListener((tab) => void onActionClicked(tab));

/* ------------------------------ messaging ------------------------------ */

async function gate(url: string, sender: chrome.runtime.MessageSender): Promise<CheckResponse> {
  const settings = await loadSettings();
  const base = { autoRestore: settings.autoRestore };
  if (sender.tab?.incognito && !settings.allowIncognito) return { enabled: false, reason: "incognito", ...base };
  if (isDenied(url, settings.denylist)) return { enabled: false, reason: "denylisted", ...base };
  return { enabled: true, ...base };
}

async function handle(message: ContentRequest, sender: chrome.runtime.MessageSender): Promise<unknown> {
  // The sender's real URL is authoritative; a URL inside the message is only a fallback.
  const url = sender.url ?? sender.tab?.url ?? ("url" in message ? message.url : "");

  switch (message.type) {
    case "check":
      return gate(url, sender);

    case "load": {
      if (!(await gate(url, sender)).enabled) return {} satisfies LoadResponse;
      const stored = await store.get(message.docKey);
      if (!stored) return {} satisfies LoadResponse;
      await store.touch(message.docKey);
      return { anchor: stored.anchor, digest: await store.getDigest(message.docKey) } satisfies LoadResponse;
    }

    case "saveAnchor": {
      const { anchor, digest } = message;
      if (anchor?.schemaVersion !== 1 || typeof anchor.docKey !== "string" || anchor.docKey.length > 4096) {
        return { ok: false };
      }
      if (!(await gate(url, sender)).enabled) return { ok: false };
      const fits = !digest || JSON.stringify(digest).length <= MAX_DIGEST_BYTES;
      await store.save(anchor, fits ? digest : undefined);
      // Debounced cap enforcement: re-creating the alarm pushes it back, so a burst of saves prunes once.
      await chrome.alarms.create(ALARM_SOON, { delayInMinutes: 1 });
      return { ok: true };
    }

    default:
      return undefined;
  }
}

chrome.runtime.onMessage.addListener((message: ContentRequest, sender, sendResponse) => {
  // Only content scripts talk to the worker; "state" broadcasts are for the side panel.
  if (!sender.tab || !message || !["check", "load", "saveAnchor"].includes(message.type)) return false;
  void (async () => {
    try {
      sendResponse(await handle(message, sender));
    } catch (err) {
      console.warn("[AnchorDiff] message failed", message.type, err);
      sendResponse(undefined);
    }
  })();
  return true; // keep the channel open for the async response
});

void ensureDailyAlarm();
