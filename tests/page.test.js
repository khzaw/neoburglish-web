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

test("selecting all and copying takes the Burmese, and a part takes the letters", async () => {
  await type("nay kaung lar");
  await shows("နေကောင်းလား");
  await page.locator("#typed").selectText();
  await page.keyboard.press("Control+c");
  await until(clipboard, "နေကောင်းလား");
  await page.locator("#typed").evaluate((field) => field.setSelectionRange(0, 3));
  await page.keyboard.press("Control+c");
  await until(clipboard, "nay");
});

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
