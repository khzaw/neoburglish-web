// Uses the built page in a browser, the way its writers do.
import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chromium } from "playwright";

setDefaultTimeout(30_000);

const DIST = `${import.meta.dir}/../dist`;
/** Milliseconds to wait for the page to show something. */
const PATIENCE = 10_000;

let server, browser, context, page, problems;

beforeAll(async () => {
  server = Bun.serve({
    hostname: "localhost",
    port: 0,
    async fetch({ url }) {
      const { pathname } = new URL(url);
      const file = Bun.file(DIST + (pathname === "/" ? "/index.html" : pathname));
      return (await file.exists()) ? new Response(file) : new Response("", { status: 404 });
    },
  });
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await server?.stop(true);
});

/** A tab of the same browser, so with what earlier ones have saved. */
async function open() {
  const tab = await context.newPage();
  tab.setDefaultTimeout(PATIENCE);
  tab.on("pageerror", (error) => problems.push(String(error)));
  await tab.goto(server.url.href);
  return tab;
}

// Each test is someone new.
beforeEach(async () => {
  problems = [];
  context = await browser.newContext({
    permissions: ["clipboard-read", "clipboard-write"],
    serviceWorkers: "block",
  });
  page = await open();
  // The clipboard is one for all of them.
  await page.evaluate(() => navigator.clipboard.writeText(""));
});

afterEach(async () => {
  await context.close();
  expect(problems).toEqual([]);
});

/** Waits until `look` gives `wanted`. If it never does, says what it gave. */
async function until(look, wanted) {
  const end = performance.now() + PATIENCE;
  let found = await look();
  while (found !== wanted && performance.now() < end) {
    await Bun.sleep(20);
    found = await look();
  }
  expect(found).toBe(wanted);
}

const shows = (text, tab = page) => until(() => tab.locator("#result").innerText(), text);
const typedIs = (text) => until(() => page.locator("#typed").inputValue(), text);
const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

async function type(text, tab = page) {
  await tab.locator("#typed").pressSequentially(text);
}

/** Types most of "nay kaung lar", and the rest once the engine has loaded. */
async function typeAhead() {
  await type("nay kaung");
  await shows("နေကောင်း");
  await type(" lar");
}

/** Opens the choices for a word, and gives the first one that isn't on the page. */
async function otherChoice(word) {
  await page.locator("#result .word", { hasText: word }).click();
  const other = page.locator("#choices [aria-selected=false]:not(.latin)").first();
  return { other, text: await other.innerText() };
}

/** Changes the last word of "nay kaung lar", and gives what the page then says. */
async function correct() {
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  const { other, text } = await otherChoice("လား");
  await other.click();
  const corrected = `နေကောင်း${text}`;
  expect(corrected).not.toBe("နေကောင်းလား");
  await shows(corrected);
  return corrected;
}

// ---- Typing

for (const spelling of ["nay kaung lar", "nekaunglar", "ny kg lr"]) {
  test(`"${spelling}" becomes Burmese`, async () => {
    await type(spelling);
    await shows("နေကောင်းလား");
  });
}

test("the Burmese follows each edit", async () => {
  await type("mingalarpar");
  await shows("မင်္ဂလာပါ");
  await type(". nay kaung lar");
  await shows("မင်္ဂလာပါ. နေကောင်းလား");
  await page.locator("#clear").click();
  await typedIs("");
  await shows("");
  expect(await page.locator("#copy").isDisabled()).toBe(true);
});

// ---- English

test("English words in a message stay in English", async () => {
  await type("ma net phyan meeting shi tal.");
  await shows("မနက်ဖြန် meeting ရှိတယ်.");
  await type(" see you at the office. shop nay tal, don't worry");
  await shows("မနက်ဖြန် meeting ရှိတယ်. see you at the office. ရှုပ်နေတယ်, don't worry");
});

/** Opens the choices for the last word and takes the one with this number. */
async function take(number) {
  await page.keyboard.press("ArrowDown");
  await page.locator("#choices:popover-open").waitFor();
  await page.keyboard.press(String(number));
}

