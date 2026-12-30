const $ = (id) => document.getElementById(id);
const [typed, result, written, choices, sample] = ["typed", "result", "written", "choices", "sample"].map($);
const main = document.querySelector("main");

const STILL = matchMedia("(prefers-reduced-motion: reduce)").matches;
const MAC = /Mac|iP/.test(navigator.platform);

/** Words less likely than this to be right are underlined. */
const UNSURE = 0.6;
const CHOICES = 7;
const MORE = 24;
/** In what it has learned, stands for any word left in English. */
const IN_ENGLISH = "en";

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
 * What it has learned: how often each sound was spelled in each way, and the
 * words chosen for some letters. All tabs add to these, so they are read again
 * each time and never kept here.
 */
const LEARNT = ["person", "picks"];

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

/** The chosen words in a sentence, which it is read around. */
const settled = ({ start, end }) => shift(chosen.filter((w) => w.start >= start && w.end <= end), -start);

/** The words as they were typed, "don't" being one. */
const wordsTyped = (text) => [...text.matchAll(/[a-z]+(?:['’](?:[stmd]|re|ve|ll)(?![a-z\d]))?/gi)]
  .map(({ 0: word, index: start }) => ({ start, end: start + word.length, text: word, gap: text[start - 1] === " " }));

/** Words chosen before that are kept. Older ones are dropped. */
const PICKS = 2000;

/** By "<word before>\t<letters>", the word chosen for them there. The latest is last. */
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
  const isWord = (w) => w && letter(text[w.start]);
  const after = (w) => (!isWord(w) ? "" : latin(w) ? IN_ENGLISH : w.text);
  // A chosen word right after these has a new word before it.
  const known = (w) => chosen.some((c) => c.start === w.start + from && c.end === w.end + from);
  return now.flatMap((w, i) => {
    const before = now[i - 1];
    const counts = words.includes(w) || (words.includes(before) && known(w));
    if (!counts || !isWord(w)) return [];
    const letters = text.slice(w.start, w.end).toLowerCase().replace(/[^a-z]/g, "");
    return [[`${after(before)}\t${letters}`, latin(w) ? letters : w.text]];
  });
}

function savePicks(picks) {
  saved.set("picks", [...picks].slice(-PICKS).map((entry) => entry.join("\t")).join("\n"));
  // If this fails, so does the next reading, and that starts the engine again.
  ask("prefer", { picks: saved.get("picks") }).catch(() => {});
  forgotten = null;
  showForget();
}

/** Remembers words chosen for some letters. */
function pick(changes) {
  if (!changes.length) return;
  const picks = readPicks();
  for (const [key, word] of changes) {
    picks.delete(key);
    picks.set(key, word);
  }
  savePicks(picks);
}

/** Takes the words chosen for `keys` back to what they were, and leaves what other tabs have added. */
function unpick(keys, old) {
  if (!keys.length) return;
  const picks = new Map(old);
  for (const [key, word] of readPicks()) {
    if (keys.includes(key) || picks.get(key) === word) continue;
    picks.delete(key);
    picks.set(key, word);
  }
  savePicks(picks);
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
  const selected = burmeseSelected();
  result.replaceChildren(...shown.map((s) => s.node));
  if (selected) selectBurmese();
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
  // The line that stays can be empty, and over its keyboard a phone on its side shows only one.
  const last = [...result.querySelectorAll(".word")].at(-1);
  const hidden = last ? written.getBoundingClientRect().top - last.getBoundingClientRect().top : 0;
  if (hidden > 0) written.scrollTop -= hidden + 8;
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

let picked = null; // {spans, sentence, first, last, anchor}
let closed = { at: 0 };

const wordAt = ({ words, text }, i) => i >= 0 && i < words.length && letter(text[words[i].start]);
const spansFor = (sentence, first, last) => [...sentence.node.querySelectorAll(".word")]
  .filter((w) => Number(w.dataset.word) >= first && Number(w.dataset.word) <= last);

/** Reads `words[first..=last]` of `sentence`, with the words next to them fixed. */
function choicesFor({ words, text: source }, first, last) {
  // Only the words next to them bear on them, so only those are read with them.
  const near = [words[first - 1], words[last + 1]].filter(Boolean);
  const from = near[0]?.start < words[first].start ? near[0].start : 0;
  const to = near.at(-1)?.end > words[last].end ? near.at(-1).end : source.length;
  return ask("choices", {
    text: source.slice(from, to),
    fixed: shift(near.filter((w) => letter(source[w.start])), -from),
    limit: MORE,
  }).then((readings) => readings.map((reading) => shift(reading, from)), () => []);
}

function renderChoices(now, readings) {
  const { sentence, first, last, spans } = now;
  const { words, text: source } = sentence;
  const scope = words.slice(first, last + 1);
  const [start, end] = [scope[0].start, scope.at(-1).end];
  const current = join(scope, (i) => scope[i].text).trim();

  const seen = new Set();
  const options = [];
  const collect = (option) => {
    const label = join(option, (i) => option[i].text).trim();
    if (!label || seen.has(label)) return;
    seen.add(label);
    options.push({ option, label });
  };
  // The second is always in the other language, so that 2 goes there and back.
  collect(scope);
  collect(wordsTyped(source).filter((w) => w.end > start && w.start < end));
  for (const reading of readings) {
    const option = reading.filter((w) => w.start >= start && w.end <= end);
    if (option.length) collect(option);
  }

  const makeRow = ({ option, label }) => {
    const english = option.every(latin);
    const row = make("button", english ? "row latin" : "row", label);
    row.type = "button";
    row.role = "option";
    if (!english) row.lang = "my";
    row.ariaSelected = String(label === current);
    row.onclick = () => choose(sentence, option);
    return row;
  };
  const cut = options.length > CHOICES + 2 ? CHOICES + 1 : options.length;
  const [initial, extra] = [options.slice(0, cut), options.slice(cut)];

  choices.replaceChildren(...initial.map(makeRow));

  // Controls to include neighbouring words, drop an edge, or reveal more readings.
  const bar = make("div", "scope");
  const adjust = (sign, word, label, nextFirst, nextLast) => {
    const btn = make("button", "", `${sign} ${word.text}`);
    btn.type = "button";
    if (!latin(word)) btn.lang = "my";
    btn.ariaLabel = label;
    btn.onclick = () => resizeChoices(nextFirst, nextLast);
    bar.append(btn);
  };
  if (wordAt(sentence, first - 1)) adjust("+", words[first - 1], `Include ${words[first - 1].text}`, first - 1, last);
  if (first < last) {
    adjust("−", words[first], `Exclude ${words[first].text}`, first + 1, last);
    adjust("−", words[last], `Exclude ${words[last].text}`, first, last - 1);
  }
  if (wordAt(sentence, last + 1)) adjust("+", words[last + 1], `Include ${words[last + 1].text}`, first, last + 1);
  if (extra.length) {
    const more = make("button", "more", "More");
    more.type = "button";
    more.onclick = () => {
      const added = extra.map(makeRow);
      bar.before(...added);
      more.remove();
      if (!bar.childElementCount) bar.remove();
      place();
      if (!touched) added[0]?.focus({ preventScroll: true });
    };
    bar.append(more);
  }
  if (bar.childElementCount) choices.append(bar);

  for (const s of spans) s.classList.add("picked");
  // After a touch the keys go to the text, so there the numbers would do nothing.
  choices.classList.toggle("numbered", !touched);
  if (!choices.matches(":popover-open")) choices.showPopover();
  place();
  if (!touched) choices.querySelector("[aria-selected=true]")?.focus({ preventScroll: true });
  saved.set("tapped", "yes");
  // Its room stays for this visit, so that nothing moves under the dropdown.
  $("hint").classList.add("seen");
}

async function resizeChoices(first, last) {
  if (!picked) return;
  const { sentence } = picked;
  const anchor = Math.max(first, Math.min(last, picked.anchor));
  const spans = spansFor(sentence, first, last);
  if (!spans.length) return;
  for (const s of picked.spans) s.classList.remove("picked");
  for (const s of spans) s.classList.add("picked");
  const now = (picked = { spans, sentence, first, last, anchor });
  place();
  const readings = await choicesFor(sentence, first, last);
  if (picked !== now || !spans[0].isConnected) return;
  renderChoices(now, readings);
}

async function openChoices(span) {
  const sentence = shown.find((s) => s.node.contains(span));
  if (!sentence) return;
  const index = Number(span.dataset.word);
  const { words, text: source } = sentence;
  const word = words[index];
  const now = (picked = { spans: [span], sentence, first: index, last: index, anchor: index });
  resting = typed.selectionStart;

  let [first, last] = [index, index];
  let readings;
  // If one typed word was split into parts, see if a reading keeps it together
  // or splits it differently; if so, offer choices for that whole span.
  const typedWord = wordsTyped(source).find((w) => w.end > word.start && w.start < word.end);
  if (typedWord && (typedWord.start < word.start || typedWord.end > word.end)) {
    const groupFirst = words.findIndex((w) => w.end > typedWord.start);
    const groupLast = words.findLastIndex((w) => w.start < typedWord.end);
    const wide = typedWord.end - typedWord.start <= 16;
    const probeFirst = wide ? groupFirst : Math.max(groupFirst, index - 1);
    const probeLast = wide ? groupLast : Math.min(groupLast, index + 1);
    const probe = await choicesFor(sentence, probeFirst, probeLast);
    if (picked !== now || !span.isConnected) return;
    let [spanStart, spanEnd] = [word.start, word.end];
    for (const reading of probe.slice(0, CHOICES)) {
      for (const w of reading) {
        if (!latin(w) && w.start < word.end && w.end > word.start && (w.start < word.start || w.end > word.end)) {
          spanStart = Math.min(spanStart, w.start);
          spanEnd = Math.max(spanEnd, w.end);
        }
      }
    }
    first = words.findIndex((w) => w.end > spanStart);
    last = words.findLastIndex((w) => w.start < spanEnd);
    if (first === probeFirst && last === probeLast) readings = probe;
  }
  readings ??= await choicesFor(sentence, first, last);
  if (picked !== now || !span.isConnected) return;

  Object.assign(now, { spans: spansFor(sentence, first, last), first, last });
  renderChoices(now, readings);
}

/** Puts the dropdown under its word, or above or beside it if there's no room. */
function place() {
  if (!picked?.spans[0]?.isConnected) return;
  const gap = 8;
  const range = document.createRange();
  range.setStartBefore(picked.spans[0]);
  range.setEndAfter(picked.spans.at(-1));
  const word = range.getBoundingClientRect();
  const { offsetTop: top, height } = window.visualViewport ?? { offsetTop: 0, height: innerHeight };
  choices.style.maxHeight = "none";
  const { width, height: wanted } = choices.getBoundingClientRect();
  const below = top + height - word.bottom - 2 * gap;
  const above = word.top - top - 2 * gap;
  const up = below < Math.min(wanted, 190) && above > below;
  // Over the keyboard of a phone on its side, neither may have room for even three choices.
  const sides = [word.right + gap, word.left - gap - width].filter((x) => x >= gap && x + width + gap <= innerWidth);
  const beside = sides.length > 0 && Math.max(above, below) < Math.min(wanted, 140);
  const tall = Math.min(wanted, beside ? height - 2 * gap : up ? above : below);
  let y = up ? word.top - gap - tall : word.bottom + gap;
  if (beside) y = Math.max(top + gap, Math.min(word.top, top + height - gap - tall));
  choices.style.maxHeight = `${tall}px`;
  choices.style.top = `${y}px`;
  choices.style.left = `${beside ? sides[0] : Math.max(gap, Math.min(word.left - 17, innerWidth - width - gap))}px`;
}

choices.addEventListener("beforetoggle", ({ newState }) => {
  if (newState !== "closed" || !picked) return;
  for (const s of picked.spans) s.classList.remove("picked");
  closed = { spans: picked.spans, at: performance.now() };
  picked = null;
});

result.addEventListener("click", ({ target }) => {
  const span = target.closest(".word");
  if (!span || selectedBurmese()) return;
  // The same tap has just closed this word's choices.
  if (closed.spans?.includes(span) && performance.now() - closed.at < 400) return;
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

/** Fixes these words of a sentence. The words around them are read again. */
function choose(sentence, words) {
  const learnt = on("learning") ? picksFrom(sentence, words) : [];
  remember(undefined, learnt.map(([key]) => key));
  const picks = shift(words, sentence.start);
  chosen = chosen
    .filter((old) => picks.every((w) => old.end <= w.start || old.start >= w.end))
    .concat(picks.map(({ start, end, text, gap }) => ({ start, end, text, gap })));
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
  if (choices.matches(":popover-open")) choices.querySelectorAll("[role=option]")[number - 1]?.click();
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
  else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const rows = [...choices.querySelectorAll("[role=option]")];
    rows[rows.indexOf(row) + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
  } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    if (event.shiftKey && picked) {
      const { sentence, first, last, anchor } = picked;
      if (event.key === "ArrowLeft") {
        if (last > anchor) resizeChoices(first, last - 1);
        else if (wordAt(sentence, first - 1)) resizeChoices(first - 1, last);
      } else if (first < anchor) {
        resizeChoices(first + 1, last);
      } else if (wordAt(sentence, last + 1)) {
        resizeChoices(first, last + 1);
      }
      event.preventDefault();
      return;
    }
    const words = [...result.querySelectorAll(".word")];
    const edge = event.key === "ArrowLeft" ? picked?.spans[0] : picked?.spans.at(-1);
    const next = words[words.indexOf(edge) + (event.key === "ArrowLeft" ? -1 : 1)];
    if (next) {
      choices.hidePopover();
      bring(() => goTo(next));
    }
  } else if (isTab(event) && picked) {
    const at = event.shiftKey ? picked.first : picked.last;
    const from = picked.sentence.start + picked.sentence.words[at].start;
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

const snapshot = (at = typed.selectionStart, keys = []) => ({
  message: before,
  chosen,
  at,
  keys,
  picks: keys.length ? readPicks() : null,
});

/** Call before a change. `keys` are of the words that `pick` is about to change. */
function remember(at, keys) {
  turn++;
  endDemo();
  past = [...past.slice(-499), snapshot(at, keys)];
  future = [];
  joins = null;
}

function step(from, to) {
  const last = from.pop();
  if (!last) return;
  turn++;
  to.push(snapshot(undefined, last.keys));
  joins = null;
  unpick(last.keys, last.picks);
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
  if (!kind || newWord || joins?.kind !== kind || joins.at !== caret) remember(caret);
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

function clear() {
  remember();
  write("");
  if (zen || !touched) typed.focus();
}
$("clear").onclick = clear;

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
  if (closing || target.closest("button, .word") || selectedBurmese()) return;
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

// ---- Selecting. The Burmese is what people come for, so ⌘A selects that, and so
// does a drag from anywhere. Besides it, only what is in the field can be selected.

const bare = (text) => text.replace(/\s/g, "");

function selectBurmese() {
  typed.blur();
  getSelection().selectAllChildren(result);
}

/** What is selected of the Burmese. A phone's own "Select all" takes in more. */
function selectedBurmese() {
  const selection = getSelection();
  if (document.activeElement === typed || !selection.rangeCount) return "";
  const part = selection.getRangeAt(0).cloneRange();
  if (!part.intersectsNode(result)) return "";
  const all = document.createRange();
  all.selectNodeContents(result);
  if (part.compareBoundaryPoints(Range.START_TO_START, all) < 0) part.setStart(result, 0);
  if (part.compareBoundaryPoints(Range.END_TO_END, all) > 0) part.setEnd(result, result.childNodes.length);
  return String(part);
}

function burmeseSelected() {
  const selected = bare(selectedBurmese());
  return selected !== "" && selected === bare(result.textContent);
}

/** Whether everything is selected, in the field or in the Burmese. */
function allSelected() {
  if (document.activeElement !== typed) return burmeseSelected();
  const { selectionStart, selectionEnd, value } = typed;
  return selectionEnd > selectionStart && bare(value) === bare(value.slice(selectionStart, selectionEnd));
}

// In Firefox the field and the page each have a selection.
typed.addEventListener("focus", () => {
  if (result.contains(getSelection().anchorNode)) getSelection().removeAllRanges();
});

// What is typed goes to the field, also after selecting. With all the Burmese
// selected, the keys do what they would with all the letters selected: typing
// replaces the text, and an arrow goes to one end.
addEventListener("keydown", (event) => {
  const { key, ctrlKey, metaKey, target } = event;
  if (event.isComposing || target === typed || target.closest("button, [popover]")) return;
  const all = burmeseSelected();
  const command = ctrlKey || metaKey;
  const types = command ? /^v$/i.test(key) : /^(.|Dead|Process|Unidentified)$/u.test(key);
  const edits = /^(Backspace|Delete|Home|End|Arrow\w+)$/.test(key) || (command && /^[xyz]$/i.test(key));
  if (!types && !(all && edits)) return;
  typed.focus({ preventScroll: true });
  if (all) typed.select();
}, true);

/** The place in the Burmese nearest to a point. Above it that is its start, and below it its end. */
function nearest(x, y) {
  const text = result.getBoundingClientRect();
  const pane = written.getBoundingClientRect();
  if (y < Math.max(text.top, pane.top)) return [result, 0];
  if (y > Math.min(text.bottom, pane.bottom)) return [result.lastChild, result.lastChild.childNodes.length];
  const within = Math.max(text.left + 1, Math.min(x, text.right - 1));
  const at = document.caretPositionFromPoint?.(within, y);
  // Older Safaris have only this.
  const range = at ? null : document.caretRangeFromPoint?.(within, y);
  const place = at ? [at.offsetNode, at.offset] : [range?.startContainer, range?.startOffset];
  // In Zen, Copy covers the end of the first line.
  return result.contains(place[0]) ? place : [result, 0];
}

/** Leaves the field with nothing selected in it, or typing would replace that later. */
function leaveField() {
  const end = typed.value.length;
  typed.blur();
  // In this order, or Safari goes back to the field.
  typed.setSelectionRange(end, end);
}

/** From where the mouse went down, x and y, to where it is: the places in the Burmese, if it selects that. */
let drag = null; // {x, y, from, to, moved, inField}

// The browser would lose the Burmese on the way to a button. So all it does is
// what stays in the field, and double clicks.
addEventListener("mousedown", (event) => {
  const { target, clientX: x, clientY: y } = event;
  drag = null;
  if (touched || event.button || event.shiftKey || !shown.length || target.closest("button, [popover]")) return;
  if (target === typed) return (drag = { x, y, inField: true });
  const onScrollbar = target.clientWidth && event.offsetX >= target.clientWidth;
  if (onScrollbar || (event.detail > 1 && result.contains(target))) return;
  event.preventDefault();
  // A click takes back what was selected.
  if (selectedBurmese()) getSelection().removeAllRanges();
  drag = { x, y, from: nearest(x, y) };
});

addEventListener("mousemove", (event) => {
  if (!drag) return;
  const { buttons, clientX: x, clientY: y } = event;
  if (!(buttons & 1)) return (drag = null);
  // A click may shake a little.
  drag.moved ||= Math.hypot(x - drag.x, y - drag.y) > 3;
  if (!drag.moved) return;
  if (!drag.from) {
    // From the field it goes on to the Burmese, once it has all the letters.
    const { left, top } = written.getBoundingClientRect();
    if (x < left || y < top || !allSelected()) return;
    leaveField();
    drag.from = [result, 0];
  }
  event.preventDefault();
  typed.blur();
  drag.to = nearest(x, y);
  getSelection().setBaseAndExtent(...drag.from, ...drag.to);
});

// A drag that began in the field is still the browser's too. At its end Safari
// changes what is selected, and Firefox shows the letters as selected until the
// field has the focus once more and loses it.
addEventListener("mouseup", () => {
  if (drag?.inField && drag.to) {
    resting = typed.selectionStart;
    typed.focus({ preventScroll: true });
    leaveField();
    getSelection().setBaseAndExtent(...drag.from, ...drag.to);
  }
  drag = null;
});

// ---- Copying and sharing, and learning from what was taken

const wholeText = () => shown.map((s) => join(s.words, (i) => face(s, i))).join("");

/** The Burmese on the page, once it is all there. */
async function finished() {
  await reading;
  return wholeText();
}

/** Resolves to whether it did. */
async function copy() {
  if (!typed.value.trim() || !(reading || shown.length)) return false;
  const message = finished();
  try {
    // Safari allows this only right at the click or key, so the text comes later.
    const text = message.then((said) => new Blob([said], { type: "text/plain" }));
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
  } catch {
    await message;
    const focused = document.activeElement;
    selectBurmese();
    const did = document.execCommand("copy");
    getSelection().removeAllRanges();
    focused.focus({ preventScroll: true });
    if (!did) return false;
  }
  copied();
  return true;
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

// To select all and copy is to take the Burmese, also from the field. A part
// of what was typed is copied as it is.
async function copySelected(event) {
  if (!typed.value.trim() || !(reading || shown.length)) return;
  const all = allSelected();
  const part = selectedBurmese();
  if (!all && !part) return;
  event.preventDefault();
  // Only the text, without the size and colour it has here.
  if (!all) return event.clipboardData.setData("text/plain", part);
  if (reading) {
    if (!(await copy())) return;
  } else {
    event.clipboardData.setData("text/plain", wholeText());
    copied();
  }
  if (event.type === "cut") clear();
}
for (const type of ["copy", "cut"]) addEventListener(type, copySelected);

addEventListener("keydown", (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing) return;
  if (event.target.closest("#menu")) return;
  // On a Mac, Ctrl+A goes to the start of the line.
  const all = event.key.toLowerCase() === "a" && (event.metaKey || !MAC) && shown.length;
  if (!all && event.key !== "Enter") return;
  event.preventDefault();
  if (event.repeat) return;
  // This can take the focus back to the field.
  if (choices.matches(":popover-open")) choices.hidePopover();
  if (all) selectBurmese();
  else copy();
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
  forgotten = back ? null : { person: saved.get("person"), picks: saved.get("picks") };
  saved.set("person", back?.person);
  saved.set("picks", back?.picks);
  learned.clear();
  showForget();
  await openEngine();
  update();
};

// ---- Start

// It used to keep a list of the words to leave in English, which began with these.
const kept = saved.get("kept").split(" ").filter((word) => word && !/^(email|light|live|page|stream)$/.test(word));
if (kept.length) {
  const picks = [...kept.map((word) => [`\t${word}`, word]), ...readPicks()];
  saved.set("picks", [...new Map(picks)].map((entry) => entry.join("\t")).join("\n"));
}
saved.set("kept", "");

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
