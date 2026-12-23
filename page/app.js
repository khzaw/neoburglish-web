const $ = (id) => document.getElementById(id);
const [typed, result, written, choices] = ["typed", "result", "written", "choices"].map($);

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
  return {
    get(key) {
      try { return window[kind].getItem(name(key)) ?? ""; } catch { return ""; }
    },
    set(key, value) {
      try {
        if (value) window[kind].setItem(name(key), value);
        else window[kind].removeItem(name(key));
      } catch { /* Nothing is kept, and the page still works. */ }
    },
  };
}
const saved = store("localStorage");
const draft = store("sessionStorage");

// ---- State

let ready = false;
let before = ""; // the text the chosen words belong to
let chosen = []; // {start, end, text, gap}: words the writer picked
let shown = []; // {start, end, text, words, dressed, node}: the sentences on the page
let learned = new Set();
let kept = new Set((saved.get("kept") || ENGLISH).split(" ")); // words to leave in English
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

/** Keeps the chosen words that an edit didn't touch. */
function carryOver(old, now) {
  let front = 0;
  while (front < old.length && old[front] === now[front]) front++;
  let back = 0;
  const most = Math.min(old.length, now.length) - front;
  while (back < most && old[old.length - 1 - back] === now[now.length - 1 - back]) back++;
  const moved = now.length - old.length;
  chosen = chosen.flatMap((word) => {
    const by = word.end <= front ? 0 : word.start >= old.length - back ? moved : null;
    if (by === null) return [];
    const same = letter(old[word.start - 1]) === letter(now[word.start + by - 1])
      && letter(old[word.end]) === letter(now[word.end + by]);
    return same ? shift([word], by) : [];
  });
}

/**
 * What is settled in a sentence before it is read: the chosen words in it, and
 * the words its writer has kept in English before.
 */
function settled({ start, end, text }) {
  const picks = shift(chosen.filter((w) => w.start >= start && w.end <= end), -start);
  const english = [...text.matchAll(/[a-z]+/gi)]
    .map((found) => ({ start: found.index, end: found.index + found[0].length, text: found[0] }))
    .filter((w) => kept.has(w.text.toLowerCase()))
    .filter((w) => picks.every((pick) => pick.end <= w.start || pick.start >= w.end));
  return [...picks, ...english];
}

/** Remembers whether to leave a word in English, here and in later messages. */
function keep(word, inEnglish) {
  if (inEnglish === kept.has(word)) return;
  if (inEnglish) kept.add(word);
  else kept.delete(word);
  saved.set("kept", [...kept].join(" "));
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
  reading ??= readAll().finally(() => {
    reading = null;
    document.body.classList.remove("reading");
  });
}

async function readAll() {
  document.body.classList.add("reading");
  while (again) {
    again = false;
    const message = typed.value;
    const parts = sentences(message);
    const asked = parts.map((part) => ({ text: part.text, fixed: settled(part) }));
    try {
      const answers = await ask("best", { parts: asked });
      again ||= answers.some((answer) => !answer.done);
      if (!typed.value.trim()) continue;
      shown = parts.map((part, i) => ({ ...part, words: answers[i].words }));
      draw();
    } catch (error) {
      console.error(error);
      chosen = [];
      again = await restart();
    }
  }
}

let restarts = 0;
async function restart() {
  if (++restarts > 3) return failed();
  return ask("open", { person: saved.get("person") }).then(() => true, failed);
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
  $("hint").hidden = Boolean(saved.get("tapped")) || !result.querySelector(".unsure");
  follow();
}

const sentenceAt = (at) => shown.find((s) => at <= s.end) ?? shown.at(-1);

let resting = null; // where the caret was when a word was tapped

/** Keeps the sentence being typed lit, and in view until a word is tapped. */
function follow() {
  const active = document.activeElement === typed;
  result.classList.toggle("follow", active && shown.length > 1);
  if (!active) return;
  const here = sentenceAt(typed.selectionStart)?.node;
  for (const { node } of shown) node.classList.toggle("here", node === here);
  if (typed.selectionStart === resting) return;
  resting = null;
  if (typed.selectionStart === typed.value.length) {
    for (const pane of [$("writing"), written]) pane.scrollTop = before ? pane.scrollHeight : 0;
  } else {
    here?.scrollIntoView({ block: "nearest" });
  }
}
document.addEventListener("selectionchange", follow);
typed.addEventListener("focus", follow);
typed.addEventListener("blur", follow);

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
  if (!choices.matches(":popover-open")) choices.showPopover();
  place();
  if (!touched) choices.querySelector("[aria-selected=true]")?.focus({ preventScroll: true });
  saved.set("tapped", "yes");
  $("hint").hidden = true;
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
written.addEventListener("scroll", place);

// On a phone, moving the focus would open or close the keyboard. So a tap on a
// word, a choice or a button leaves the focus where it is.
let touched = false;
addEventListener("pointerdown", (event) => (touched = event.pointerType === "touch"), true);
addEventListener("mousedown", (event) => {
  if (touched && event.target.closest(".word, button")) event.preventDefault();
});

/**
 * Fixes these words of a sentence, which were typed as `typedAs`. The words
 * around them are read again.
 */
