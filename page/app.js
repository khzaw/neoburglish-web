const $ = (id) => document.getElementById(id);
const [typed, result, written, choices, sample] = ["typed", "result", "written", "choices", "sample"].map($);
const main = document.querySelector("main");

const STILL = matchMedia("(prefers-reduced-motion: reduce)").matches;
const MAC = /Mac|iP/.test(navigator.platform);

/** Words less likely than this to be right are underlined. */
const UNSURE = 0.6;
const CHOICES = 7;
/** Words to leave in English from the start: read as Burmese, they come out crude. */
const ENGLISH = "email light live page stream";

// ---- The engine, in its own thread

const worker = new Worker("worker.js");
const waiting = new Map();
let jobs = 0;

function ask(job, data) {
  return new Promise((resolve, reject) => {
    waiting.set(++jobs, { resolve, reject });
    worker.postMessage({ id: jobs, job, ...data });
  });
}
worker.onmessage = ({ data: { id, answer, error, loaded } }) => {
  if (loaded) return showLoaded(loaded);
  const { resolve, reject } = waiting.get(id);
  waiting.delete(id);
  if (error) reject(new Error(error));
  else resolve(answer);
};
worker.onerror = () => failed();

// ---- Loading, shown along the line between the two texts

// The browser usually has the files already, and then there's nothing to show.
const slow = setTimeout(() => {
  document.body.classList.add("loading");
  $("status").textContent = "Loading";
}, 400);

function showLoaded(part) {
  const percent = `${Math.floor(part * 100)}%`;
  document.body.style.setProperty("--loaded", percent);
  $("percent").textContent = percent;
}

function loaded(problem = "") {
  clearTimeout(slow);
  document.body.classList.remove("loading");
  $("status").textContent = problem;
  $("retry").hidden = !problem;
}
$("retry").onclick = () => location.reload();

// ---- What the browser remembers. The draft lasts as long as the tab.

function store(kind) {
  const name = (key) => `neoburglish.${key}`;
  const refused = {}; // what the browser won't keep, for as long as the page is open
  return {
    get(key) {
      try { return refused[key] ?? window[kind].getItem(name(key)) ?? ""; } catch { return ""; }
    },
    set(key, value) {
      try {
        if (value) window[kind].setItem(name(key), value);
        else window[kind].removeItem(name(key));
        delete refused[key];
      } catch { refused[key] = value || ""; }
    },
  };
}
const saved = store("localStorage");
const draft = store("sessionStorage");

/**
 * What it has learned: how often each sound was spelled in each way, the words
 * to leave in English, and the words chosen for some letters. All tabs add to
 * these, so they are read again each time and never kept here.
 */
const LEARNT = ["person", "kept", "picks"];

// ---- State

let ready = false;
let before = ""; // the text the chosen words belong to
let chosen = []; // {start, end, text, gap}: words the writer picked
let shown = []; // {start, end, text, words, dressed, node}: the sentences on the page
let learned = new Set();
let visited = []; // {start, end, text}: words in doubt that Tab has been to
let forgotten = null; // what Forget took away, until something new is learned

const letter = (c) => /[a-z]/i.test(c ?? "");
const shift = (words, by) => words.map((w) => ({ ...w, start: w.start + by, end: w.end + by }));
const latin = (word) => /^[\x20-\x7e]/.test(word?.text ?? "");

/** The switches in the menu, and how they are until someone changes them. */
const SWITCHES = { spaces: true, marks: false, digits: false, learning: true };
for (const [id, usual] of Object.entries(SWITCHES)) {
  const other = usual ? "off" : "on";
  $(id).checked = saved.get(id) === other ? !usual : usual;
  $(id).onchange = () => {
    saved.set(id, $(id).checked === usual ? "" : other);
    drawn.clear();
    draw();
  };
}
const on = (id) => $(id).checked;

// ---- What to show for the words

/** Whether a space goes before word `i`. Those around Latin words were typed. */
const spaced = (words, i) => words[i].gap && (on("spaces") || latin(words[i]) || latin(words[i - 1]));

/**
 * A message with the marks and digits that are wanted in it. Each is one
 * character, as before, so positions stay the same.
 */
function dress(message) {
  let dressed = message;
  // Not the dots of "3.5", "foo.com" and "...", nor the comma of "1,000".
  if (on("marks")) dressed = dressed.replace(/(?<!\.)\.(?![.\w])/g, "။").replace(/,(?!\d)/g, "၊");
  // Not the digits of "mp3" and "v2.0".
  if (on("digits")) {
    dressed = dressed.replace(/(?<![a-z][\d.,]*)\d/gi, (d) => String.fromCharCode(0x1040 + Number(d)));
  }
  return dressed;
}

/** What to show for word `i` of a sentence, or for the marks at that place. */
function face({ text, words, dressed }, i) {
  const { start, end, text: own } = words[i];
  if (letter(text[start]) || own !== text.slice(start, end)) return own;
  const next = words[i + 1];
  const english = (w) => letter(text[w.start]) && latin(w);
  // An English sentence keeps its own.
  if (words.some(english) && words.every((w) => english(w) || !letter(text[w.start]))) return own;
  // So does the 3 of "3pm".
  const same = next && english(next) ? own.match(/\d*$/)[0].length : 0;
  return dressed.slice(start, end - same) + text.slice(end - same, end);
}

