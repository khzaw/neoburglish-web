#!/usr/bin/env bash
# Builds the page into dist/. SITE is where it will be, such as
# https://example.com, for the picture that comes with a link to it.
set -euo pipefail
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="$PWD/target"

[ -e engine/Cargo.toml ] || git submodule update --init
[ -e engine/data/raw/bigram-word.txt ] || engine/data/fetch.sh
(
  cd engine
  cargo run --release --bin build-model -- \
    data/raw data/customary.tsv data/names.tsv data/model.bin
)
target=wasm32-unknown-unknown
cargo build --release --target "$target"

rm -rf dist
cp -r page dist
cp "target/$target/release/neoburglish_web.wasm" dist/engine.wasm
gzip -9 --no-name --stdout engine/data/model.bin > dist/model.bin.gz
{
  printf 'neoburglish, https://github.com/khzaw/neoburglish\n\n'
  cat LICENSE
  printf '\n\nWord counts from myWord, https://github.com/ye-kyaw-thu/myWord\n\n'
  sed 's/^Copyright .*/Copyright (c) 2021 Ye Kyaw Thu/' LICENSE
  printf '\n\nSpacing learned from Voice of America articles in Multilingual Open Text,\n'
  printf 'https://github.com/bltlab/mot, by Chester Palen-Michel, June Kim and\n'
  printf 'Constantine Lignos, CC BY 4.0, https://creativecommons.org/licenses/by/4.0/\n'
  printf '\n\nNoto Sans Myanmar font\n\n'
  cat page/NotoSansMyanmar-OFL.txt
  printf '\n\nSen font\n\n'
  cat page/Sen-OFL.txt
} > dist/licences.txt
sed "s|content=\"preview.png\"|content=\"${SITE:+${SITE%/}/}preview.png\"|" page/index.html > dist/index.html
rm dist/*-OFL.txt dist/sw.js
files=$(cd dist && sha256sum -- * | awk '$2 != "preview.png" { printf "  \"%s\": \"%.16s\",\n", $2, $1 }')
{
  printf 'const FILES = {\n%s\n};\n\n' "$files"
  cat page/sw.js
} > dist/sw.js
echo "dist is ready"
