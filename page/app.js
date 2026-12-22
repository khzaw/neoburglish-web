const $ = (id) => document.getElementById(id);
const typed = $("typed");
const result = $("result");
const options = $("options");

/** Words less likely than this to be right are underlined. */
const UNSURE = 0.6;
const READINGS = 5;
const WORDS = 11;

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
worker.onmessage = ({ data: { id, answer, error } }) => {
  const { resolve, reject } = waiting.get(id);
  waiting.delete(id);
  if (error) reject(new Error(error));
  else resolve(answer);
};
worker.onerror = () => failed();

// ---- What is remembered between visits

const saved = {
  get(key) {
    try { return localStorage.getItem(`neoburglish.${key}`) ?? ""; } catch { return ""; }
  },
  set(key, value) {
    try {
      if (value) localStorage.setItem(`neoburglish.${key}`, value);
      else localStorage.removeItem(`neoburglish.${key}`);
    } catch { /* The browser keeps nothing; the page still works. */ }
  },
};

// ---- State

let ready = false;
let before = ""; // the text the chosen words belong to
let chosen = []; // {start, end, text, gap}: words the writer picked
let shown = []; // {start, text, words, others}: the sentences on the page
let picked = null; // {start, end}: the word whose options are open
let learned = new Set();

const letter = (c) => /[a-z]/i.test(c ?? "");
const inside = (word, { start, end }) => word.start >= start && word.end <= end;
const apart = (word, { start, end }) => word.end <= start || word.start >= end;
const shift = (words, by) => words.map((w) => ({ ...w, start: w.start + by, end: w.end + by }));
const text = (words) => words.map((w) => (w.gap ? " " : "") + w.text).join("");

/** Sentences are read on their own, so only the one being typed is read again. */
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

// ---- Reading

let reading = false;
let again = false;

/** Reads what is typed now. While that runs, only the latest text waits. */
async function update() {
  if (!ready) return;
  if (reading) {
    again = true;
    return;
  }
  reading = true;
  do {
    again = false;
    const message = typed.value;
    const parts = sentences(message);
    const asked = parts.flatMap((part) => {
      const fixed = shift(chosen.filter((w) => inside(w, part)), -part.start);
      const plain = { text: part.text, fixed: [], limit: READINGS };
      return [{ ...plain, fixed }, plain];
    });
    let answers;
    try {
      answers = await ask("read", { parts: asked });
    } catch (error) {
      console.error(error);
      if (!(await restart())) break;
      chosen = [];
      again = true;
      continue;
    }
    if (message !== typed.value) {
      again = true;
      continue;
    }
    shown = parts.map((part, i) => {
      const [around, free] = [answers[2 * i], answers[2 * i + 1]];
      const [best, ...rest] = around.readings;
      return {
        ...part,
        words: best.map((word, j) => ({ ...word, sure: around.sure[j] })),
        others: [...rest, ...free.readings],
      };
    });
    draw();
  } while (again);
  reading = false;
}

let restarts = 0;
async function restart() {
  if (++restarts > 3) return failed();
  try {
    await ask("open", { person: saved.get("person") });
    return true;
  } catch {
    return failed();
  }
}

function failed() {
  ready = false;
  $("status").textContent = "The page couldn’t load. Check your connection and reload.";
  return false;
}

// ---- Drawing

function make(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(content);
  return node;
}

function draw() {
  const empty = !typed.value.trim();
  document.body.classList.toggle("empty", empty);
  $("examples").hidden = !empty;
  $("clear").disabled = empty;
  $("copy").disabled = empty || !shown.length;
  result.replaceChildren();
  let unsure = false;
  let first = true;
  for (const { start, text: source, words } of shown) {
    for (const word of words) {
      if (word.gap) result.append(" ");
      if (!letter(source[word.start])) {
        result.append(word.text);
        continue;
      }
      const node = make("span", "word", word.text);
      const at = { start: word.start + start, end: word.end + start };
      node.dataset.start = at.start;
      node.dataset.end = at.end;
      node.role = "button";
      node.tabIndex = first ? 0 : -1;
      first = false;
      if (word.sure < UNSURE) {
        node.classList.add("unsure");
        unsure = true;
      }
      if (picked?.start === at.start && picked.end === at.end) node.classList.add("picked");
      result.append(node, document.createElement("wbr"));
    }
  }
  if (picked && !result.querySelector(".picked")) picked = null;
  $("tip").textContent = first ? "" : "Tap a word to change it";
  $("guesses").textContent = unsure ? "Underlined words are guesses" : "";
  drawChoices();
}