/** Words as one text, with `say` giving that of each. */
const join = (words, say) => words.map((_, i) => (spaced(words, i) ? " " : "") + say(i)).join("");

// ---- Keeping track of the text

function sentences(message) {
  const found = [];
  for (const part of message.matchAll(/[^.?!။\n]*[.?!။\n]+|[^.?!။\n]+$/g)) {
    found.push({ start: part.index, end: part.index + part[0].length, text: part[0] });
  }
  return found;
}

/** Keeps the chosen and visited words that an edit didn't touch. */
function carryOver(old, now) {
  let front = 0;
  while (front < old.length && old[front] === now[front]) front++;
  let back = 0;
  const most = Math.min(old.length, now.length) - front;
  while (back < most && old[old.length - 1 - back] === now[now.length - 1 - back]) back++;
  const moved = now.length - old.length;
  const carry = (words) => words.flatMap((word) => {
    const by = word.end <= front ? 0 : word.start >= old.length - back ? moved : null;
    if (by === null) return [];
    const same = letter(old[word.start - 1]) === letter(now[word.start + by - 1])
      && letter(old[word.end]) === letter(now[word.end + by]);
    return same ? shift([word], by) : [];
  });
  [chosen, visited] = [carry(chosen), carry(visited)];
}

/**
 * What is settled in a sentence before it is read: the chosen words in it, and
 * the words its writer has kept in English before.
 */
function settled({ start, end, text }) {
  const kept = readKept();
  const picks = shift(chosen.filter((w) => w.start >= start && w.end <= end), -start);
  const english = [...text.matchAll(/[a-z]+/gi)]
    .map((found) => ({ start: found.index, end: found.index + found[0].length, text: found[0] }))
    .filter((w) => kept.has(w.text.toLowerCase()))
    .filter((w) => picks.every((pick) => pick.end <= w.start || pick.start >= w.end));
  return [...picks, ...english];
}

const readKept = () => new Set((saved.get("kept") || ENGLISH).split(" "));

/** Remembers whether to leave a word in English, here and in later messages. */
function keep(word, inEnglish) {
  const kept = readKept();
  if (inEnglish === kept.has(word)) return;
  if (inEnglish) kept.add(word);
  else kept.delete(word);
  // With nothing saved, the usual ones would be back.
  saved.set("kept", [...kept].join(" ") || " ");
  forgotten = null;
  showForget();
}

/** Words chosen before that are kept. Older ones are dropped. */
const PICKS = 2000;

