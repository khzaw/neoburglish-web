# neoburglish-web

[Type Burmese with an English keyboard](https://neoburglish.khzaw.dev/).
neoburglish converts Burglish or Myanglish to Myanmar Unicode.
The [typing guide](https://neoburglish.khzaw.dev/typing-guide.html) shows common spellings and how to mix languages.

It runs the [neoburglish](https://github.com/khzaw/neoburglish) engine in the
browser. The Burmese appears below what you type, and English words in it stay in
English. Click or tap a word to change it, then copy the result.

It all works from the keyboard too:

| Key | What it does |
|---|---|
| Down | Opens the choices for the word just typed. In the middle of a text, Alt and Down do. |
| 1 to 9 | Takes the choice with that number. 2 is always the word in the other language. |
| Left, Right | Goes to the choices for the word next to it |
| Tab, Shift+Tab | Goes to the next or the previous underlined word, which are those it isn't sure of |
| Ctrl+Enter or ⌘ Return | Copies the Burmese |
| Ctrl or ⌘, held down | Shows the shortcuts until you let go |

Ctrl+A or ⌘A selects the Burmese, not the letters typed for it, and typing then
replaces it all. A drag from anywhere on the page selects the Burmese too.

Each word you change teaches it: the next time you type those letters after the
same word, your choice comes first. A borrowed word such as `photo` means the same
in English and in Burmese, so for those one choice counts everywhere. To start
over, choose "Forget my spelling" in the menu.

At the first letter the writing takes over the space of the intro, and its heading
goes up next to the name. Once you have copied something, the page opens that way.

Zen gives the whole page to the writing, with the Burmese beside it on wide
screens and on phones held sideways. Turn it on with its button, and the page
opens that way next time.

After the first visit it opens without a connection, and phones and computers can
install it as an app.

## Build

Needs [Bun](https://bun.com), Rust 1.85 or newer, `curl` and `sha256sum`.

```sh
git clone --recurse-submodules https://github.com/khzaw/neoburglish-web
cd neoburglish-web
rustup target add wasm32-unknown-unknown
bun run build
python3 -m http.server --directory dist
```

Then open <http://localhost:8000>. `dist` holds plain files that any web server
can serve.

Browsers keep the files for use offline. After a new build, the first reload
fetches what changed and the second one shows it.

`docker build -t neoburglish .` puts the page in a container that serves it on
port 8080. Every push to `master` that passes the tests publishes one as
`ghcr.io/khzaw/neoburglish`.

The canonical URL, link previews, structured data, `robots.txt` and `sitemap.xml`
use `https://neoburglish.khzaw.dev/` by default. When hosting elsewhere, build
with `SITE=https://example.com bun run build` or `docker build --build-arg SITE=https://example.com .`.
For the published container, set `SITE` in the repository's Actions variables.

The public site uses Cloudflare Web Analytics for visits, page views and
performance. Cloudflare adds its script to HTML at the edge and receives the
measurements at `/cdn-cgi/rum`. Typing and word choices stay in the browser.
Local builds include no analytics script or token.

## Test

The page's tests use what is in `dist` in a browser, so build first:

```sh
bun install
bunx playwright install chromium
bun run build
bun test
```

`cargo test` tests the bridge to the engine, and in `engine` it tests the engine.

## Files

| File | Job |
|---|---|
| `page/index.html`, `page/style.css` | The page |
| `page/typing-guide.html`, `page/typing-guide.css` | Examples and instructions |
| `page/app.js` | Typing, choosing words, Zen and copying |
| `page/worker.js` | Runs the engine without holding up typing |
| `page/sw.js` | Keeps the files for use offline |
| `src/lib.rs` | Lets JavaScript call the engine |
| `build.js` | Builds the page into `dist` |
| `tests/page.test.js` | Tests the built page in a browser |
| `tests/search.test.js` | Checks what crawlers can read without JavaScript |
| `engine` | The engine, as a submodule at a fixed version |
| `Dockerfile`, `sws.toml` | The container and its web server settings |

To move to the latest engine:

```sh
git submodule update --remote engine
bun run build
```

## Licence

The code is under the [MIT License](LICENSE). The fonts are under the SIL Open
Font License: [Noto Sans Myanmar](page/NotoSansMyanmar-OFL.txt) and
[Sen](page/Sen-OFL.txt).