test("2 takes a word to the other language and back", async () => {
  await type("shop");
  await shows("shop");
  await take(2);
  await shows("ရှုပ်");
  await take(2);
  await shows("shop");
  // Also if it was typed as two words.
  await page.locator("#clear").click();
  await type("phone set");
  await shows("ဖုန်းဆက်");
  await take(2);
  await shows("phone set");
});

test("a borrowed word is written the same way everywhere, by one choice", async () => {
  await type("coffee");
  await until(async () => ["coffee", "ကော်ဖီ"].includes(await page.locator("#result").innerText()), true);
  if ((await page.locator("#result").innerText()) === "coffee") await take(2);
  await shows("ကော်ဖီ");
  await page.locator("#clear").click();
  await type("thu coffee thauk nay tal");
  await shows("သူကော်ဖီသောက်နေတယ်");
  await page.locator("#result .word", { hasText: "ကော်ဖီ" }).click();
  await page.locator("#choices .latin", { hasText: "coffee" }).click();
  await shows("သူ coffee သောက်နေတယ်");
  await page.locator("#clear").click();
  await type("coffee");
  await shows("coffee");
  // Undoing the choice, here with everything after it, brings back the one before.
  for (let i = 0; i < 9 && (await page.locator("#result").innerText()) !== "သူကော်ဖီသောက်နေတယ်"; i++) {
    await page.keyboard.press("Control+z");
    await Bun.sleep(150);
  }
  await shows("သူကော်ဖီသောက်နေတယ်");
});

test("words kept in English by an earlier version stay in English", async () => {
  await page.evaluate(() => localStorage.setItem("neoburglish.kept", "email light live page stream zaw"));
  await page.reload();
  await type("thu zaw lar pi");
  await shows("သူ zaw လာပြီ");
  expect(await page.evaluate(() => localStorage.getItem("neoburglish.kept"))).toBe(null);
});

// ---- The intro

const top = (what, tab = page) => tab.locator(what).evaluate((part) => part.getBoundingClientRect().top);
/** The writing starts right under the bar once it has the room of the intro. */
const BAR = 64;

test("the first letter makes room for the writing, and then nothing moves", async () => {
  expect(await top("main")).toBeGreaterThan(BAR);
  await type("n");
  expect(await top("main")).toBe(BAR);
  // The heading is in the bar now, next to the name.
  await until(async () => (await top("h2")) < (await top("h1")) + 10, true);
  await until(() => page.locator("body").evaluate((body) => body.classList.contains("moving")), false);
  const place = await top("#result");
  for (const letter of "ay kaung lar") {
    await type(letter);
    expect(await top("#result")).toBe(place);
  }
  await page.locator("#clear").click();
  expect(await top("main")).toBe(BAR);
});

test("the intro is there until something was copied", async () => {
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  let later = await open();
  expect(await top("main", later)).toBeGreaterThan(BAR);
  await later.close();
  await page.locator("#copy").click();
  await until(() => page.locator("#copy").innerText(), "Copied");
  later = await open();
  expect(await top("main", later)).toBe(BAR);
});

test("the heading stays on one line and in the page", async () => {
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  for (const width of [320, 390, 600, 831, 832, 1280, 1920]) {
    await page.setViewportSize({ width, height: 800 });
    const [lines, over] = await page.locator("h2").evaluate((h2) => {
      const text = document.createRange();
      text.selectNodeContents(h2);
      const { right } = text.getBoundingClientRect();
      return [text.getClientRects().length, right - document.body.clientWidth];
    });
    expect([width, lines]).toEqual([width, 1]);
    expect(over).toBeLessThan(0);
  }
});

// ---- Correcting a word

test("a choice replaces its word and leaves the rest", async () => {
  await correct();
  await typedIs("nay kaung lar");
});