/** By "<word before>\t<letters>", the word chosen for them there. */
function readPicks() {
  const lines = saved.get("picks").split("\n").filter(Boolean);
  return new Map(lines.map((line) => {
    const at = line.lastIndexOf("\t");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}

/** What choosing `words` in a sentence says about the letters typed for them. */
function picksFrom({ start: from, text, words: old }, words) {
  const [start, end] = [words[0].start, words.at(-1).end];
  const now = [...old.filter((w) => w.end <= start), ...words, ...old.filter((w) => w.start >= end)];
  const burmese = (w) => w && letter(text[w.start]) && !latin(w);
  // A chosen word right after these has a new word before it.
  const known = (w) => chosen.some((c) => c.start === w.start + from && c.end === w.end + from);
  return now.flatMap((w, i) => {
    const before = now[i - 1];
    const counts = words.includes(w) || (words.includes(before) && known(w));
    if (!counts || !burmese(w)) return [];
    const letters = text.slice(w.start, w.end).toLowerCase().replace(/[^a-z]/g, "");
    return [[`${burmese(before) ? before.text : ""}\t${letters}`, w.text]];
  });
}

/** Remembers words chosen for some letters, or forgets those without a word. */
function pick(changes) {
  if (!changes.length) return;
  const picks = readPicks();
  for (const [key, word] of changes) {
    picks.delete(key);
    if (word) picks.set(key, word);
  }
  for (const key of [...picks.keys()].slice(0, -PICKS)) picks.delete(key);
  saved.set("picks", [...picks].map((entry) => entry.join("\t")).join("\n"));
  // If this fails, so does the next reading, and that starts the engine again.
  ask("prefer", { picks: saved.get("picks") }).catch(() => {});
  forgotten = null;
  showForget();
}

const saveDraft = () => draft.set("draft", before && JSON.stringify({ message: before, chosen }));

// ---- Reading

let reading = null; // resolves once the page shows what is typed
let again = false;

/** Reads what is typed now. While that runs, only the latest text waits. */
function update() {
  if (!ready) return;
  again = true;
  reading ??= readAll().finally(() => (reading = null));
}

async function readAll() {
  while (again) {
    again = false;
    const message = typed.value;
    const parts = sentences(message);
    const asked = parts.map((part) => ({ text: part.text, fixed: settled(part) }));
    try {
      const answers = await ask("best", { parts: asked });
      again ||= answers.some((answer) => !answer.done);
      if (!typed.value.trim()) continue;
      shown = parts.map((part, i) => ({ ...part, words: whole(part, answers[i]) }));
      draw();
    } catch (error) {
      console.error(error);
      chosen = [];
      again = await restart();
    }
  }
}

/**
 * The words of an answer. What it hasn't come to yet stays as it was on the
 * page, or a long text would shrink and grow back each time it is read again.
 */
function whole({ start, text }, { words, done }) {
  const old = !done && (shown.find((s) => s.text === text) ?? shown.find((s) => s.start === start));
  if (!old) return words;
  const at = words.at(-1)?.end ?? 0;
  const by = text.length - old.text.length;
  const rest = old.words.flatMap((w) => {
    if (text.startsWith(old.text.slice(0, w.end))) return [w];
    return text.slice(Math.max(0, w.start + by)) === old.text.slice(w.start) ? shift([w], by) : [];
  });
  return words.concat(rest.filter((w) => w.start >= at));
}

const openEngine = () => ask("open", { person: saved.get("person"), picks: saved.get("picks") });

let restarts = 0;
async function restart() {
  if (++restarts > 3) return failed();
  return openEngine().then(() => true, failed);
}

function failed() {
  ready = false;
  $("copy").disabled = $("share").disabled = true;
  loaded("Couldn’t load.");
  return false;
}

// ---- Drawing

function make(tag, className, content = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.append(content);
  return node;
}

function drawSentence(sentence) {
  const { text: source, words } = sentence;
  const node = make("span", "sentence");
  words.forEach((word, i) => {
    if (spaced(words, i)) node.append(" ");
    if (!letter(source[word.start])) {
      // A full stop stays on the line of the word before it.
      const marks = face(sentence, i);
      const [mark] = marks.match(/^\S*/);
      const last = node.lastChild;
      if (last && mark) {
        const both = make("span", "together");
        last.replaceWith(both);
        both.append(last, make("span", "", mark));
      }
      node.append(make("span", "", last ? marks.slice(mark.length) : marks));
      return;
    }
    const span = make("span", word.sure < UNSURE ? "word unsure" : "word", word.text);
    span.role = "button";
    span.tabIndex = -1;
    span.dataset.word = i;
    node.append(span);
  });
  return node;
}

let drawn = new Map(); // sentences already on the page, by what they say

function draw() {
  const old = drawn;
  drawn = new Map();
  const dressed = dress(shown.map((s) => s.text).join(""));
  for (const sentence of shown) {
    sentence.dressed = dressed.slice(sentence.start, sentence.end);
    const key = JSON.stringify([sentence.text, sentence.words, sentence.dressed]);
    sentence.node = old.get(key)?.pop() ?? drawSentence(sentence);
    drawn.set(key, [...(drawn.get(key) ?? []), sentence.node]);
  }
  result.replaceChildren(...shown.map((s) => s.node));
  $("copy").disabled = $("share").disabled = !shown.length;
  saveDraft();
  if (!saved.get("tapped") && result.querySelector(".word")) $("hint").hidden = false;
  // A word can go to the next line and back while it is typed. The line stays.
  result.style.minHeight = `${result.offsetHeight}px`;
  follow();
}

const letGo = () => (result.style.minHeight = "");

const sentenceAt = (at) => shown.find((s) => at <= s.end) ?? shown.at(-1);

function toEnd() {
  for (const pane of [$("writing"), written]) pane.scrollTop = before ? pane.scrollHeight : 0;
}

let resting = null; // where the caret was when a word was tapped

/** Keeps the sentence being typed in view until a word is tapped. */
function follow() {
  if (document.activeElement !== typed) return;
  if (typed.selectionStart === resting) return;
  resting = null;
  if (typed.selectionStart === typed.value.length) {
    toEnd();
  } else {
    sentenceAt(typed.selectionStart)?.node.scrollIntoView({ block: "nearest" });
  }
}
document.addEventListener("selectionchange", follow);
typed.addEventListener("focus", follow);

// ---- Choices for a word, in a dropdown under it

let picked = null; // {span, sentence, index}
let closed = { at: 0 };

async function openChoices(span) {
  const sentence = shown.find((s) => s.node.contains(span));
  if (!sentence) return;
  const index = Number(span.dataset.word);
  const { words, text: source } = sentence;
  const word = words[index];
  // Only the words next to it bear on it, so only those are read with it.
  const near = [words[index - 1], words[index + 1]].filter(Boolean);
  const from = near[0]?.start < word.start ? near[0].start : 0;
  const to = near.at(-1)?.end > word.end ? near.at(-1).end : source.length;
  const now = (picked = { span, sentence, index });
  resting = typed.selectionStart;
  const readings = await ask("choices", {
    text: source.slice(from, to),
    fixed: shift(near.filter((w) => letter(source[w.start])), -from),
    limit: CHOICES,
  }).catch(() => []);
  if (picked !== now || !span.isConnected) return;

  // The whole word as typed, for English in a Burmese message.
  let [start, end] = [word.start, word.end];
  while (letter(source[start - 1])) start--;
  while (letter(source[end])) end++;
  const asTyped = source.slice(start, end);

  choices.replaceChildren();
  const seen = new Set();
  const add = (option, latin) => {
    const label = join(option, (i) => option[i].text).trim();
    if (!label || seen.has(label)) return;
    seen.add(label);
    const row = make("button", latin ? "row latin" : "row", label);
    row.type = "button";
    row.role = "option";
    if (!latin) row.lang = "my";
    row.ariaSelected = String(label === word.text);
    row.onclick = () => choose(sentence, option, asTyped.toLowerCase());
    choices.append(row);
  };
  add([word], letter(word.text[0]));
  if (!asTyped.includes(" ")) add([{ start, end, text: asTyped, gap: false }], true);
  for (const reading of readings) {
    const option = shift(reading, from).filter((w) => w.start >= word.start && w.end <= word.end);
    if (option.length && !letter(option[0].text[0])) add(option, false);
  }

  span.classList.add("picked");
  // After a touch the keys go to the text, so there the numbers would do nothing.
  choices.classList.toggle("numbered", !touched);
  if (!choices.matches(":popover-open")) choices.showPopover();
  place();
  if (!touched) choices.querySelector("[aria-selected=true]")?.focus({ preventScroll: true });
  saved.set("tapped", "yes");
  // Its room stays for this visit, so that nothing moves under the dropdown.
  $("hint").classList.add("seen");
}

/** Puts the dropdown under its word, or above it if there's no room. */
function place() {
  if (!picked) return;
  const gap = 8;
  const word = picked.span.getBoundingClientRect();
  const { offsetTop: top, height } = window.visualViewport ?? { offsetTop: 0, height: innerHeight };
  choices.style.maxHeight = "none";
  const { width, height: wanted } = choices.getBoundingClientRect();
  const below = top + height - word.bottom - 2 * gap;
  const above = word.top - top - 2 * gap;
  const up = below < Math.min(wanted, 190) && above > below;
  const tall = Math.min(wanted, up ? above : below);
  choices.style.maxHeight = `${tall}px`;
  choices.style.top = `${up ? word.top - gap - tall : word.bottom + gap}px`;
  choices.style.left = `${Math.max(gap, Math.min(word.left - 17, innerWidth - width - gap))}px`;
}

choices.addEventListener("beforetoggle", ({ newState }) => {
  if (newState !== "closed" || !picked) return;
  picked.span.classList.remove("picked");
  closed = { span: picked.span, at: performance.now() };
  picked = null;
});

result.addEventListener("click", ({ target }) => {
  const span = target.closest(".word");
  if (!span || !getSelection().isCollapsed) return;
  // The same tap has just closed this word's choices.
  if (span === closed.span && performance.now() - closed.at < 400) return;
  openChoices(span);
});
written.addEventListener("scroll", () => {
  place();
  // On the sheet, a line shows that there is more above.
  document.body.classList.toggle("scrolled", written.scrollTop > 4);
});

// On a phone, moving the focus would open or close the keyboard. So a tap on a
// word, a choice or a button leaves the focus where it is.
let touched = matchMedia("(pointer: coarse)").matches;
let closing = false; // whether this tap is only to close a dropdown
addEventListener("pointerdown", ({ pointerType }) => {
  touched = pointerType === "touch";
  closing = touched && Boolean(document.querySelector(":popover-open"));
}, true);
addEventListener("mousedown", (event) => {
  if (touched && event.target.closest(".word, button")) event.preventDefault();
});

/**
 * Fixes these words of a sentence, which were typed as `typedAs`. The words
 * around them are read again.
 */
function choose(sentence, words, typedAs) {
  const learnt = on("learning") ? picksFrom(sentence, words) : [];
  remember(typedAs, undefined, learnt);
  const picks = shift(words, sentence.start);
  chosen = chosen
    .filter((old) => picks.every((w) => old.end <= w.start || old.start >= w.end))
    .concat(picks.map(({ start, end, text, gap }) => ({ start, end, text, gap })));
  if (on("learning")) keep(typedAs, latin(words[0]));
  pick(learnt);
  choices.hidePopover();
  if (!touched) typed.focus({ preventScroll: true });
  // It shows at once. Reading the words around it again takes longer.
  const others = sentence.words.filter((old) => words.every((w) => old.end <= w.start || old.start >= w.end));
  const now = { ...sentence, words: [...others, ...words].sort((a, b) => a.start - b.start) };
  shown = shown.map((s) => (s === sentence ? now : s));
  draw();
  update();
}

// ---- Keys: down opens the choices, a number takes one, left and right go from
// word to word, and Tab goes to the words in doubt

let opening = null; // resolves once the choices that a key asked for are open

/** Opens choices with `open`, unless some are already on their way. */
function bring(open) {
  touched = false;
  opening ??= open().finally(() => (opening = null));
}

/** Resolves once the page shows what is typed, to whether its writer is still there. */
async function caughtUp() {
  const message = typed.value;
  await reading;
  return typed.value === message && document.activeElement === typed;
}

function goTo(span) {
  span.scrollIntoView({ block: "nearest" });
  return openChoices(span);
}

/** Opens the choices for the word before the caret. */
async function openLast() {
  const at = typed.selectionStart;
  if (!(await caughtUp())) return;
  const sentence = sentenceAt(at);
  const words = sentence ? [...sentence.node.querySelectorAll(".word")] : [];
  const span = words.findLast((w) => sentence.start + sentence.words[w.dataset.word].start < at);
  if (span) await openChoices(span);
}

/**
 * Opens the choices for the next word in doubt after `from`, or the one before
 * it. After the last come those it hasn't been to: a choice can put the words
 * around it in doubt. All of them are between the field and Copy, as Tab goes.
 */
async function openUnsure(from, back) {
  const places = shown.flatMap(({ start, node, words }) =>
    [...node.querySelectorAll(".unsure")].map((span) => ({ span, ...shift([words[span.dataset.word]], start)[0] })));
  const isNew = (w) => !visited.some((old) => old.start === w.start && old.text === w.text);
  const next = back
    ? places.findLast((w) => w.start < from)
    : places.find((w) => w.start > from) ?? places.find(isNew);
  if (!next) {
    visited = [];
    return (back ? typed : $("copy")).focus();
  }
  const { span, start, end, text } = next;
  visited.push({ start, end, text });
  await goTo(span);
}

/** The number on a key. If the key gives something else, such as ၁ or a French &, its place counts. */
function numberOn({ key, code, ctrlKey, metaKey, altKey }) {
  if (ctrlKey || metaKey || altKey) return;
  return (key.match(/^[1-9]$/) ?? code.match(/(?<=^Digit)[1-9]$/))?.[0];
}

function take(number) {
  if (choices.matches(":popover-open")) choices.children[number - 1]?.click();
}

const isTab = ({ key, ctrlKey, metaKey, altKey }) => key === "Tab" && !(ctrlKey || metaKey || altKey);

typed.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  // A fast typist is ahead of the dropdown.
  const number = opening && numberOn(event);
  if (number) {
    event.preventDefault();
    opening.then(() => take(number));
    return;
  }
  if (isTab(event) && !event.shiftKey) {
    // Without words in doubt it goes where it always does.
    if (!opening && !reading && !result.querySelector(".unsure")) return;
    bring(async () => (await caughtUp()) && openUnsure());
  } else if (event.key === "ArrowDown" && (event.altKey || typed.selectionStart === typed.value.length)) {
    bring(openLast);
  } else return;
  event.preventDefault();
});

choices.addEventListener("keydown", (event) => {
  const row = document.activeElement;
  const number = numberOn(event);
  if (number) take(number);
  else if (event.key === "ArrowDown") row.nextElementSibling?.focus();
  else if (event.key === "ArrowUp") row.previousElementSibling?.focus();
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const words = [...result.querySelectorAll(".word")];
    const next = words[words.indexOf(picked?.span) + (event.key === "ArrowLeft" ? -1 : 1)];
    if (next) {
      choices.hidePopover();
      bring(() => goTo(next));
    }
  } else if (isTab(event) && picked) {
    const from = picked.sentence.start + picked.sentence.words[picked.index].start;
    choices.hidePopover();
    bring(() => openUnsure(from, event.shiftKey));
  } else if (event.key === "Escape") {
    choices.hidePopover();
    typed.focus();
  } else return;
  event.preventDefault();
});

