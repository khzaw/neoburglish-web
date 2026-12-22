#!/usr/bin/env bash
# Builds the web page into web/dist. Needs data/model.bin; see README.md.
set -euo pipefail
cd "$(dirname "$0")/.."

target=wasm32-unknown-unknown
cargo build --release --package neoburglish-web --target "$target"

rm -rf web/dist
cp -r web/page web/dist
cp "target/$target/release/neoburglish_web.wasm" web/dist/engine.wasm
gzip -9 --no-name --stdout data/model.bin > web/dist/model.bin.gz
{
  printf 'neoburglish, https://github.com/khzaw/neoburglish\n\n'
  cat LICENSE
  printf '\n\nWord counts from myWord, https://github.com/ye-kyaw-thu/myWord\n\n'
  sed 's/^Copyright .*/Copyright (c) 2021 Ye Kyaw Thu/' LICENSE
  printf '\n\nNoto Sans Myanmar font\n\n'
  cat web/page/NotoSansMyanmar-OFL.txt
} > web/dist/licences.txt
rm web/dist/NotoSansMyanmar-OFL.txt
echo "web/dist is ready"