test("a word is corrected from the keyboard", async () => {
  await typeAhead();
  await page.keyboard.press("ArrowDown");
  // The second is the word as typed, in English.
  const text = await page.locator("#choices button").nth(2).innerText();
  await page.keyboard.press("3");
  await shows(`နေကောင်း${text}`);
  // What is typed next goes on after it.
  await type(".");
  await typedIs("nay kaung lar.");
});

test("a word is kept in English", async () => {
  await type("htet");
  await shows("ထက်");
  await page.locator("#result .word").click();
  await page.locator("#choices .latin").click();
  await shows("htet");
});

test("a split typed word can be chosen as a whole, narrowed, or widened", async () => {
  await type("hate");
  await shows("ဟတယ်");
  await page.locator("#result .word", { hasText: "တယ်" }).click();
  await page.locator("#choices:popover-open").waitFor();
  expect(await page.locator("#result .word.picked").allInnerTexts()).toEqual(["ဟ", "တယ်"]);
  // Narrowing drops ဟ so only တယ် is changed.
  await page.locator("#choices .scope button", { hasText: "− ဟ" }).click();
  await until(() => page.locator("#result .word.picked").allInnerTexts().then((w) => w.join("|")), "တယ်");
  await page.locator("#choices [role=option]", { hasText: /^တဲ့$/ }).click();
  await shows("ဟတဲ့");

  // Clicking တဲ့ again re-selects the whole split word so it can become ဟိတ်.
  await page.locator("#result .word", { hasText: "တဲ့" }).click();
  await page.locator("#choices:popover-open").waitFor();
  expect(await page.locator("#result .word.picked").allInnerTexts()).toEqual(["ဟ", "တဲ့"]);
  await page.locator("#choices [role=option]", { hasText: /^ဟိတ်$/ }).click();
  await shows("ဟိတ်");

  // Neighbouring words can also be included explicitly across a space.
  await page.locator("#clear").click();
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  await page.locator("#result .word", { hasText: "လား" }).click();
  await page.locator("#choices:popover-open").waitFor();
  await page.locator("#choices .scope button", { hasText: "+ နေကောင်း" }).click();
  await until(() => page.locator("#result .word.picked").allInnerTexts().then((w) => w.join("|")), "နေကောင်း|လား");
  await page.locator("#choices .scope button", { hasText: "− နေကောင်း" }).click();
  await until(() => page.locator("#result .word.picked").allInnerTexts().then((w) => w.join("|")), "လား");
  await page.keyboard.press("Escape");

  await page.locator("#clear").click();
  await type("phayar");
  await shows("ဖာရာ");
  await page.locator("#result .word", { hasText: "ရာ" }).click();
  await page.locator("#choices:popover-open").waitFor();
  expect(await page.locator("#result .word.picked").allInnerTexts()).toEqual(["ဖာ", "ရာ"]);
  await page.locator("#choices [role=option]", { hasText: /^ဘုရား$/ }).click();
  await shows("ဘုရား");

  // Unspaced words without a merged reading still open one word at a time,
  // and Shift+ArrowLeft/Right widens and narrows from the keyboard.
  await page.locator("#clear").click();
  await type("nekaunglar");
  await shows("နေကောင်းလား");
  await page.locator("#result .word", { hasText: "လား" }).click();
  await page.locator("#choices:popover-open").waitFor();
  expect(await page.locator("#result .word.picked").allInnerTexts()).toEqual(["လား"]);
  await page.keyboard.press("Shift+ArrowLeft");
  await until(() => page.locator("#result .word.picked").allInnerTexts().then((w) => w.join("|")), "နေကောင်း|လား");
  await page.keyboard.press("Shift+ArrowRight");
  await until(() => page.locator("#result .word.picked").allInnerTexts().then((w) => w.join("|")), "လား");
  await page.locator("#choices [role=option]", { hasText: /^လာ$/ }).click();
  await shows("နေကောင်းလာ");

  // More reveals readings beyond the first ones.
  await page.locator("#result .word", { hasText: "လာ" }).click();
  await page.locator("#choices:popover-open").waitFor();
  const initial = await page.locator("#choices [role=option]").count();
  await page.locator("#choices .more").click();
  await until(async () => (await page.locator("#choices [role=option]").count()) > initial, true);
});