// ---- A look at all the keys, for as long as ⌘ or Ctrl is held

document.body.classList.toggle("mac", MAC);
const keys = $("keys");
let held;

function look(on) {
  clearTimeout(held);
  if (on === keys.matches(":popover-open")) return;
  if (document.activeElement === keys) typed.focus({ preventScroll: true });
  keys.togglePopover(on);
}

addEventListener("keydown", (event) => {
  const { key, altKey, shiftKey, repeat } = event;
  if (key === (MAC ? "Meta" : "Control")) {
    // An iPad shows its own.
    if (repeat || altKey || shiftKey || matchMedia("(pointer: coarse)").matches) return;
    clearTimeout(held);
    held = setTimeout(look, 400, true);
    return;
  }
  // These can be on the way to one of the keys shown.
  if (["Shift", "Alt"].includes(key)) return clearTimeout(held);
  if (key === "Escape" && keys.matches(":popover-open")) event.preventDefault();
  look(false);
}, true);
addEventListener("keyup", ({ key }) => {
  if (key === (MAC ? "Meta" : "Control")) look(false);
});
addEventListener("blur", () => look(false));
for (const type of ["pointerdown", "wheel"]) addEventListener(type, () => clearTimeout(held), { passive: true });

// From the menu it stays until the next key or click.
$("shortcuts").onclick = () => {
  $("menu").hidePopover();
  look(true);
  keys.focus();
};
keys.onclick = () => look(false);

