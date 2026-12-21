import { render } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { HtmlSurface } from "../content/html-anchor";
import { UserScrollWatcher } from "../content/scroller";
import { uuidv4 } from "../shared/text";
import type { DiffOutcome, DocDigest, ReadingAnchor, RestoreResult } from "../shared/types";
import { BROWSER_NAME, IS_FIREFOX } from "../shared/browser";
import { openPanel } from "../shared/panel";
import { DiffCard } from "../sidepanel/components/DiffCard";
import { RestoreBadge } from "../sidepanel/components/RestoreBadge";

/**
 * First-run tutorial, reopenable from the side panel. The practice steps run
 * the same capture, restore and diff code the extension uses on real pages,
 * against a sample article on this page. Nothing here is saved.
 */

const ICON = "../icons/icon-48.png";
const PRACTICE_KEY = "https://practice.example/tide-tables";

/* ---------------------------- sample article ---------------------------- */

interface Section {
  heading: string;
  paragraphs: string[];
  code?: string;
}

const SECTIONS: Section[] = [
  {
    heading: "Why the sea keeps a timetable",
    paragraphs: [
      "A tide table looks like a bus timetable for the sea: a column of times and a column of heights, repeated for every day of the year. It is printed months in advance, and it is usually right to within a few minutes.",
      "That reliability comes from the fact that tides are driven by the positions of the moon and the sun, and those can be calculated a long way ahead. The water is slow to respond, but it responds the same way each time.",
      "What the table cannot know is the weather. A week of onshore wind or a deep low-pressure system can lift the water well above the printed figure, which is why harbour offices publish corrections alongside the predictions.",
    ],
  },
  {
    heading: "Reading the columns",
    paragraphs: [
      "Each row gives a time and a height. Heights are measured above chart datum, a reference level chosen to be about as low as the water ever gets, so that the depths printed on a chart can be trusted as a minimum.",
      "Most coasts see two high waters and two low waters in a little under twenty-five hours. That is why the times slip later by roughly fifty minutes from one day to the next.",
      "The difference between a high water and the low water that follows is the range. A large range means fast-moving water at mid-tide; a small range means the sea barely seems to move at all.",
      "Times are normally given in local standard time. In summer you add the hour yourself, and forgetting to do so is the most common mistake people make with a tide table.",
    ],
    code: "Mon 14   03:12  0.8 m   low\n         09:27  4.9 m   high\n         15:36  1.0 m   low\n         21:49  4.7 m   high",
  },
  {
    heading: "Springs and neaps",
    paragraphs: [
      "Twice a month, around the new and full moon, the sun and the moon pull along the same line. High waters are higher, low waters are lower, and the range is at its largest. These are spring tides, and the name has nothing to do with the season.",
      "A week later the two pulls are at right angles and partly cancel. The range shrinks, and these are the neap tides. On some coasts the neap range is less than half the spring range.",
      "The largest tides of all arrive near the equinoxes, when the sun sits over the equator. Anyone planning to walk out to a tidal island should look for these dates first and avoid them.",
    ],
  },
  {
    heading: "Working out the height between tides",
    paragraphs: [
      "The table only gives the turning points. For the hours in between, sailors use the rule of twelfths: the water rises by one twelfth of the range in the first hour, two in the second, three in the third and fourth, two in the fifth and one in the sixth.",
      "The rule assumes the tide behaves like a smooth wave, which is close enough on an open coast. In estuaries the rise is often quicker than the fall, and the local harbour guide will say so.",
      "Whatever the method, it is sensible to keep a margin. A boat that draws one and a half metres should not be taken across a bar on a prediction of one point six.",
      "The same margin applies on foot. Sand that is dry on the way out can be cut off from behind long before the water reaches your feet, because the tide fills the channels first.",
    ],
  },
  {
    heading: "When the table is wrong",
    paragraphs: [
      "High atmospheric pressure presses the sea down and low pressure lets it rise, by about a centimetre for every hectopascal. A deep winter depression can add thirty centimetres on its own.",
      "Wind matters more. A gale blowing onto the coast piles water against it for as long as it lasts, and when that coincides with a spring tide the result is a storm surge.",
      "Rivers add their own share. After heavy rain an estuary may hardly ebb at all, and the low water in the table simply never arrives.",
      "None of this makes the table useless. It remains the best first estimate there is, and knowing how it is built makes it easier to tell when to trust it less.",
    ],
  },
];