// ---- Undo

test("undo takes back typing a word at a time, and redo brings it back", async () => {
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  await page.keyboard.press("Control+z");
  await typedIs("nay kaung ");
  await page.locator("#undo").click();
  await typedIs("nay ");
  await shows("နေ ");
  await page.keyboard.press("Control+Shift+z");
  await page.keyboard.press("Control+y");
  await typedIs("nay kaung lar");
  await shows("နေကောင်းလား");
});

test("undo takes back a correction, and what it taught", async () => {
  const corrected = await correct();
  await page.keyboard.press("Control+z");
  await shows("နေကောင်းလား");
  await typedIs("nay kaung lar");
  await page.keyboard.press("Control+Shift+z");
  await shows(corrected);
  await page.keyboard.press("Control+z");
  await shows("နေကောင်းလား");

  const later = await open();
  await type("nay kaung lar", later);
  await shows("နေကောင်းလား", later);
});

// ---- A look at the keys

const showsKeys = () => page.locator("#keys").evaluate((keys) => keys.matches(":popover-open"));

test("holding Ctrl or ⌘ shows the keys until it is let go", async () => {
  await typeAhead();
  await page.keyboard.down("ControlOrMeta");
  await until(showsKeys, true);
  await page.keyboard.up("ControlOrMeta");
  expect(await showsKeys()).toBe(false);
  await type(".");
  await typedIs("nay kaung lar.");

  // One of them can follow right away.
  await page.keyboard.down("ControlOrMeta");
  await until(showsKeys, true);
  await page.keyboard.press("Enter");
  expect(await showsKeys()).toBe(false);
  await page.keyboard.up("ControlOrMeta");
  await until(clipboard, "နေကောင်းလား.");
});

test("a shortcut in passing doesn't show the keys", async () => {
  await type("nay kaung lar");
  await page.keyboard.press("ControlOrMeta");
  await page.keyboard.down("ControlOrMeta");
  await page.keyboard.press("z");
  await Bun.sleep(600);
  expect(await showsKeys()).toBe(false);
  await page.keyboard.up("ControlOrMeta");
  await typedIs("nay kaung ");
});

test("the menu shows the keys until the next key", async () => {
  await page.locator("#zen").click();
  await page.locator("#more").click();
  await page.locator("#shortcuts").click();
  expect(await showsKeys()).toBe(true);
  expect(await page.locator("#menu").isVisible()).toBe(false);
  await page.keyboard.press("Escape");
  expect(await showsKeys()).toBe(false);
  // That was all it did, and the next one goes to the field.
  expect(await page.locator("body").evaluate((body) => body.classList.contains("zen"))).toBe(true);
  await page.keyboard.press("n");
  await typedIs("n");
});

// ---- Copying

test("the button copies the Burmese, with corrections", async () => {
  const corrected = await correct();
  await page.locator("#copy").click();
  await until(() => page.locator("#copy").innerText(), "Copied");
  expect(await clipboard()).toBe(corrected);
});

test("Ctrl+Enter copies all that was typed, also right after typing", async () => {
  await typeAhead();
  await page.keyboard.press("Control+Enter");
  await until(clipboard, "နေကောင်းလား");
});

/** What is selected of the Burmese, and null if anything else is. */
const selected = () => page.evaluate(() => {
  const selection = getSelection();
  const { startContainer, endContainer } = selection.rangeCount ? selection.getRangeAt(0) : {};
  const all = document.querySelector("#result");
  return all.contains(startContainer) && all.contains(endContainer) ? String(selection) : null;
});

