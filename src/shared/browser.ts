/**
 * The one place that knows which browser the extension is running in. The
 * same bundles ship to Chrome and Firefox; only the manifest differs
 * (scripts/build.mjs), so differences are resolved here at run time.
 */

interface SidebarAction {
  open(): Promise<void>;
}

/** Firefox's sidebar API, absent from the Chrome typings. */
const sidebarAction = (globalThis as { browser?: { sidebarAction?: SidebarAction } }).browser?.sidebarAction;

/** Extension URLs are moz-extension:// in Firefox; this works in every context, content scripts included. */
export const IS_FIREFOX =
  typeof chrome !== "undefined" && !!chrome.runtime?.getURL && chrome.runtime.getURL("").startsWith("moz-extension:");

export const BROWSER_NAME = IS_FIREFOX ? "Firefox" : "Chrome";

/**
 * Opens the panel: Chrome's side panel or Firefox's sidebar. Both browsers
 * only allow this inside a user gesture, so nothing may be awaited before it.
 */
export function openPanel(windowId: number): Promise<void> {
  if (sidebarAction) return sidebarAction.open();
  return chrome.sidePanel.open({ windowId });
}
