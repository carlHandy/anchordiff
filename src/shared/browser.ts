/**
 * Which browser the extension is running in. The same source ships to Chrome
 * and Firefox, so wording differences are resolved here at run time. The one
 * API difference, opening the panel, is resolved at build time: see panel.ts.
 */

/** Extension URLs are moz-extension:// in Firefox; this works in every context, content scripts included. */
export const IS_FIREFOX =
  typeof chrome !== "undefined" && !!chrome.runtime?.getURL && chrome.runtime.getURL("").startsWith("moz-extension:");

export const BROWSER_NAME = IS_FIREFOX ? "Firefox" : "Chrome";
