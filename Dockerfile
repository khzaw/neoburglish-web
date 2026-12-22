FROM rust:1-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates
RUN rustup target add wasm32-unknown-unknown
WORKDIR /app
COPY engine/data/fetch.sh engine/data/
RUN engine/data/fetch.sh
COPY . .
RUN ./build.sh

FROM joseluisq/static-web-server:2-alpine
COPY --from=build /app/dist /public
COPY sws.toml /etc/sws.toml
ENV SERVER_PORT=8080 \
    SERVER_ROOT=/public \
    SERVER_CONFIG_FILE=/etc/sws.toml \
    SERVER_LOG_LEVEL=warn \
    SERVER_COMPRESSION=true \
    SERVER_HEALTH=true
