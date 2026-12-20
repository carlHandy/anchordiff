// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { waitForContentSettle } from "../src/content/settle";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FAST = { quietMs: 60, maxMs: 600, pollMs: 10 };

function article(paragraphs: number): HTMLElement {
  document.body.innerHTML = `<article>${Array.from({ length: paragraphs }, (_, i) => `<p>Paragraph number ${i} of the article, long enough to be the document.</p>`).join("")}</article>`;
  return document.querySelector("article")!;
}

async function timed(run: () => Promise<void>): Promise<number> {
  const started = performance.now();
  await run();
  return performance.now() - started;
}

describe("waitForContentSettle", () => {
  beforeEach(() => (document.body.innerHTML = ""));

  it("resolves after the quiet period on a static page", async () => {
    article(10);
    const ms = await timed(() => waitForContentSettle(document, FAST));
    expect(ms).toBeGreaterThanOrEqual(FAST.quietMs - 5);
    expect(ms).toBeLessThan(FAST.maxMs / 2);
  });

  it("is not kept waiting by a clock outside the text", async () => {
    article(10);
    const clock = document.body.appendChild(document.createElement("nav"));
    const timer = setInterval(() => (clock.textContent = `tick ${performance.now()}`), 10);
    const ms = await timed(() => waitForContentSettle(document, FAST));
    clearInterval(timer);
    expect(ms).toBeLessThan(FAST.maxMs / 2);
  });

  it("is not kept waiting by a line that rewrites itself inside the text", async () => {
    const line = article(10).appendChild(document.createElement("p"));
    const timer = setInterval(() => (line.textContent = `Last updated at ${performance.now()} milliseconds`), 10);
    const ms = await timed(() => waitForContentSettle(document, FAST));
    clearInterval(timer);
    expect(ms).toBeLessThan(FAST.maxMs / 2);
  });

  it("is not kept waiting by a ticker on a page with almost no text", async () => {
    document.body.innerHTML = `<article><p>One real paragraph on a very small page.</p><p>Another real paragraph on it.</p><p id="t">tick</p></article>`;
    const line = document.getElementById("t")!;
    let n = 0;
    const timer = setInterval(() => (line.textContent = `Ticker line number ${n++}`), 10);
    const ms = await timed(() => waitForContentSettle(document, FAST));
    clearInterval(timer);
    expect(ms).toBeLessThan(FAST.maxMs / 2);
  });

  it("waits while text is still arriving", async () => {
    const el = article(3);
    let n = 0;
    const timer = setInterval(() => {
      const p = el.appendChild(document.createElement("p"));
      p.textContent = `Late paragraph ${n++} that arrives after the first render of the page.`;
      if (n === 8) clearInterval(timer);
    }, 30);
    const ms = await timed(() => waitForContentSettle(document, FAST));
    expect(n).toBe(8);
    expect(ms).toBeGreaterThanOrEqual(8 * 30);
    expect(ms).toBeLessThan(FAST.maxMs);
  });

  it("waits out a re-render", async () => {
    const el = article(10);
    setTimeout(() => el.replaceChildren(), 20);
    setTimeout(() => article(12), 120);
    const ms = await timed(() => waitForContentSettle(document, { ...FAST, quietMs: 150 }));
    expect(ms).toBeGreaterThanOrEqual(120 + 150 - 15);
    expect(document.querySelectorAll("p")).toHaveLength(12);
  });

  it("lets a caller that tracks the text judge it, and reads through it", async () => {
    article(10);
    const noise = setInterval(() => document.body.append(document.createElement("span")), 10);
    let version = 0;
    let readings = 0;
    setTimeout(() => version++, 30);
    setTimeout(() => version++, 75);
    const ms = await timed(() =>
      waitForContentSettle(document, {
        ...FAST,
        version: () => {
          readings++;
          return version;
        },
      }),
    );
    clearInterval(noise);
    expect(ms).toBeGreaterThanOrEqual(75 + FAST.quietMs - 15);
    expect(ms).toBeLessThan(FAST.maxMs / 2);
    expect(readings).toBeGreaterThan(5);
  });

  it("honours minMs and maxMs", async () => {
    article(10);
    expect(await timed(() => waitForContentSettle(document, { ...FAST, minMs: 200 }))).toBeGreaterThanOrEqual(195);
    const el = document.querySelector("article")!;
    const timer = setInterval(() => {
      el.appendChild(document.createElement("p")).textContent = `More text ${performance.now()} keeps arriving without end.`;
    }, 10);
    const ms = await timed(() => waitForContentSettle(document, { ...FAST, maxMs: 200 }));
    clearInterval(timer);
    expect(ms).toBeGreaterThanOrEqual(195);
    expect(ms).toBeLessThan(320);
    await sleep(0);
  });
});
