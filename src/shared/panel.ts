/**
 * Opens the side panel. Chrome only allows this inside a user gesture, so
 * nothing may be awaited before it.
 *
 * The Firefox build swaps this module for panel.firefox.ts (scripts/build.mjs),
 * so neither bundle carries a call to an API its browser does not have.
 */
export function openPanel(windowId: number): Promise<void> {
  return chrome.sidePanel.open({ windowId });
}