/** The sentence that `at` is in. */
const sentenceAt = (at) => shown.find((s) => at <= s.end) ?? shown.at(-1);

function drawChoices() {
  if (picked) drawWords();
  else drawReadings();
}

/** A choice in the grid: a sample and a note about it. */
function addChoice(sample, note, sentence, words) {
  const button = make("button", "cell", "");
  button.type = "button";
  button.append(sample, note);
  button.onclick = () => choose(sentence, words);
  options.append(button);
  return button;
}

function drawReadings() {
  const sentence = sentenceAt(typed.selectionStart);
  options.replaceChildren();
  options.classList.remove("words");
  const seen = new Set([text(sentence?.words ?? [])]);
  for (const words of sentence?.others ?? []) {
    if (seen.has(text(words)) || seen.size === READINGS) continue;
    seen.add(text(words));
    const sample = make("span", "sample", "");
    sample.lang = "my";
    const other = []; // the typed words that are read differently
    let end = -1;
    for (const word of words) {
      const same = sentence.words.some((w) => w.start === word.start && w.text === word.text);
      sample.append(word.gap ? " " : "", make("span", same ? "same" : "", word.text));
      if (same) continue;
      const from = sentence.text.slice(end, word.start).trim() || end < 0 ? word.start : end;
      if (from === end) other.push(other.pop() + sentence.text.slice(end, word.end));
      else other.push(sentence.text.slice(word.start, word.end));
      end = word.end;
    }
    addChoice(sample, make("span", "label", other.join(", ")), sentence, words);
  }
  $("about").textContent = "Or did you mean";
  $("choices").hidden = !options.childElementCount;
}

async function drawWords() {
  const { start, end } = picked;
  const sentence = sentenceAt(start + 1);
  const at = { start: start - sentence.start, end: end - sentence.start };
  const now = sentence.words.filter((w) => inside(w, at));
  const fixed = sentence.words.filter((w) => apart(w, at) && letter(sentence.text[w.start]));
  let found;
  try {
    [found] = await ask("read", { parts: [{ text: sentence.text, fixed, limit: WORDS }] });
  } catch (error) {
    console.error(error);
    return;
  }
  if (picked?.start !== start || picked.end !== end || !shown.includes(sentence)) return;

  options.replaceChildren();
  options.classList.add("words");
  const seen = new Set();
  const add = (words, className) => {
    const label = text(words).trim();
    if (!label || seen.has(label)) return;
    seen.add(label);
    const sample = make("span", `sample ${className}`, label);
    if (className === "") sample.lang = "my";
    const note = className ? make("span", "tag", "As typed") : "";
    addChoice(sample, note, sentence, words).ariaPressed = String(label === text(now).trim());
  };
  add(now, letter(now[0].text) ? "latin" : "");
  for (const words of found.readings) {
    const here = words.filter((w) => inside(w, at));
    if (here.length && !letter(here[0].text)) add(here, "");
  }
  // The whole word as typed, for English in a Burmese message.
  let [from, to] = [at.start, at.end];
  while (letter(sentence.text[from - 1])) from--;
  while (letter(sentence.text[to])) to++;
  const kept = sentence.text.slice(from, to);
  if (!kept.includes(" ")) add([{ start: from, end: to, text: kept, gap: false }], "latin");
  $("about").textContent = `Choices for “${typed.value.slice(start, end)}”`;
  $("choices").hidden = false;
}

// ---- Choosing

/** Fixes these words of a sentence. The words around them are read again. */
function choose(sentence, words) {
  const kept = shift(words.filter((w) => letter(sentence.text[w.start])), sentence.start);
  chosen = chosen.filter((old) => kept.every((word) => apart(old, word))).concat(kept);
  const keyboard = document.activeElement?.matches(":focus-visible");
  const word = picked;
  picked = null;
  update().then(() => {
    if (!keyboard) return;
    const node = word && result.querySelector(`[data-start="${word.start}"]`);
    (node ?? typed).focus();
  });
}

function pick(node) {
  const at = { start: Number(node.dataset.start), end: Number(node.dataset.end) };
  const same = picked?.start === at.start && picked.end === at.end;
  picked = same ? null : at;
  for (const word of result.querySelectorAll(".word")) {
    word.classList.toggle("picked", word === node && !same);
  }
  drawChoices();
}