// ---- Undo. The browser's own knows only typing, so the page has one for everything.

let past = []; // what each step changed from
let future = []; // what was undone
let joins = null; // {kind, at}: the typing that more of the same is one step with

const snapshot = (word, at = typed.selectionStart, changes = []) => ({
  message: before,
  chosen,
  at,
  word,
  inEnglish: readKept().has(word),
  picks: changes.map(([key]) => [key, readPicks().get(key)]),
});

/**
 * Call before a change. `word` is one that `keep` may be about to change, and
 * `changes` are for `pick`.
 */
function remember(word, at, changes) {
  turn++;
  endDemo();
  past = [...past.slice(-499), snapshot(word, at, changes)];
  future = [];
  joins = null;
}

function step(from, to) {
  const last = from.pop();
  if (!last) return;
  turn++;
  to.push(snapshot(last.word, undefined, last.picks));
  joins = null;
  if (last.word) keep(last.word, last.inEnglish);
  pick(last.picks);
  write(last.message, last.chosen);
  typed.setSelectionRange(last.at, last.at);
}
const undo = () => step(past, future);
const redo = () => step(future, past);

addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return;
  const key = event.key.toLowerCase();
  if (key === "z") event.shiftKey ? redo() : undo();
  else if (key === "y" && event.ctrlKey) redo();
  else return;
  event.preventDefault();
});
$("undo").onclick = () => {
  undo();
  if (!touched) typed.focus();
};

