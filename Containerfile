# --- frontend ---------------------------------------------------------------
FROM node:26-bookworm AS ui-builder
WORKDIR /usr/src/acta/ui

COPY ui/package.json ui/package-lock.json ./
RUN npm ci

COPY ./ui/ ./
RUN npm run build

# --- backend ----------------------------------------------------------------
# `duckdb` links against the prebuilt shared library that the crate's
# `download-lib` feature fetches, so the dependency layer holds the Rust crates
# but no DuckDB compile. The library is copied to the runtime stage below.
#
# No `--mount=type=cache`: the registry and `target/` live in the priming layer
# below, which the next RUN inherits. A layer is fixed once built, while a cache
# mount is writable by every build step and outlives the build, so a killed or
# overlapping build can leave a truncated crate behind.
FROM rust:bookworm AS builder
WORKDIR /usr/src/acta/service

COPY service/Cargo.toml service/Cargo.lock ./
# Prime the dependency layer with a throwaway binary, so a source-only change
# does not invalidate the dependency layer. Cargo 1.100's own
# `cargo::unused_dependencies` lint would flag every direct dependency here; allow
# it in a temporary copy of the manifest, then restore the real one so the real
# build still reports a genuinely unused dependency.
RUN cp Cargo.toml Cargo.toml.prime \
    && printf '\n[lints.cargo]\nunused_dependencies = "allow"\n' >> Cargo.toml \
    && mkdir -p src \
    && printf 'fn main() {}\n' > src/main.rs \
    && cargo build --release \
    && rm -rf src \
    && mv Cargo.toml.prime Cargo.toml
# The build script downloads the library into target/duckdb-download and links
# against it; the runtime stage needs the same file.
RUN cp "$(find target/duckdb-download -name libduckdb.so -print -quit)" /tmp/libduckdb.so

COPY service/src ./src
# The `touch` is load-bearing. COPY keeps the build context's mtimes, which are
# older than the fingerprints the priming build above recorded, so cargo treats
# the package as fresh, skips the rebuild, and /tmp/acta stays the throwaway
# binary from that layer — a container that exits 0 before logging anything.
# The size check fails the build loudly if that ever happens again.
RUN find src -exec touch {} + \
    && cargo build --release \
    && cp target/release/acta /tmp/acta \
    && test "$(stat -c %s /tmp/acta)" -gt 1000000

# --- runtime ----------------------------------------------------------------
FROM debian:bookworm-slim AS runtime

# `fontconfig` plus DejaVu are the chart's typeface: plotters resolves
# "sans-serif" through fontconfig, and slim ships neither.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libstdc++6 fontconfig fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src/app
COPY --from=builder /tmp/acta /usr/local/bin/acta
COPY --from=builder /tmp/libduckdb.so /usr/local/lib/libduckdb.so
COPY --from=ui-builder /usr/src/acta/ui/dist ./ui/dist
RUN mkdir -p tiles

ENV ACTA_ADDR=0.0.0.0:8080 \
    ACTA_DATA_DIR=/data \
    ACTA_UI_DIR=/usr/src/app/ui/dist \
    ACTA_TILES_DIR=/usr/src/app/tiles \
    LD_LIBRARY_PATH=/usr/local/lib \
    HOME=/tmp

# Numeric on purpose: no `/etc/passwd` entry is needed for a process that only
# reads its own files, and nothing here wants a login shell. The quadlet runs
# with `UserNS=keep-id:uid=1000,gid=1000`, so uid 1000 *is* the deploying user on
# the host — which is who already owns the data volume.
USER 1000:1000

EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/acta"]