function choose(sentence, words, typedAs) {
  remember(typedAs);
  const picks = shift(words, sentence.start);
  chosen = chosen
    .filter((old) => picks.every((w) => old.end <= w.start || old.start >= w.end))
    .concat(picks.map(({ start, end, text, gap }) => ({ start, end, text, gap })));
  if (on("learning")) keep(typedAs, latin(words[0]));
  choices.hidePopover();
  if (!touched) typed.focus({ preventScroll: true });
  update();
}

// ---- Keys: down opens the choices, left and right go from word to word

typed.addEventListener("keydown", (event) => {
  const at = typed.selectionStart;
  if (event.key !== "ArrowDown" || !(event.altKey || at === typed.value.length)) return;
  const sentence = sentenceAt(at);
  const words = sentence ? [...sentence.node.querySelectorAll(".word")] : [];
  const span = words.findLast((w) => sentence.start + sentence.words[w.dataset.word].start < at);
  if (!span) return;
  event.preventDefault();
  touched = false;
  openChoices(span);
});

choices.addEventListener("keydown", (event) => {
  const row = document.activeElement;
  if (event.key === "ArrowDown") row.nextElementSibling?.focus();
  else if (event.key === "ArrowUp") row.previousElementSibling?.focus();
  else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const words = [...result.querySelectorAll(".word")];
    const next = words[words.indexOf(picked?.span) + (event.key === "ArrowLeft" ? -1 : 1)];
    if (next) {
      choices.hidePopover();
      next.scrollIntoView({ block: "nearest" });
      openChoices(next);
    }
  } else if (event.key === "Escape") {
    choices.hidePopover();
    typed.focus();
  } else return;
  event.preventDefault();
});

// ---- Undo. The browser's own knows only typing, so the page has one for everything.

let past = []; // what each step changed from
let future = []; // what was undone
let joins = null; // {kind, at}: the typing that more of the same is one step with

const snapshot = (word, at = typed.selectionStart) =>
  ({ message: before, chosen, at, word, inEnglish: kept.has(word) });

/** Call before a change. `word` is one that `keep` may be about to change. */
function remember(word, at) {
  past = [...past.slice(-499), snapshot(word, at)];
  future = [];
  joins = null;
}

function step(from, to) {
  const last = from.pop();
  if (!last) return;
  to.push(snapshot(last.word));
  joins = null;
  if (last.word) keep(last.word, last.inEnglish);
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
});

function changed() {
  const message = typed.value;
  carryOver(before, message);
  before = message;
  saveDraft();
  const empty = !message.trim();
  document.body.classList.toggle("empty", empty);
  $("undo").hidden = !past.length;
  if (choices.matches(":popover-open")) choices.hidePopover();
  typed.parentNode.dataset.text = message;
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
  typed.focus();
};
$("writing").onclick = ({ target }) => target !== typed && typed.focus();

// The way in, until something has been copied or shared.
$("welcome").hidden = Boolean(saved.get("welcomed"));
for (const example of document.querySelectorAll(".try")) {
  example.onclick = () => {
    remember();
    write(example.textContent);
    if (!touched) typed.focus();
  };
}

// The keyboard of a phone covers the page, so the page ends where it starts.
window.visualViewport?.addEventListener("resize", () => {
  if (visualViewport.scale === 1) document.body.style.height = `${visualViewport.height}px`;
  follow();
  place();
});

// ---- Copying and sharing, and learning from what was taken

/** The Burmese on the page, once it is all there. */
async function finished() {
  await reading;
  return shown.map((s) => join(s.words, (i) => face(s, i))).join("");
}

let copied;
$("copy").onclick = async () => {
  const message = await finished();
  try {
    await navigator.clipboard.writeText(message);
  } catch {
    getSelection().selectAllChildren(result);
    if (!document.execCommand("copy")) return;
    getSelection().removeAllRanges();
  }
  $("copy").textContent = "Copied";
  clearTimeout(copied);
  copied = setTimeout(() => ($("copy").textContent = "Copy"), 1500);
  learn();
};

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
  $("welcome").hidden = true;
  if (!on("learning")) return;
  const key = (s) => [s.text, ...s.words.map((w) => w.text)].join("\n");
  const fresh = shown.filter((s) => !learned.has(key(s)));
  for (const s of fresh) learned.add(key(s));
  const words = fresh.flatMap((s) => shift(s.words.filter((w) => letter(s.text[w.start])), s.start));
  if (!words.length) return;
  saved.set("person", await ask("learn", { text: typed.value, words }));
  forgotten = null;
  showForget();
}


function showForget() {
  $("forget").hidden = !forgotten && !saved.get("person") && !saved.get("kept");
  $("forget").replaceChildren(...(forgotten ? ["Forgotten", make("b", "", "Undo")] : ["Forget my spelling"]));
}
showForget();

$("forget").onclick = async () => {
  const back = forgotten;
  forgotten = back ? null : { person: saved.get("person"), kept: saved.get("kept") };
  saved.set("person", back?.person);
  saved.set("kept", back?.kept);
  kept = new Set((back?.kept || ENGLISH).split(" "));
  learned.clear();
  showForget();
  await ask("open", { person: saved.get("person") });
  update();
};

// ---- Start

try {
  const { message, chosen: words } = JSON.parse(draft.get("draft"));
  write(message, words);
} catch { /* No draft. */ }

ask("open", { person: saved.get("person") })
  .catch(() => {
    // What was saved may be damaged. Try once more without it.
    saved.set("person", "");
    return ask("open", { person: "" });
  })
  .then(() => {
    ready = true;
    loaded();
    update();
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