// ---- Typing

let caret = 0; // where it was before this edit
typed.addEventListener("beforeinput", (event) => {
  caret = typed.selectionStart;
  // From a menu, or a shake of the phone.
  const own = { historyUndo: undo, historyRedo: redo }[event.inputType];
  if (!own) return;
  event.preventDefault();
  own();
});

/** Each word typed is one step to undo, and so is each run of deleting. */
typed.addEventListener("input", ({ inputType }) => {
  const at = typed.selectionStart;
  const kind = inputType?.match(/^(insert(?=Text|Comp|Line)|delete(?!By))/)?.[0];
  const newWord = kind === "insert" && /(^|\s)\S$/.test(typed.value.slice(0, at));
  if (!kind || newWord || joins?.kind !== kind || joins.at !== caret) remember("", caret);
  joins = { kind, at };
  resting = null;
  changed();
  // The word being typed isn't in doubt until its writer stops.
  result.classList.add("typing");
  clearTimeout(pause);
  pause = setTimeout(() => result.classList.remove("typing"), 700);
  if (before.trim()) raise();
});
let pause;

function changed() {
  const message = typed.value;
  carryOver(before, message);
  if (message.length <= before.length) letGo();
  before = message;
  saveDraft();
  const empty = !message.trim();
  document.body.classList.toggle("empty", empty);
  sample.textContent = message ? `${message} ` : SAMPLE[0];
  sample.style.visibility = message ? "hidden" : "";
  $("undo").hidden = !past.length;
  if (choices.matches(":popover-open")) choices.hidePopover();
  follow();
  if (empty) {
    shown = [];
    learned.clear();
    draw();
    if (ready) ask("startAfresh");
  }
  update();
}

function write(message, words = []) {
  typed.value = message;
  chosen = words;
  before = message;
  changed();
}

$("clear").onclick = () => {
  remember();
  write("");
  if (zen || !touched) typed.focus();
};

// ---- What types itself: the examples, and for a newcomer a sample in the empty field

const SAMPLE = [sample.textContent, result.dataset.sample];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isDemo = () => document.body.classList.contains("demo");
let turn = 0; // goes up when what is typing itself has to stop

/** Types a text letter by letter with `show`. Resolves to whether it got to the end. */
async function typeOut(text, pace, show) {
  const mine = ++turn;
  for (let i = STILL ? text.length : 1; i <= text.length; i++) {
    await show(text.slice(0, i));
    await wait(pace * (text[i - 1] === " " ? 2 : 0.75 + Math.random() / 2));
    if (mine !== turn) return false;
  }
  return true;
}

function endDemo() {
  if (!isDemo()) return;
  turn++;
  document.body.classList.remove("demo");
  [sample.textContent, result.dataset.sample] = SAMPLE;
}
main.addEventListener("pointerdown", endDemo);

async function showSample(text) {
  const [{ words }] = await ask("best", { parts: [{ text, fixed: [] }] });
  if (!isDemo()) return;
  sample.textContent = text;
  result.dataset.sample = join(words, (i) => words[i].text);
}

async function playDemo() {
  for (const line of ["nay kaung lar", "coffee thauk ya aung", SAMPLE[0]]) {
    await wait(2000);
    for (let old = sample.textContent; isDemo() && (old = old.slice(0, -2)); ) {
      await showSample(old);
      await wait(16);
    }
    if (!isDemo() || !(await typeOut(line, 78, showSample))) return;
  }
}

for (const example of document.querySelectorAll(".try")) {
  example.onclick = () => {
    remember();
    if (!touched) typed.focus({ preventScroll: true });
    typeOut(example.textContent, 34, write);
  };
}

// ---- The sheet: it rises over the intro for the writing, and in Zen over the whole page