const EDIT_PARAGRAPH =
  "New this season: the harbour office now publishes a surge forecast every morning, giving the expected difference between the predicted and the actual height for the next two days.";
const EDIT_CODE = "Mon 14   03:12  0.8 m   low\n         09:27  5.1 m   high\n         15:36  1.0 m   low\n         21:49  4.9 m   high";
const EDIT_HEADING = "Spring tides and neap tides";

function buildArticle(article: HTMLElement): void {
  const el = (tag: string, text: string) => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  };
  article.replaceChildren(el("h3", "How to read a tide table"));
  for (const section of SECTIONS) {
    article.append(el("h4", section.heading));
    section.paragraphs.forEach((text, i) => {
      article.append(el("p", text));
      if (i === 1 && section.code) {
        const pre = document.createElement("pre");
        pre.append(el("code", section.code));
        article.append(pre);
      }
    });
  }
}

/** The page is changed "while you were away": one paragraph added, the code block and a heading edited. */
function editArticle(article: HTMLElement): void {
  const added = document.createElement("p");
  added.textContent = EDIT_PARAGRAPH;
  added.className = "edited";
  article.querySelector("p")?.after(added);

  const code = article.querySelector("pre code");
  if (code) {
    code.textContent = EDIT_CODE;
    code.parentElement!.classList.add("edited");
  }
  const heading = article.querySelectorAll("h4")[2];
  if (heading) {
    heading.textContent = EDIT_HEADING;
    heading.classList.add("edited");
  }
}

/* ------------------------------- practice ------------------------------- */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Outcome {
  restore: RestoreResult;
  diff?: DiffOutcome;
  quote?: string;
}

type PracticeMode = "restore" | "pin" | "diff";

const LEAVE_LABEL: Record<PracticeMode, string> = {
  restore: "Leave and come back",
  pin: "Save the selected text, then leave and come back",
  diff: "Leave, and edit the page while I’m away",
};

function Practice({ mode, onDone }: { mode: PracticeMode; onDone: () => void }) {
  const viewport = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  const watcher = useRef<UserScrollWatcher | undefined>(undefined);
  const [scrolled, setScrolled] = useState(false);
  const [selected, setSelected] = useState(false);
  const [away, setAway] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const edited = useRef(false);

  useEffect(() => {
    watcher.current = new UserScrollWatcher();
    if (article.current) buildArticle(article.current);
    return () => watcher.current?.dispose();
  }, []);

  // The pin step needs some of the sample article selected.
  useEffect(() => {
    if (mode !== "pin") return;
    const onChange = () => {
      const selection = document.getSelection();
      const art = article.current;
      setSelected(
        !!selection && !!art && !selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(art),
      );
    };
    document.addEventListener("selectionchange", onChange);
    return () => document.removeEventListener("selectionchange", onChange);
  }, [mode]);

  const run = useCallback(async () => {
    const view = viewport.current;
    const art = article.current;
    if (!view || !art || !watcher.current) return;

    // Start each diff run from the original article, keeping the reader's place.
    if (mode === "diff" && edited.current) {
      const top = view.scrollTop;
      buildArticle(art);
      view.scrollTop = top;
      edited.current = false;
    }

    // 1. Leaving: exactly what the extension records when a tab is hidden or closed.
    // In the pin step the position is the selected text, as with "Save as reading position".
    const leaving = new HtmlSurface("html", watcher.current);
    const pinned = mode === "pin" ? leaving.pin() : undefined;
    const captured = pinned === null ? null : leaving.capture(pinned);
    leaving.dispose();
    if (!captured) return;
    document.getSelection()?.removeAllRanges();
    const anchor: ReadingAnchor = {
      schemaVersion: 1,
      anchorId: uuidv4(),
      docKey: PRACTICE_KEY,
      surface: "html",
      capturedAt: Date.now(),
      identity: { url: PRACTICE_KEY, contentHash: captured.contentHash },
      location: captured.location,
      diffMeta: captured.diffMeta,
    };
    const baseline: DocDigest | undefined = captured.digest;

    // 2. Away: the page reopens at the top, at a different width, possibly edited.
    setOutcome(null);
    setAway(true);
    setNarrow((n) => !n);
    if (mode === "diff") {
      editArticle(art);
      edited.current = true;
    }
    view.scrollTop = 0;
    await sleep(1100);
    setAway(false);
    await sleep(350); // let the width change finish before measuring

    // 3. Back: the same restore and diff the extension runs when the page opens again.
    const returning = new HtmlSurface("html", watcher.current);
    const restore = await returning.restore(anchor, { grace: false });
    const diff = mode === "diff" ? returning.diff(baseline, anchor) : undefined;
    returning.dispose();
    setOutcome({ restore, diff, quote: anchor.location.quote?.exact });
    onDone();
  }, [mode, onDone]);

  return (
    <>
      <div class="browser">
        <div class="bar">
          <span aria-hidden="true">←  →  ↻</span>
          <span class="url">practice.example/tide-tables</span>
          <span>Practice page</span>
        </div>
        <div class="stage">
          <div
            class={`viewport${narrow ? " narrow" : ""}`}
            ref={viewport}
            tabIndex={0}
            aria-label="Sample article. Scroll it to practise."
            onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 120)}
          >
            <article ref={article} />
          </div>
          {away && (
            <div class="away" role="status">
              <span>
                Tab closed…
                <br />
                {mode === "diff" ? "the author edits the page, then you open it again" : "later, you open the page again in a different-sized window"}
              </span>
            </div>
          )}
        </div>
      </div>

      <div class="actions">
        <button
          class="btn primary big"
          type="button"
          disabled={(mode === "pin" ? !selected : !scrolled) || away}
          // Pressing a button must not clear the selection it is about to save.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void run()}
        >
          {LEAVE_LABEL[mode]}
        </button>
        {mode === "pin" && !selected && (
          <span class="hint">
            {outcome ? "Select something else and try again as often as you like." : "Select a few words in the sample article first."}
          </span>
        )}
        {mode !== "pin" && !scrolled && <span class="hint">Scroll the sample article first, to any paragraph you like.</span>}
        {mode !== "pin" && scrolled && outcome && <span class="hint">Scroll somewhere else and try again as often as you like.</span>}
      </div>

      {outcome && (
        <div class="result" aria-live="polite">
          <div>
            <RestoreBadge result={outcome.restore} />
          </div>
          {outcome.quote && (
            <p class="muted small">
              {mode === "pin" ? "It looked for the words you selected" : "It looked for the words you were reading"}: “
              {outcome.quote.slice(0, 90)}
              {outcome.quote.length > 90 ? "…" : ""}”
            </p>
          )}
          {outcome.diff && <DiffCard diff={outcome.diff} />}
        </div>
      )}
    </>
  );
}

