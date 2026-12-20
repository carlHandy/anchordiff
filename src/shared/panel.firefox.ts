/** Firefox's sidebar API, absent from the Chrome typings. */
declare const browser: { sidebarAction: { open(): Promise<void> } };

/**
 * Firefox counterpart of panel.ts: the panel is a sidebar, which always opens
 * in the window the user gesture came from. Like Chrome's, it only opens
 * inside a user gesture, so nothing may be awaited before it.
 */
export function openPanel(_windowId: number): Promise<void> {
  return browser.sidebarAction.open();
}
