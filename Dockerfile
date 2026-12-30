FROM rust:1-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends brotli curl ca-certificates
RUN rustup target add wasm32-unknown-unknown
COPY --from=oven/bun:1-slim /usr/local/bin/bun /usr/local/bin/
WORKDIR /app
COPY engine/data/fetch.sh engine/data/
RUN engine/data/fetch.sh
COPY . .
ARG SITE
RUN SITE="$SITE" bun run build
# Compressed once here, so the server has nothing to compress for each visitor.
RUN cd dist && for f in *.html *.js *.css *.svg *.txt *.xml *.wasm; do \
      brotli --keep --best "$f" && gzip --keep --best "$f" || exit 1; \
    done

FROM joseluisq/static-web-server:2-alpine
COPY --from=build /app/dist /public
COPY sws.toml /etc/sws.toml
ENV SERVER_PORT=8080 \
    SERVER_ROOT=/public \
    SERVER_CONFIG_FILE=/etc/sws.toml \
    SERVER_LOG_LEVEL=warn \
    SERVER_COMPRESSION=false \
    SERVER_COMPRESSION_STATIC=true \
    SERVER_HEALTH=true