/* --------------------------------- steps --------------------------------- */

/** The walkthrough video ships inside the extension, so watching it makes no network request. */
function PinVideo() {
  return (
    <figure class="video">
      <video controls preload="metadata" poster="pin-poster.jpg" aria-label="Video: choosing your own reading position">
        <source src="pin.webm" type="video/webm" />
        <track kind="captions" src="pin.vtt" srclang="en" label="English" default />
      </video>
      <figcaption class="muted small">A 75-second walkthrough. It plays from the extension itself, not from a website.</figcaption>
    </figure>
  );
}

const STEPS = [
  "Welcome",
  "Find your place",
  "Choose the spot",
  "See what changed",
  "Use it on real pages",
  "PDFs and limits",
  "Your data",
] as const;

function Welcome() {
  return (
    <>
      <h2>Pick up reading where you stopped</h2>
      <p>
        AnchorDiff remembers the sentence you had reached on a page, not how many pixels you had scrolled. When you
        come back, it takes you to that sentence, even if the window is a different size or the page has changed.
      </p>
      <p>
        It also tells you what changed on the page since you left, and it says so plainly when it cannot know.
      </p>
      <p>
        This tutorial takes about three minutes. Three of the steps are hands-on, using a sample article on this page.
      </p>
    </>
  );
}

