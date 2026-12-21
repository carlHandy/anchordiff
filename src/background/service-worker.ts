import { openPanel } from "../shared/panel";
import type { CheckResponse, ContentRequest, LoadResponse, PanelRequest } from "../shared/messages";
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
const MENU_PIN = "anchordiff-pin";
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
  ensureContextMenu();
  // First install only (not updates): show the tutorial. It can be reopened from the side panel.
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL(TUTORIAL_PAGE) });
});
chrome.runtime.onStartup.addListener(() => {
  void ensureDailyAlarm();
  void syncContentScripts();
  ensureContextMenu();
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
    await inject(tab.id);
  } catch {
    // Pages extensions cannot run on (chrome://, about:, the add-on stores, ...). The side panel explains.
  }
}

/**
 * Starts the content script in a tab the user has just pointed at (activeTab covers it). The flag
 * tells the script it was invited into a page already in use, so it offers the saved position
 * instead of jumping to it.
 */
async function inject(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      if (!globalThis.__anchordiffLoaded) globalThis.__anchordiffManual = true;
    },
  });
  await chrome.scripting.executeScript({ target: { tabId }, files: [CONTENT_SCRIPT_FILE] });
}

chrome.action.onClicked.addListener((tab) => void onActionClicked(tab));

/* ----------------------------- context menu ----------------------------- */

/** "Save as reading position" on selected text. Menus persist, so this runs on install and startup only. */
function ensureContextMenu(): void {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create(
      { id: MENU_PIN, title: "Save as reading position", contexts: ["selection"] },
      () => void chrome.runtime.lastError,
    );
  });
}

async function pinSelectionIn(tabId: number): Promise<void> {
  const request: PanelRequest = { type: "pinSelection" };
  try {
    await chrome.tabs.sendMessage(tabId, request, { frameId: 0 });
    return;
  } catch {
    // No content script in this tab yet.
  }
  try {
    // It queues the request until it has read the page.
    await inject(tabId);
    await chrome.tabs.sendMessage(tabId, request, { frameId: 0 });
  } catch {
    // A page extensions cannot run on.
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_PIN && tab?.id !== undefined) void pinSelectionIn(tab.id);
});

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