let zen = false;
let tall = false;
let moves = [];
const parts = [...document.querySelectorAll("header > *, #intro > *, main > :not(hr)")];

function sheetTop() {
  const { top, transform } = getComputedStyle(main, "::before");
  return main.getBoundingClientRect().top + parseFloat(top) + new DOMMatrix(transform).m42;
}

/** Where the parts are on the screen. A pane goes by its text, and is `whole` if that is one line. */
const places = () => parts.map((part) => {
  const box = part.getBoundingClientRect();
  const text = part.querySelector("#sample, #result") ?? part;
  const { left, top } = text.getBoundingClientRect();
  const { color, fontSize } = getComputedStyle(text);
  const size = parseFloat(fontSize);
  return {
    left,
    top,
    color,
    size: size * box.width / part.offsetWidth,
    origin: `${left - box.left}px ${top - box.top}px`,
    whole: box.width > 0 && (text === part || text.offsetHeight < 2.5 * size),
  };
});

function setZen(on, duration = STILL ? 0 : 560) {
  if (on === zen) return;
  zen = on;
  endDemo();
  if (choices.matches(":popover-open")) choices.hidePopover();
  $("zen").ariaLabel = on ? "Exit Zen" : "Zen";
  $("zen").querySelector("span").textContent = on ? "Exit" : "Zen";
  for (const bar of document.querySelectorAll("[data-zen]")) {
    [bar.content, bar.dataset.zen] = [bar.dataset.zen, bar.content];
  }

  moveSheet(duration, () => {
    document.body.classList.toggle("zen", on);
    scrollTo(0, 0);
    // Before anything moves, so that a phone sees the field where it will be.
    if (on || !touched) typed.focus({ preventScroll: true });
    else typed.blur();
    toEnd();
  });
}

/**
 * Raises the sheet over the intro. That is at the first letter, before there is
 * anything to read, and it stays up, so that nothing moves during the writing.
 */
function raise(duration = STILL ? 0 : 400) {
  if (tall) return;
  tall = true;
  const change = () => document.body.classList.add("tall");
  zen ? change() : moveSheet(duration, change);
}

/** Changes the page at once. Then everything moves there from where it was. */
function moveSheet(duration, change) {
  const [oldTop, old] = [sheetTop(), places()];
  for (const move of moves) move.cancel();
  const { classList } = document.body;
  letGo();
  change();
  document.querySelector("#intro p").inert = zen || tall;
  classList.add("moving");
  follow();

  const slide = `translateY(${oldTop - sheetTop()}px)`;
  const move = (part, from, pseudoElement) =>
    part.animate([from, {}], { duration, easing: "cubic-bezier(.32, .72, .1, 1)", pseudoElement });
  moves = [
    move(main, { transform: slide }, "::before"),
    move(document.querySelector("hr"), { opacity: 0 }),
    ...places().map((now, i) => {
      const was = old[i];
      // More than a line breaks at other places in another size, so it comes in with the sheet.
      if (was.size !== now.size && !(was.whole && now.whole)) return move(parts[i], { opacity: 0, transform: slide });
      parts[i].style.transformOrigin = now.origin;
      return move(parts[i], {
        ...(was.color !== now.color && { color: was.color }),
        transform: `translate(${was.left - now.left}px, ${was.top - now.top}px) scale(${was.size / now.size})`,
      });
    }),
  ];
  moves[0].onfinish = () => {
    classList.remove("moving");
    place();
  };
}

function toggleZen() {
  setZen(!zen);
  saved.set("zen", zen && "yes");
}
$("zen").onclick = toggleZen;
addEventListener("keydown", (event) => {
  // The first Escape is for an open dropdown.
  if (event.key !== "Escape" || !zen || event.defaultPrevented || event.isComposing) return;
  if (!document.querySelector(":popover-open")) toggleZen();
});

// A tap anywhere on the sheet is to write. A phone's keyboard takes half the
// page, so there the writing gets the rest.
main.addEventListener("click", ({ target }) => {
  if (closing || target.closest("button, .word") || !getSelection().isCollapsed) return;
  if (zen && !target.closest("#writing")) return;
  if (touched) setZen(true);
  typed.focus();
});

// The keyboard of a phone covers the page, so the page ends where it starts.
window.visualViewport?.addEventListener("resize", () => {
  if (visualViewport.scale === 1) document.body.style.height = `${visualViewport.height}px`;
  letGo();
  follow();
  place();
});

// ---- Copying and sharing, and learning from what was taken

const wholeText = () => shown.map((s) => join(s.words, (i) => face(s, i))).join("");

/** The Burmese on the page, once it is all there. */
async function finished() {
  await reading;
  return wholeText();
}

async function copy() {
  if (!typed.value.trim() || !(reading || shown.length)) return;
  const message = finished();
  try {
    // Safari allows this only right at the click or key, so the text comes later.
    const text = message.then((said) => new Blob([said], { type: "text/plain" }));
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
  } catch {
    await message;
    getSelection().selectAllChildren(result);
    if (!document.execCommand("copy")) return;
    getSelection().removeAllRanges();
  }
  copied();
}
$("copy").onclick = copy;
$("copy").title = MAC ? "⌘ Return" : "Ctrl+Enter";

