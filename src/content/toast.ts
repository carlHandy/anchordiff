const HOST_ATTR = "data-anchordiff";
const HIGHLIGHT_NAME = "anchordiff-quote";

let hideTimer: ReturnType<typeof setTimeout> | undefined;

/** Small, non-interactive status toast in a shadow root so page CSS cannot touch it. */
export function showToast(text: string, detail?: string, ms = 3600): void {
  document.querySelector(`[${HOST_ATTR}="toast"]`)?.remove();
  clearTimeout(hideTimer);

  const host = document.createElement("div");
  host.setAttribute(HOST_ATTR, "toast");
  const root = host.attachShadow({ mode: "closed" });

  const style = document.createElement("style");
  style.textContent = `
    :host { all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; pointer-events: none; }
    .toast {
      font: 500 12.5px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
      max-width: 320px; padding: 8px 12px; border-radius: 8px;
      background: #17201f; color: #eef5f3; border: 1px solid #2e4a45;
      box-shadow: 0 4px 16px rgb(0 0 0 / 0.22);
      opacity: 0; transform: translateY(6px); transition: opacity .18s ease, transform .18s ease;
    }
    .toast.on { opacity: 0.96; transform: none; }
    .detail { display: block; font-weight: 400; color: #a9c4be; margin-top: 2px; }
    @media (prefers-color-scheme: light) {
      .toast { background: #fbfdfc; color: #16211f; border-color: #c9d9d5; }
      .detail { color: #4b635e; }
    }
    @media (prefers-reduced-motion: reduce) { .toast { transition: none; } }
  `;
  const box = document.createElement("div");
  box.className = "toast";
  box.setAttribute("role", "status");
  box.textContent = text;
  if (detail) {
    const d = document.createElement("span");
    d.className = "detail";
    d.textContent = detail;
    box.append(d);
  }
  root.append(style, box);
  document.documentElement.append(host);

  requestAnimationFrame(() => box.classList.add("on"));
  hideTimer = setTimeout(() => {
    box.classList.remove("on");
    setTimeout(() => host.remove(), 250);
  }, ms);
}

/** Briefly tints a text range using the CSS Custom Highlight API (no DOM changes to the page's content). */
export function flashRange(range: Range, ms = 1800): void {
  if (typeof Highlight === "undefined" || !CSS.highlights) return;
  const style = document.createElement("style");
  style.setAttribute(HOST_ATTR, "highlight");
  style.textContent = `::highlight(${HIGHLIGHT_NAME}) { background-color: rgb(255 214 102 / 0.55); color: inherit; }`;
  document.head?.append(style);
  CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(range));
  setTimeout(() => {
    CSS.highlights.delete(HIGHLIGHT_NAME);
    style.remove();
  }, ms);
}
