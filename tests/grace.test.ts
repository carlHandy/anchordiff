// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { type Attempt, restoreWithGrace } from "../src/content/grace";

/** A scroller that records every programmatic scroll. */
function fakeScroller() {
  const calls: number[] = [];
  let top = 0;
  return {
    calls,
    top: () => top,
    scrollTo: (t: number) => {
      top = t;
      calls.push(t);
    },
    /** Simulates the reader scrolling by hand. */
    userScrollTo: (t: number) => (top = t),
  };
}

function userInput() {
  const fns = new Set<() => void>();
  return {
    subscribe: (fn: () => void) => {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    fire: () => [...fns].forEach((fn) => fn()),
    size: () => fns.size,
  };
}

const FAST = { minMs: 80, quietMs: 40, maxMs: 300, pollMs: 15 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("restoreWithGrace", () => {
  it("applies once and returns immediately without a grace window", async () => {
    const s = fakeScroller();
    const input = userInput();
    const started = performance.now();
    const result = await restoreWithGrace({
      attempt: () => ({ tier: "html_quote_match", rank: 2, top: 400, scroller: s }),
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      grace: false,
    });
    expect(performance.now() - started).toBeLessThan(50);
    expect(s.calls).toEqual([400]);
    expect(result).toMatchObject({ cancelled: false, attempt: { tier: "html_quote_match" } });
    expect(input.size()).toBe(0); // listeners released
  });

  it("upgrades to a better tier when late content makes it possible", async () => {
    const s = fakeScroller();
    const input = userInput();
    let hydrated = false;
    setTimeout(() => {
      hydrated = true;
      document.body.append(document.createElement("p")); // the late render
    }, 40);

    const result = await restoreWithGrace({
      attempt: (): Attempt =>
        hydrated
          ? { tier: "html_quote_match", rank: 2, top: 1800, scroller: s }
          : { tier: "viewport_ratio", rank: 5, top: 900, scroller: s, approx: true },
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      ...FAST,
    });
    expect(s.calls).toEqual([900, 1800]);
    expect(result.attempt?.tier).toBe("html_quote_match");
    expect(result.cancelled).toBe(false);
  });

  it("follows the target when layout shifts move it", async () => {
    const s = fakeScroller();
    const input = userInput();
    let top = 500;
    setTimeout(() => (top = 740), 40); // an image above the target finished loading
    await restoreWithGrace({
      attempt: () => ({ tier: "html_quote_match", rank: 2, top, scroller: s }),
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      ...FAST,
    });
    expect(s.calls).toEqual([500, 740]);
  });

  it("never downgrades once a better tier has been applied", async () => {
    const s = fakeScroller();
    const input = userInput();
    let n = 0;
    const result = await restoreWithGrace({
      attempt: (): Attempt =>
        n++ === 0
          ? { tier: "html_quote_match", rank: 2, top: 1200, scroller: s }
          : { tier: "viewport_ratio", rank: 5, top: 300, scroller: s },
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      ...FAST,
    });
    expect(s.calls).toEqual([1200]);
    expect(result.attempt?.tier).toBe("html_quote_match");
  });

  it("cancels at once on manual scroll and never re-scrolls afterwards", async () => {
    const s = fakeScroller();
    const input = userInput();
    let top = 600;
    const pending = restoreWithGrace({
      attempt: () => ({ tier: "html_quote_match", rank: 2, top, scroller: s }),
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      minMs: 400,
      quietMs: 400,
      maxMs: 800,
      pollMs: 15,
    });
    await sleep(30);
    s.userScrollTo(50);
    const cancelledAt = performance.now();
    input.fire();
    const result = await pending;
    expect(performance.now() - cancelledAt).toBeLessThan(20);
    expect(result.cancelled).toBe(true);

    top = 2000; // late content arrives after the reader took over
    document.body.append(document.createElement("div"));
    await sleep(80);
    expect(s.calls).toEqual([600]);
    expect(s.top()).toBe(50);
    expect(input.size()).toBe(0);
  });

  it("keeps waiting while the DOM is still changing, up to the maximum", async () => {
    const s = fakeScroller();
    const input = userInput();
    const churn = setInterval(() => document.body.append(document.createElement("span")), 10);
    const started = performance.now();
    await restoreWithGrace({
      attempt: () => ({ tier: "viewport_ratio", rank: 5, top: 100, scroller: s }),
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      ...FAST,
    });
    clearInterval(churn);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(FAST.maxMs - 20);
    expect(elapsed).toBeLessThan(FAST.maxMs + 150);
  });

  it("ends early once the page is quiet", async () => {
    const s = fakeScroller();
    const input = userInput();
    const started = performance.now();
    await restoreWithGrace({
      attempt: () => ({ tier: "viewport_ratio", rank: 5, top: 100, scroller: s }),
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      ...FAST,
    });
    expect(performance.now() - started).toBeLessThan(FAST.maxMs - 50);
  });

  it("keeps the window open past maxMs while a loading attempt is still getting content", async () => {
    const s = fakeScroller();
    const input = userInput();
    let max = 1000;
    const target = 3500;
    // A page that loads another 1000px shortly after each scroll to its end.
    const feed = setInterval(() => {
      if (s.top() >= max) {
        max += 1000;
        document.body.append(document.createElement("p"));
      }
    }, 60);
    const result = await restoreWithGrace({
      attempt: (): Attempt =>
        max < target
          ? { tier: "viewport_ratio", rank: 5, top: max, scroller: s, loading: true }
          : { tier: "html_quote_match", rank: 2, top: target, scroller: s },
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      ...FAST,
      loadQuietMs: 200,
      loadMaxMs: 2000,
    });
    clearInterval(feed);
    expect(result.attempt).toMatchObject({ tier: "html_quote_match", top: target });
    expect(s.top()).toBe(target);
    expect(s.calls).toEqual([1000, 2000, 3000, target]);
  });

  it("ignores DOM noise when the caller reports content changes itself", async () => {
    const s = fakeScroller();
    const input = userInput();
    // A clock: the DOM never goes quiet, the content never changes.
    const clock = setInterval(() => document.body.append(document.createElement("span")), 10);
    const started = performance.now();
    await restoreWithGrace({
      attempt: () => ({ tier: "html_quote_match", rank: 2, top: 100, scroller: s }),
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      contentVersion: () => 0,
      ...FAST,
    });
    clearInterval(clock);
    expect(performance.now() - started).toBeLessThan(FAST.maxMs - 50);
  });

  it("stays open while the reported content keeps changing", async () => {
    const s = fakeScroller();
    const input = userInput();
    let version = 0;
    const started = performance.now();
    await restoreWithGrace({
      attempt: () => ({ tier: "html_quote_match", rank: 2, top: 100, scroller: s }),
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      contentVersion: () => version++,
      ...FAST,
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(FAST.maxMs - 20);
  });

  it("gives up on a loading attempt when the page stops delivering", async () => {
    const s = fakeScroller();
    const input = userInput();
    const started = performance.now();
    const result = await restoreWithGrace({
      attempt: () => ({ tier: "viewport_ratio", rank: 5, top: 1000, scroller: s, loading: true }),
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      ...FAST,
      loadQuietMs: 120,
      loadMaxMs: 2000,
    });
    expect(result).toMatchObject({ cancelled: false, attempt: { loading: true } });
    expect(performance.now() - started).toBeLessThan(600);
  });

  it("reports no attempt when nothing can be restored, and survives a throwing attempt", async () => {
    const input = userInput();
    const none = await restoreWithGrace({ attempt: () => null, observeRoot: document.body, onUserScroll: input.subscribe, grace: false });
    expect(none).toEqual({ attempt: null, cancelled: false });
    const thrown = await restoreWithGrace({
      attempt: () => {
        throw new Error("mid-render");
      },
      observeRoot: document.body,
      onUserScroll: input.subscribe,
      grace: false,
    });
    expect(thrown.attempt).toBeNull();
  });
});