test("Ctrl+A or ⌘A selects the Burmese, and typing replaces it all", async () => {
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  await page.keyboard.press("ControlOrMeta+a");
  expect(await selected()).toBe("နေကောင်းလား");
  await page.keyboard.press("ControlOrMeta+c");
  await until(clipboard, "နေကောင်းလား");
  // An arrow goes to the end, to write on.
  await page.keyboard.press("ArrowRight");
  await type(".");
  await typedIs("nay kaung lar.");
  await shows("နေကောင်းလား.");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("mingalarpar");
  await typedIs("mingalarpar");
  await shows("မင်္ဂလာပါ");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await typedIs("");
});

test("all stays selected when the Burmese is drawn again", async () => {
  await type("nay kaung lar. mingalarpar");
  await shows("နေကောင်းလား. မင်္ဂလာပါ");
  await page.keyboard.press("ControlOrMeta+a");
  await page.locator("#marks").evaluate((marks) => marks.click());
  expect(await selected()).toBe("နေကောင်းလား။ မင်္ဂလာပါ");
});

test("cutting all takes the Burmese, and undo brings it back", async () => {
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+x");
  await typedIs("");
  expect(await clipboard()).toBe("နေကောင်းလား");
  await page.keyboard.press("ControlOrMeta+z");
  await typedIs("nay kaung lar");
});

test("a drag selects only the Burmese, wherever it starts and ends", async () => {
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  await until(() => page.locator("body").evaluate((body) => body.classList.contains("moving")), false);
  const { width, height } = page.viewportSize();
  const field = await page.locator("#typed").boundingBox();
  const copy = await page.locator("#copy").boundingBox();
  const [first, ...rest] = await page.locator("#result .word").evaluateAll((words) =>
    words.map((word) => word.getBoundingClientRect().toJSON()));
  const last = rest.at(-1);
  const middle = first.y + first.height / 2;
  const [start, end, corner] = [[first.left + 1, middle], [last.right - 1, middle], [width - 5, height - 5]];
  const beside = [first.left - 30, middle];
  const drags = {
    "over the words": [start, end],
    "past the end": [start, corner],
    "to Copy": [start, [copy.x + 40, copy.y + 20]],
    "from beside them": [beside, corner],
    "back to before them": [end, beside],
    "up from below": [[width / 2, last.bottom + 100], [5, 5]],
    "down from the bar": [[5, 5], corner],
    "from the start of the field": [[field.x + 1, field.y + 5], corner],
  };
  for (const [name, [from, to]] of Object.entries(drags)) {
    await page.mouse.move(...from);
    await page.mouse.down();
    await page.mouse.move(...to, { steps: 8 });
    await page.mouse.up();
    expect([name, await selected()]).toEqual([name, "နေကောင်းလား"]);
  }

  // A click takes it back, and writing goes on.
  await page.mouse.click(width / 2, last.bottom + 100);
  expect(await selected()).toBe(null);
  await type(".");
  await typedIs("nay kaung lar.");
});

