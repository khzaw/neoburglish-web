// Builds the page into dist/. SITE is its public address.
import { $, file, gzipSync, Glob, SHA256, write } from "bun";

process.chdir(import.meta.dir);
process.env.CARGO_TARGET_DIR = `${import.meta.dir}/target`;

const text = (path) => file(path).text();
const site = new URL(process.env.SITE || "https://neoburglish.khzaw.dev/");
if (!["http:", "https:"].includes(site.protocol) || site.username || site.password || /[?#]/.test(site.href)) {
  throw new Error("SITE must be a public HTTP or HTTPS URL without credentials, query or fragment");
}
if (!site.pathname.endsWith("/")) site.pathname += "/";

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

// HTML and XML escape ampersands. JSON-LD uses the URL as it is.
const escaped = Bun.escapeHTML(site.href);
const pages = ["", "typing-guide.html"];
for (const path of pages) {
  const name = path || "index.html";
  const html = (await text(`page/${name}`))
    .replaceAll("{{site}}", () => escaped)
    .replaceAll("{{siteUrl}}", () => site.href);
  await write(`dist/${name}`, html);
}
await write("dist/robots.txt", `User-agent: *
Allow: /

Sitemap: ${site}sitemap.xml
`);
await write("dist/sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map((path) => `  <url><loc>${escaped}${path}</loc></url>`).join("\n")}
</urlset>
`);

// Only cache files the app uses offline.
const skip = ["preview.png", "robots.txt", "sitemap.xml", "sw.js"];
const names = [...new Glob("*").scanSync("dist")].filter((name) => !skip.includes(name));
const files = {};
for (const name of names.sort()) {
  files[name] = SHA256.hash(await file(`dist/${name}`).bytes(), "hex").slice(0, 16);
}
await write("dist/sw.js", `const FILES = ${JSON.stringify(files, null, 2)};\n\n${await text("page/sw.js")}`);
console.log("dist is ready");
