// Builds the page into dist/. SITE is where it will be, such as
// https://example.com, for the picture that comes with a link to it.
import { $, file, gzipSync, Glob, SHA256, write } from "bun";

process.chdir(import.meta.dir);
process.env.CARGO_TARGET_DIR = `${import.meta.dir}/target`;

const text = (path) => file(path).text();

if (!(await file("engine/Cargo.toml").exists())) await $`git submodule update --init`;
if (!(await file("engine/data/raw/bigram-word.txt").exists())) await $`engine/data/fetch.sh`;
await $`cargo run --release --bin build-model -- data/raw data/customary.tsv data/names.tsv data/model.bin`.cwd("engine");
const target = "wasm32-unknown-unknown";
await $`cargo build --release --target ${target}`;

await $`rm -rf dist && cp -r page dist && rm dist/NotoSansMyanmar-OFL.txt dist/Sen-OFL.txt`;
await write("dist/engine.wasm", file(`target/${target}/release/neoburglish_web.wasm`));
await write("dist/model.bin.gz", gzipSync(await file("engine/data/model.bin").bytes(), { level: 9 }));

const licence = await text("LICENSE");
await write("dist/licences.txt", `neoburglish, https://github.com/khzaw/neoburglish

${licence}

Word counts from myWord, https://github.com/ye-kyaw-thu/myWord

${licence.replace(/^Copyright .*/m, "Copyright (c) 2021 Ye Kyaw Thu")}

Spacing and English words learned from Voice of America articles in Multilingual Open Text,
https://github.com/bltlab/mot, by Chester Palen-Michel, June Kim and
Constantine Lignos, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/


Noto Sans Myanmar font

${await text("page/NotoSansMyanmar-OFL.txt")}

Sen font

${await text("page/Sen-OFL.txt")}`);

const site = process.env.SITE ? `${process.env.SITE.replace(/\/$/, "")}/` : "";
const index = await text("page/index.html");
await write("dist/index.html", index.replace('content="preview.png"', () => `content="${site}preview.png"`));

// The service worker goes last, as it lists a hash of every other file.
const names = [...new Glob("*").scanSync("dist")].filter((name) => !["preview.png", "sw.js"].includes(name));
const files = {};
for (const name of names.sort()) {
  files[name] = SHA256.hash(await file(`dist/${name}`).bytes(), "hex").slice(0, 16);
}
await write("dist/sw.js", `const FILES = ${JSON.stringify(files, null, 2)};\n\n${await text("page/sw.js")}`);
console.log("dist is ready");
