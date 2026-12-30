// Keeps the page's files on the device, so that it opens without a connection.
//
// build.js puts `FILES` above this: the name of each file, and a hash of what
// is in it. A new version fetches only the files that changed.

const HOME = new URL("./", location).pathname;
const keyFor = (name) => `${HOME}${name}?${FILES[name]}`;
const files = caches.open("files");

async function fill() {
  const cache = await files;
  await Promise.all(Object.keys(FILES).map(async (name) => {
    if (await cache.match(keyFor(name))) return;
    // Cloudflare only adds Web Analytics to requests that accept HTML.
    const url = HOME + (name === "index.html" ? "" : name);
    const response = await fetch(url, name.endsWith(".html") ? { headers: { Accept: "text/html" } } : {});
    if (!response.ok) throw new Error(`${name}: ${response.status}`);
    await cache.put(keyFor(name), response);
  }));
}

async function tidy() {
  const cache = await files;
  const wanted = new Set(Object.keys(FILES).map((name) => new URL(keyFor(name), location).href));
  for (const { url } of await cache.keys()) if (!wanted.has(url)) await cache.delete(url);
}

addEventListener("install", (event) => event.waitUntil(fill()));
addEventListener("activate", (event) => event.waitUntil(tidy()));

// A page that has all its files says when a new version may take over. Sooner,
// and it could get some files from each.
addEventListener("message", () => skipWaiting());

addEventListener("fetch", (event) => {
  const { origin, pathname } = new URL(event.request.url);
  const name = pathname.slice(HOME.length) || "index.html";
  if (event.request.method !== "GET" || origin !== location.origin || !Object.hasOwn(FILES, name)) return;
  event.respondWith(
    files.then((cache) => cache.match(keyFor(name))).then((kept) => kept ?? fetch(event.request)),
  );
});