function UseIt() {
  const windowId = useRef<number | undefined>(undefined);
  useEffect(() => {
    void (async () => {
      windowId.current = (await chrome.windows.getCurrent()).id;
    })();
  }, []);
  const [opened, setOpened] = useState<"" | "ok" | "failed">("");

  return (
    <>
      <h2>Use it on real pages</h2>
      <ol class="do">
        <li>
          <strong>Pin the icon.</strong>{" "}
          {IS_FIREFOX
            ? "Click the puzzle-piece button in Firefox’s toolbar, then the gear next to AnchorDiff, and choose Pin to Toolbar"
            : "Click the puzzle-piece button in Chrome’s toolbar, then the pin next to AnchorDiff"}{" "}
          <img class="inline" src={ICON} alt="" />.
        </li>
        <li>
          <strong>Click the icon on a page you are reading.</strong> The side panel opens and AnchorDiff starts working
          on that tab. Until you do this, it has no access to any page.
        </li>
        <li>
          <strong>Read as usual.</strong> Your place is saved when you stop scrolling and when you leave the tab.
        </li>
        <li>
          <strong>Or choose the spot yourself.</strong> Select some text, right-click it and choose{" "}
          <em>Save as reading position</em>. Your place stays at those words however far you scroll afterwards.
        </li>
        <li>
          <strong>Come back later.</strong> Open the page again and click the icon. The panel offers{" "}
          <em>Go to saved position</em> and shows what changed.
        </li>
      </ol>
      <div class="card">
        <p class="title">Want it to happen without clicking?</p>
        <p class="muted">
          In the side panel choose <em>Always run on this site</em> or <em>Run on all sites</em>. {BROWSER_NAME} will ask you
          to confirm. From then on, pages reopen at your saved position automatically, and scrolling yourself always
          cancels it. You can take the access back under Settings.
        </p>
      </div>
      <table class="facts">
        <thead>
          <tr>
            <th>Panel tab</th>
            <th>What it is for</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>This page</td>
            <td>How your place was restored, what changed, and buttons to save or return to your position.</td>
          </tr>
          <tr>
            <td>Saved</td>
            <td>Every page you have a saved place on. Click one to open it, or forget it.</td>
          </tr>
          <tr>
            <td>Settings</td>
            <td>Automatic restore, site access, sites to never run on, and storage.</td>
          </tr>
        </tbody>
      </table>
      <div class="actions">
        <button
          class="btn"
          type="button"
          onClick={async () => {
            try {
              if (windowId.current === undefined) throw new Error("no window");
              await openPanel(windowId.current);
              setOpened("ok");
            } catch {
              setOpened("failed");
            }
          }}
        >
          Open the side panel now
        </button>
        {opened === "ok" && <span class="hint">It is open at the side of the window. It shows “Not active” here because this is a tutorial page, not a web page.</span>}
        {opened === "failed" && <span class="hint">{BROWSER_NAME} would not open it from here. Click the AnchorDiff toolbar icon instead.</span>}
      </div>
    </>
  );
}

function Limits() {
  return (
    <>
      <h2>PDFs, and what it will not pretend to know</h2>
      <table class="facts">
        <thead>
          <tr>
            <th>Where</th>
            <th>Your place</th>
            <th>What changed</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Web pages and in-page reader views</td>
            <td>The sentence you reached or the text you selected, with fallbacks to the section, then to rough scroll position</td>
            <td>Paragraphs added and removed, headings and code blocks changed</td>
          </tr>
          {IS_FIREFOX ? (
            <tr>
              <td>Firefox’s built-in PDF viewer</td>
              <td>Not available: Firefox does not let extensions run there</td>
              <td>Never available</td>
            </tr>
          ) : (
            <tr>
              <td>Chrome’s built-in PDF viewer</td>
              <td>A page number only, and only if you type it into the panel’s Page box</td>
              <td>Never available</td>
            </tr>
          )}
          <tr>
            <td>PDFs shown by a website’s own viewer (pdf.js)</td>
            <td>The page and the line you reached, or the text you selected</td>
            <td>Not available</td>
          </tr>
        </tbody>
      </table>
      <ul class="do">
        <li>
          {IS_FIREFOX
            ? "Firefox keeps extensions out of its own PDF viewer, so the panel shows “Not active” on PDFs opened there. Firefox itself reopens a PDF where you left it."
            : "Chrome’s PDF viewer does not let extensions see where you are. Type your page number into the panel before you leave; next time the PDF reopens at that page."}
        </li>
        <li>
          The panel always names how it found your place. Anything marked <em>approximate</em> may be a little off.
        </li>
        <li>
          When a comparison is not possible, the panel says <em>Diff unavailable</em> and gives the reason. It never
          shows “0 changes” as a stand-in.
        </li>
        <li>News feeds and pages that keep rewriting themselves are reported as dynamic rather than counted.</li>
        <li>If a link takes you to a specific section, AnchorDiff leaves you there.</li>
      </ul>
    </>
  );
}

