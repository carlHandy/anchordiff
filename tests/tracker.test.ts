// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ChangeTracker } from "../src/content/tracker";

/** A tiny page: element identity is what matters, so each block keeps its element between readings. */
function page(...texts: string[]) {
  const els = texts.map(() => document.createElement("p"));
  let current = [...texts];
  return {
    set: (i: number, text: string) => (current[i] = text),
    add: (text: string) => {
      els.push(document.createElement("p"));
      current.push(text);
    },
    blocks: () => current.map((text, i) => ({ el: els[i]!, hash: `h:${text}`, text })),
    reset: (next: string[]) => (current = next),
  };
}

describe("ChangeTracker", () => {
  it("reports nothing on the first reading or when nothing changed", () => {
    const p = page("one", "two", "three");
    const t = new ChangeTracker();
    expect(t.read(p.blocks()).kind).toBe("none");
    expect(t.read(p.blocks()).kind).toBe("none");
  });

  it("recognises a ticker on a page too small for the share rule", () => {
    const p = page("one", "two", "tick 0");
    const t = new ChangeTracker();
    t.read(p.blocks());
    p.set(2, "tick 1");
    expect(t.read(p.blocks()).kind).toBe("other"); // one of three blocks changed: could be anything
    p.set(2, "tick 2");
    const third = t.read(p.blocks());
    expect(third.kind).toBe("none");
    expect(third.tickerHashes).toEqual(["h:tick 0", "h:tick 1", "h:tick 2"]);
    p.set(2, "tick 3");
    expect(t.read(p.blocks())).toMatchObject({ kind: "none", tickerHashes: ["h:tick 3"] });
  });

  it("still sees real changes next to a ticker", () => {
    const p = page("one", "two", "tick 0");
    const t = new ChangeTracker();
    t.read(p.blocks());
    for (const n of [1, 2]) {
      p.set(2, `tick ${n}`);
      t.read(p.blocks());
    }
    p.set(2, "tick 3");
    p.add("a late paragraph");
    expect(t.read(p.blocks())).toMatchObject({ kind: "growth", appeared: ["h:a late paragraph"] });
  });

  it("does not call a placeholder becoming content a ticker", () => {
    const p = page("one", "two", "Loading");
    const t = new ChangeTracker();
    t.read(p.blocks());
    p.set(2, "The content that was loading, now here.");
    t.read(p.blocks());
    p.set(2, "The content that was loading, now here. And a little more of it.");
    expect(t.read(p.blocks()).tickerHashes).toEqual([]);
  });

  it("does not call text being streamed in a ticker", () => {
    const p = page("one", "two", "The");
    const t = new ChangeTracker();
    t.read(p.blocks());
    let text = "The";
    for (const word of ["answer", "arrives", "one", "word", "at", "a", "time"]) {
      text += ` ${word}`;
      p.set(2, text);
      expect(t.read(p.blocks()).tickerHashes).toEqual([]);
    }
  });

  it("does not call a block that flips back and forth a ticker", () => {
    const p = page("one", "two", "Short summary");
    const t = new ChangeTracker();
    t.read(p.blocks());
    for (const text of ["The expanded version of the summary", "Short summary", "The expanded version of the summary", "Short summary"]) {
      p.set(2, text);
      expect(t.read(p.blocks()).tickerHashes).toEqual([]);
    }
  });
});
