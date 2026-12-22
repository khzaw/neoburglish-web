// Runs the engine off the page's own thread, so that typing never waits for it.

let files;
let engine;
let known = new Map();

async function get(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const data = await response.arrayBuffer();
  const [a, b] = new Uint8Array(data, 0, 2);
  if (a !== 0x1f || b !== 0x8b) return data;
  const plain = new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(plain).arrayBuffer();
}

async function open(person) {
  files ??= Promise.all([get("engine.wasm").then((x) => WebAssembly.compile(x)), get("model.bin.gz")]);
  const [program, model] = await files;
  engine = (await WebAssembly.instantiate(program)).exports;
  known = new Map();
  const problem = call("open", new Uint8Array(model), person);
  if (problem) throw new Error(problem);
}

// Hands texts over to the engine and reads its answer.
function call(name, ...values) {
  const given = values.flatMap((value) => {
    if (typeof value === "number") return value;
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
    const at = engine.take(bytes.length);
    new Uint8Array(engine.memory.buffer, at, bytes.length).set(bytes);
    return [at, bytes.length];
  });
  const length = engine[name](...given);
  return new TextDecoder().decode(new Uint8Array(engine.memory.buffer, engine.answer(), length));
}

const lines = (words) => words.map((w) => `${w.start}\t${w.end}\t${w.text}`).join("\n");

const name = (text, fixed, limit) => `${limit}\n${lines(fixed)}\n\n${text}`;
const isKnown = (...step) => known.has(name(...step));

/** The readings of a short text, around the words in `fixed`. */
function read(text, fixed, limit) {
  const key = name(text, fixed, limit);
  let found = known.get(key);
  if (!found) {
    found = JSON.parse(call("read", text, lines(fixed), limit));
    if (known.size > 5000) known.clear();
    known.set(key, found);
  }
  return found;
}

const shift = (words, by) => words.map((w) => ({ ...w, start: w.start + by, end: w.end + by }));

/** Letters read at a time, and how many of them are then settled. */
const WINDOW = 140;
const SETTLED = 80;
/** Milliseconds to read for before showing what there is. */
const PATIENCE = 120;

/**
 * The best reading of a sentence of any length. A long one is read in steps:
 * each step starts from the last settled word and looks some way past the words
 * it settles. Typing at the end only repeats the last step. Stops early, with
 * `done` false, if there is more to read after `until`.
 */
function best({ text, fixed }, until = Infinity) {
  const words = [];
  for (;;) {
    const at = words.at(-1)?.end ?? 0;
    // A very long "word" isn't Burmese and says nothing about what follows.
    const last = words.slice(-1).filter((w) => w.end - w.start < SETTLED / 2);
    const from = last[0]?.start ?? at;
    let to = text.length;
    if (to - at > WINDOW) {
      const space = text.lastIndexOf(" ", at + WINDOW);
      to = space > at + SETTLED ? space : at + WINDOW;
      to = fixed.find((w) => w.start < to && w.end > to)?.end ?? to;
    }
    const inside = fixed.filter((w) => w.start >= at && w.end <= to);
    const step = [text.slice(from, to), shift([...last, ...inside], -from), 1];
    if (performance.now() > until && !isKnown(...step)) return { words, done: false };
    const { readings, sure } = read(...step);
    const found = shift(readings[0], from)
      .map((w, i) => ({ ...w, sure: sure[i] }))
      .filter((w) => w.start >= at);
    if (to === text.length || !found.length) return { words: words.concat(found), done: true };
    const settled = found.filter((w) => w.end <= at + SETTLED);
    words.push(...(settled.length ? settled : found.slice(0, 1)));
  }
}

const jobs = {
  open: ({ person }) => open(person),
  best({ parts }) {
    const until = performance.now() + PATIENCE;
    return parts.map((part) => best(part, until));
  },
  choices: ({ text, fixed, limit }) => read(text, fixed, limit).readings,
  // What is on the page stays as it was read. Learning shows in new messages.
  learn: ({ text, words }) => call("learn", text, lines(words)),
  startAfresh: () => known.clear(),
};

onmessage = async ({ data }) => {
  try {
    postMessage({ id: data.id, answer: await jobs[data.job](data) });
  } catch (error) {
    postMessage({ id: data.id, error: String(error) });
  }
};
