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

function read({ text, fixed, limit }) {
  const key = `${limit}\n${lines(fixed)}\n\n${text}`;
  let found = known.get(key);
  if (!found) {
    found = JSON.parse(call("read", text, lines(fixed), limit));
    if (known.size > 500) known.clear();
    known.set(key, found);
  }
  return found;
}

const jobs = {
  open: ({ person }) => open(person),
  read: ({ parts }) => parts.map(read),
  learn({ parts }) {
    let person;
    for (const { text, words } of parts) person = call("learn", text, lines(words));
    known.clear();
    return person;
  },
};

onmessage = async ({ data }) => {
  try {
    postMessage({ id: data.id, answer: await jobs[data.job](data) });
  } catch (error) {
    postMessage({ id: data.id, error: String(error) });
  }
};