test("a part of the Burmese is copied as text only", async () => {
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  const { x, y, width, height } = await page.locator("#result .word", { hasText: "လား" }).boundingBox();
  await page.mouse.move(x + 1, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width - 1, y + height / 2, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press("ControlOrMeta+c");
  await until(clipboard, "လား");
  const types = await page.evaluate(async () => (await navigator.clipboard.read()).flatMap((item) => item.types));
  expect(types).toEqual(["text/plain"]);
  // It replaces nothing, so writing goes on.
  await page.keyboard.type(".");
  await typedIs("nay kaung lar.");
});

test("selecting all letters and copying takes the Burmese, and a part takes the letters", async () => {
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  await page.locator("#typed").selectText();
  await page.keyboard.press("ControlOrMeta+c");
  await until(clipboard, "နေကောင်းလား");
  await page.locator("#typed").evaluate((field) => field.setSelectionRange(0, 3));
  await page.keyboard.press("ControlOrMeta+c");
  await until(clipboard, "nay");
});

// ---- Phones on their side

// What Safari leaves of the page over its keyboard, which covers it without making it any lower.
const SIDEWAYS = {
  "an unfolded phone": { width: 956, height: 542, seen: 200 },
  "a small phone": { width: 667, height: 331, seen: 118 },
};
for (const [name, { width, height, seen }] of Object.entries(SIDEWAYS)) {
  test(`the keyboard of ${name} on its side covers neither the letters nor the Burmese`, async () => {
    await context.close();
    context = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    await context.addInitScript(() => {
      let left = null;
      Object.defineProperty(visualViewport, "height", { get: () => left ?? innerHeight });
      window.openKeyboard = (seen) => {
        left = seen;
        visualViewport.dispatchEvent(new Event("resize"));
      };
    });
    page = await open();
    await page.locator("main").tap();
    await until(() => page.locator("body").evaluate((body) => body.classList.contains("moving")), false);
    await page.evaluate((seen) => openKeyboard(seen), seen);

    /** Whether all of the last such part is over the keyboard, and not scrolled out of its pane. */
    const inView = (parts) => page.evaluate(([parts, seen]) => {
      const part = [...document.querySelectorAll(parts)].at(-1);
      const pane = part.closest(".pane")?.getBoundingClientRect() ?? { top: 0, bottom: seen };
      const { top, bottom } = part.getBoundingClientRect();
      return top >= pane.top && bottom <= Math.min(pane.bottom, seen);
    }, [parts, seen]);
    await type("bal a chain lal");
    await shows("ဘယ်အချိန်လဲ");
    expect(await inView("#typed")).toBe(true);
    await until(() => inView("#result .word"), true);
    // Also when there is more than fits.
    await type(". a than htwet a tine yite par. ma net phyan meeting shi tal. nay kaung lar");
    const last = page.locator("#result .word").last();
    await until(() => last.innerText(), "လား");
    await until(() => inView("#result .word"), true);

    // The choices are over the keyboard, and don't cover their word.
    await last.tap();
    const choices = page.locator("#choices");
    await choices.waitFor();
    expect(await inView("#choices")).toBe(true);
    const [word, list] = [await last.boundingBox(), await choices.boundingBox()];
    expect(list.x >= word.x + word.width || list.x + list.width <= word.x).toBe(true);
    expect(list.height).toBeGreaterThan(seen / 2);
  });
}

// ---- What is saved

test("a corrected spelling comes first in later visits, until it is forgotten", async () => {
  const corrected = await correct();
  await page.close();
  page = await open();
  await typedIs("");
  await type("nay kaung lar");
  await shows(corrected);

  await page.locator("#more").click();
  await page.locator("#forget").click();
  await until(() => page.locator("#forget").innerText(), "Forgotten\nUndo");
  await page.close();
  page = await open();
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
});

test("a word kept in English stays so in later visits", async () => {
  await type("htet");
  await page.locator("#result .word").click();
  await page.locator("#choices .latin").click();
  await shows("htet");
  await page.close();
  page = await open();
  await type("htet");
  await shows("htet");
});

test("copying teaches how sounds are spelled, and that is saved", async () => {
  const learnt = () => page.evaluate(() => localStorage.getItem("neoburglish.person"));
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  expect(await learnt()).toBe(null);
  await page.locator("#copy").click();
  await until(async () => Boolean(await learnt()), true);
  const first = await learnt();
  await page.reload();
  // The engine opens with what was saved, or the page would remove it.
  await shows("နေကောင်းလား");
  expect(await learnt()).toBe(first);
});

test("a reload keeps the draft and its corrections", async () => {
  const corrected = await correct();
  await page.reload();
  await typedIs("nay kaung lar");
  await shows(corrected);
});

test("without learning, a correction stays in its text only", async () => {
  await page.locator("#more").click();
  await page.locator("#learning").uncheck();
  await page.keyboard.press("Escape");
  const corrected = await correct();
  await page.keyboard.press("Control+z");
  await shows("နေကောင်းလား");
  await page.keyboard.press("Control+Shift+z");
  await shows(corrected);
  await page.reload();
  await shows(corrected);

  await page.close();
  page = await open();
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
});