function YourData() {
  return (
    <>
      <h2>Your data stays in this browser</h2>
      <ul class="do">
        <li>There is no account and no server. Nothing you read is sent anywhere.</li>
        <li>
          For each page it keeps the address and title, a short quote of the passage you reached, and a fingerprint of
          the page’s text for comparing later.
        </li>
        <li>
          <strong>Never run on:</strong> list sites under Settings where nothing should be saved.
        </li>
        <li>
          <strong>Incognito</strong> windows are skipped unless you turn them on.
        </li>
        <li>
          <strong>Storage</strong> is capped at 500 pages. The ones you have not opened for longest are removed first,
          and you can delete everything from Settings at any time.
        </li>
      </ul>
      <p>
        That is everything. To see this tutorial again, open the side panel and choose <em>Tutorial</em> at the top.
      </p>
    </>
  );
}

function App() {
  const [step, setStep] = useState(0);
  const [done, setDone] = useState<Set<number>>(new Set());
  const markDone = useCallback((i: number) => setDone((prev) => new Set(prev).add(i)), []);
  const practiceRestoreDone = useCallback(() => markDone(1), [markDone]);
  const practicePinDone = useCallback(() => markDone(2), [markDone]);
  const practiceDiffDone = useCallback(() => markDone(3), [markDone]);

  const go = (i: number) => {
    markDone(step);
    setStep(i);
    window.scrollTo({ top: 0 });
  };
  const last = step === STEPS.length - 1;

  return (
    <>
      <div class="top">
        <img src={ICON} alt="" />
        <h1>AnchorDiff tutorial</h1>
        <span class="muted small">
          Step {step + 1} of {STEPS.length}
        </span>
      </div>

      <nav aria-label="Tutorial steps">
        <ol class="steps">
          {STEPS.map((label, i) => (
            <li key={label}>
              <button
                type="button"
                class={done.has(i) && i !== step ? "done" : ""}
                aria-current={i === step ? "step" : undefined}
                onClick={() => go(i)}
              >
                <span class="n">{done.has(i) && i !== step ? "✓" : i + 1}</span>
                {label}
              </button>
            </li>
          ))}
        </ol>
      </nav>

      <section class="step">
        {step === 0 && <Welcome />}
        {step === 1 && (
          <>
            <h2>Try it: lose your place, then get it back</h2>
            <p>
              Scroll the sample article below to any paragraph, as if you were part-way through reading it. Then press
              the button. The page will reopen at the top, in a window of a different width.
            </p>
            <Practice key="restore" mode="restore" onDone={practiceRestoreDone} />
            <p class="muted">
              Because the window changed width, the same sentence now sits at a different scroll distance. A saved
              pixel position would land in the wrong place; the quoted sentence does not.
            </p>
          </>
        )}
        {step === 2 && (
          <>
            <h2>Try it: choose the exact spot yourself</h2>
            <p>
              AnchorDiff assumes you stopped at the top of the window. Often that is close enough. When it is not,
              select the words you want to come back to and save them as your position. On real pages that is{" "}
              <em>Save as reading position</em> in the right-click menu, or <em>Save selected text as position</em> in
              the side panel.
            </p>
            <PinVideo />
            <p>
              Now try it. Select a few words anywhere in the sample article, scroll away from them if you like, then
              press the button.
            </p>
            <Practice key="pin" mode="pin" onDone={practicePinDone} />
            <p class="muted">
              A position you choose stays where you put it for the rest of that visit, however far you scroll. In the
              side panel, <em>Save position now</em> goes back to following the page.
            </p>
          </>
        )}
        {step === 3 && (
          <>
            <h2>Try it: see what changed while you were away</h2>
            <p>
              Scroll the article again and press the button. This time the page is edited before you return: one
              paragraph is added, the table of times is corrected and a heading is reworded. The edits are marked with
              an orange bar so you can check the count.
            </p>
            <Practice key="diff" mode="diff" onDone={practiceDiffDone} />
          </>
        )}
        {step === 4 && <UseIt />}
        {step === 5 && <Limits />}
        {step === 6 && <YourData />}
      </section>

      <div class="nav">
        <button class="btn" type="button" disabled={step === 0} onClick={() => go(step - 1)}>
          Back
        </button>
        {last ? (
          <button
            class="btn primary"
            type="button"
            onClick={() => {
              setDone(new Set());
              setStep(0);
              window.scrollTo({ top: 0 });
            }}
          >
            Start the tutorial again
          </button>
        ) : (
          <button class="btn primary" type="button" onClick={() => go(step + 1)}>
            Next: {STEPS[step + 1]}
          </button>
        )}
      </div>
    </>
  );
}

render(<App />, document.getElementById("app")!);