result.addEventListener("click", (event) => {
  const node = event.target.closest(".word");
  if (node && getSelection().isCollapsed) pick(node);
});

// ---- Keys: down from the text to the choices, and back up with Escape

const step = (nodes, from, by) => nodes[nodes.indexOf(from) + by];

typed.addEventListener("keydown", (event) => {
  const atEnd = typed.selectionStart === typed.value.length;
  if (event.key === "ArrowDown" && atEnd && options.firstChild) {
    event.preventDefault();
    options.firstChild.focus();
  }
});

options.addEventListener("keydown", (event) => {
  const across = getComputedStyle(options).gridTemplateColumns.split(" ").length;
  const by = { ArrowDown: across, ArrowRight: 1, ArrowUp: -across, ArrowLeft: -1 }[event.key];
  if (!by) return;
  event.preventDefault();
  const next = step([...options.children], document.activeElement, by);
  if (next) next.focus();
  else if (by < 0) typed.focus();
});

result.addEventListener("keydown", (event) => {
  const node = event.target.closest(".word");
  if (!node) return;
  const by = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
  if (by) step([...result.querySelectorAll(".word")], node, by)?.focus();
  else if (event.key === "Enter" || event.key === " ") pick(node);
  else if (event.key === "ArrowDown") options.firstChild?.focus();
  else return;
  event.preventDefault();
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  typed.focus();
  if (!picked) return;
  picked = null;
  draw();
});

// ---- Typing

function changed() {
  carryOver(before, typed.value);
  before = typed.value;
  picked = null;
  const letters = typed.value.length;
  document.body.dataset.length = letters > 60 ? "long" : letters > 16 ? "medium" : "short";
  fit();
  if (!typed.value.trim()) {
    shown = [];
    learned.clear();
    draw();
  }
  if (ready) update();
  else if (typed.value.trim()) $("status").textContent = LOADING;
}
typed.addEventListener("input", changed);

/** Makes the box as tall as what is in it. */
function fit() {
  typed.style.height = "auto";
  typed.style.height = `${typed.scrollHeight}px`;
}
addEventListener("resize", fit);

let last;
document.addEventListener("selectionchange", () => {
  if (document.activeElement !== typed || picked || !shown.length) return;
  const sentence = sentenceAt(typed.selectionStart);
  if (sentence !== last) drawReadings();
  last = sentence;
});

function write(message) {
  typed.value = message;
  chosen = [];
  before = message;
  typed.focus();
  changed();
}
for (const example of $("examples").children) {
  example.onclick = () => write(example.querySelector(".label span").textContent);
}
$("clear").onclick = () => write("");

// ---- Copying, and learning from what was copied

let copied;
$("copy").onclick = async () => {
  const message = shown.map((s) => text(s.words)).join("");
  try {
    await navigator.clipboard.writeText(message);
  } catch {
    getSelection().selectAllChildren(result);
    if (!document.execCommand("copy")) return;
    getSelection().removeAllRanges();
  }
  $("copy").textContent = "Copied";
  clearTimeout(copied);
  copied = setTimeout(() => ($("copy").textContent = "Copy"), 1600);
  if ($("learning").checked) learn();
};

async function learn() {
  const parts = shown
    .map((s) => ({ text: s.text, words: s.words.filter((w) => letter(s.text[w.start])) }))
    .filter((s) => s.words.length && !learned.has(`${s.text}\n${text(s.words)}`));
  if (!parts.length) return;
  for (const s of parts) learned.add(`${s.text}\n${text(s.words)}`);
  saved.set("person", await ask("learn", { parts }));
  $("forget").hidden = false;
}

$("learning").checked = saved.get("learning") !== "off";
$("learning").onchange = () => saved.set("learning", $("learning").checked ? "" : "off");
$("forget").hidden = !saved.get("person");
$("forget").onclick = async () => {
  saved.set("person", "");
  learned.clear();
  $("forget").hidden = true;
  await ask("open", { person: "" });
  update();
};

// ---- Start

const LOADING = "Loading the word list…";
ask("open", { person: saved.get("person") })
  .catch(() => {
    // What was saved may be damaged. Try once more without it.
    saved.set("person", "");
    return ask("open", { person: "" });
  })
  .then(() => {
    ready = true;
    $("status").textContent = "";
    changed();
  }, failed);