let copiedAt;
function copied() {
  $("copy").textContent = "Copied";
  clearTimeout(copiedAt);
  copiedAt = setTimeout(() => ($("copy").textContent = "Copy"), 1500);
  learn();
}

/** Whether everything is selected, in the field or in the Burmese. */
function allSelected() {
  const bare = (text) => text.replace(/\s/g, "");
  const { selectionStart, selectionEnd, value } = typed;
  if (document.activeElement === typed && selectionEnd > selectionStart) {
    return bare(value) === bare(value.slice(selectionStart, selectionEnd));
  }
  const selected = bare(String(getSelection()));
  return selected && selected === bare(result.textContent);
}

// To select all and copy is to take the Burmese, also from the field. A part
// of what was typed is copied as it is.
addEventListener("copy", (event) => {
  if (!typed.value.trim() || !(reading || shown.length) || !allSelected()) return;
  event.preventDefault();
  if (reading) return copy();
  event.clipboardData.setData("text/plain", wholeText());
  copied();
});

addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing) return;
  if (event.target.closest("#menu")) return;
  const all = event.key.toLowerCase() === "a" && event.target !== typed && shown.length;
  if (!all && event.key !== "Enter") return;
  event.preventDefault();
  if (event.repeat) return;
  // This can take the focus back to the field.
  if (choices.matches(":popover-open")) choices.hidePopover();
  if (!all) copy();
  else if (document.activeElement === typed) typed.select();
  else getSelection().selectAllChildren(result);
});

// On a phone, straight to the app it's meant for.
$("share").hidden = !navigator.share || !matchMedia("(pointer: coarse)").matches;
$("share").onclick = async () => {
  try {
    await navigator.share({ text: await finished() });
  } catch { return; /* Closed without sharing. */ }
  learn();
};

async function learn() {
  saved.set("welcomed", "yes");
  if (!on("learning")) return;
  const key = (s) => [s.text, ...s.words.map((w) => w.text)].join("\n");
  const fresh = shown.filter((s) => !learned.has(key(s)));
  for (const s of fresh) learned.add(key(s));
  const words = fresh.flatMap((s) => shift(s.words.filter((w) => letter(s.text[w.start])), s.start));
  if (!words.length) return;
  const message = { text: typed.value, words };
  let person, more;
  do {
    person = saved.get("person");
    more = await ask("learn", { person, ...message });
    // This takes a moment. If another tab has saved meanwhile, start again from that.
  } while (saved.get("person") !== person);
  saved.set("person", more);
  forgotten = null;
  showForget();
}

// What another tab learns or forgets, this one does too.
addEventListener("storage", ({ key }) => {
  const own = key?.replace("neoburglish.", ""); // none if everything was cleared
  if (own && !LEARNT.includes(own)) return;
  forgotten = null;
  showForget();
  ask("adopt", { person: saved.get("person") }).catch(() => {});
  if (own === "person") return;
  ask("prefer", { picks: saved.get("picks") }).catch(() => {});
  update();
});

function showForget() {
  $("forget").hidden = !forgotten && !LEARNT.some(saved.get);
  $("forget").replaceChildren(...(forgotten ? ["Forgotten", make("b", "", "Undo")] : ["Forget my spelling"]));
}
showForget();

$("forget").onclick = async () => {
  const back = forgotten;
  forgotten = back ? null
    : { person: saved.get("person"), kept: saved.get("kept"), picks: saved.get("picks") };
  saved.set("person", back?.person);
  saved.set("kept", back?.kept);
  saved.set("picks", back?.picks);
  learned.clear();
  showForget();
  await openEngine();
  update();
};

// ---- Start

try {
  const { message, chosen: words } = JSON.parse(draft.get("draft"));
  write(message, words);
} catch { /* No draft. */ }

// The intro is for newcomers too.
if (before.trim() || saved.get("welcomed")) raise(0);
if (saved.get("zen")) setZen(true, 0);
else {
  // The demo is for those who haven't copied or shared anything yet.
  document.body.classList.toggle("demo", !before && !saved.get("welcomed"));
  if (!touched) typed.focus();
}

openEngine()
  .catch(async () => {
    // What was saved may be damaged. It only goes if the engine opens without it.
    await ask("open", { person: "", picks: saved.get("picks") });
    saved.set("person", "");
  })
  .then(() => {
    ready = true;
    loaded();
    update();
    if (isDemo() && !STILL) playDemo();
  }, failed)
  .then(keepOffline);

/** Keeps the files for use offline, now that they are here. */
async function keepOffline() {
  try {
    const site = await navigator.serviceWorker.register("sw.js");
    // This page has all its files, so a new version can take over for the next.
    const takeOver = () => site.waiting?.postMessage("");
    takeOver();
    site.addEventListener("updatefound", () => site.installing?.addEventListener("statechange", takeOver));
  } catch { /* The page still works with a connection. */ }
}
