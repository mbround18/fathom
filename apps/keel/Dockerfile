# Keel server image (spec 055 T126). Build from the repo root:
#   make keel image    (or: docker build -f apps/keel/Dockerfile -t mbround18/keel:latest .)
# Web assets are copied beside the binary and served from KEEL_STATIC_DIR, never embedded.
# The server has no ansible-core: Ansible runs only in the host runners (constitution).
ARG RUST_VERSION=1.99.1

# Cache mounts keep downloads (crates, the pnpm store) across builds, so a build whose layers are
# invalidated (a lockfile change) only fetches what is new. They are BuildKit build cache:
# `make gc` caps it with the rest.

# ---- Rust: cargo-chef planner -> cook -> build, so dependency layers survive code changes
FROM rust:${RUST_VERSION}-trixie AS chef
RUN --mount=type=cache,id=keel-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=keel-cargo-git,target=/usr/local/cargo/git \
    cargo install cargo-chef --locked --version ^0.1
WORKDIR /src

FROM chef AS planner
COPY . .
RUN cargo chef prepare --recipe-path recipe.json

FROM chef AS builder
ENV CARGO_BUILD_JOBS=4
COPY --from=planner /src/recipe.json recipe.json
RUN --mount=type=cache,id=keel-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=keel-cargo-git,target=/usr/local/cargo/git \
    cargo chef cook --release -p keel-server --recipe-path recipe.json
COPY . .
# The runtime has no shell, so the data directory is made here and owned in its COPY below.
RUN --mount=type=cache,id=keel-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=keel-cargo-git,target=/usr/local/cargo/git \
    cargo build --release -p keel-server --bin keel \
    && mkdir -p /out/var/lib/keel

# ---- Runner release (055 T128, T149): what hosts fetch from /runner/latest/… (contracts/join.md).
# Static musl keel-runner, keel-executor and keel-relay (spec 067 T048) for x86_64 and aarch64,
# cross-built on the build platform with cargo-zigbuild: zig is the C
# compiler and linker for both musl targets, so no per-arch sysroot or emulation is needed. OpenSSL
# (webauthn-rs, via keel-trust) is built from source per target: keel-runner's `vendored-openssl`.
FROM chef AS runner-builder
ENV CARGO_BUILD_JOBS=4
# Pinned zig and its published sums (ziglang.org/download/index.json), per build-host arch.
RUN set -eu; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) sum=24aeeec8af16c381934a6cd7d95c807a8cb2cf7df9fa40d359aa884195c4716c ;; \
      aarch64) sum=f7a654acc967864f7a050ddacfaa778c7504a0eca8d2b678839c21eea47c992b ;; \
      *) echo "no pinned zig for build host $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/zig.tar.xz "https://ziglang.org/download/0.14.1/zig-$arch-linux-0.14.1.tar.xz"; \
    echo "$sum  /tmp/zig.tar.xz" | sha256sum -c --quiet -; \
    mkdir /opt/zig; \
    tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1; \
    rm /tmp/zig.tar.xz
ENV PATH=/opt/zig:$PATH
RUN --mount=type=cache,id=keel-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=keel-cargo-git,target=/usr/local/cargo/git \
    cargo install cargo-zigbuild --locked --version 0.24.1 \
    && rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
COPY --from=planner /src/recipe.json recipe.json
RUN --mount=type=cache,id=keel-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=keel-cargo-git,target=/usr/local/cargo/git \
    set -eu; \
    pkgs="-p keel-runner -p keel-relay"; \
    for arch in x86_64 aarch64; do \
      cargo chef cook --release --zigbuild --target "$arch-unknown-linux-musl" $pkgs \
        --features keel-runner/vendored-openssl --recipe-path recipe.json; \
    done
COPY . .
# The release directory: <arch>/<binary>, requirements.txt, keel_events.tar.gz (keel_events.py at
# its top level, byte-reproducible) and SHA256SUMS keyed by those same paths, which is how the
# Ansible roles key keel_runner_sha256 and keel_relay_sha256: keel-relay (spec 067 T048) is in the
# same SHA256SUMS. Neither binary links OpenSSL since 067 T067; the static check below fails the
# build if one starts to.
# REVISION (the commit, as on the server stage's label) is compiled in, so a runner or relay reports
# `<version>+<short commit>` and a rollout shows on the Hosts page. `make image` and
# `make keel-runner-release` pass the same value, so the image's runner files match the release.
ARG REVISION=
RUN --mount=type=cache,id=keel-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=keel-cargo-git,target=/usr/local/cargo/git \
    set -eu; \
    pkgs="-p keel-runner -p keel-relay"; bins="keel-runner keel-executor keel-relay"; \
    for arch in x86_64 aarch64; do \
      target="$arch-unknown-linux-musl"; \
      KEEL_BUILD_REVISION="$REVISION" cargo zigbuild --release --locked --target "$target" $pkgs --bins \
        --features keel-runner/vendored-openssl; \
      mkdir -p "/out/$arch"; \
      for bin in $bins; do \
        cp "target/$target/release/$bin" "/out/$arch/$bin"; \
        if readelf -d "/out/$arch/$bin" | grep -q NEEDED; then \
          echo "$arch/$bin is not static" >&2; exit 1; fi; \
      done; \
    done; \
    cp apps/keel/runner/ansible/requirements.txt /out/requirements.txt; \
    tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
      -C apps/keel/runner/ansible/callback -cf - keel_events.py | gzip -9n > /out/keel_events.tar.gz; \
    cd /out; \
    find . -type f | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum > /tmp/SHA256SUMS; \
    mv /tmp/SHA256SUMS SHA256SUMS

# Only the release files, so `docker build --target runner-dist --output type=local,dest=<dir>`
# (make keel keel-runner-release) exports exactly what the image serves.
FROM scratch AS runner-dist
COPY --from=runner-builder /out/ /

# ---- Web: one lockfile for the workspace; install only the Keel app and its packages
FROM node:26-trixie-slim AS web
ENV npm_config_store_dir=/pnpm-store
WORKDIR /src
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
# Node 26 no longer bundles corepack: install the pnpm that packageManager names.
RUN npm install -g --silent "$(node -p 'require("./package.json").packageManager')"
RUN --mount=type=cache,id=keel-pnpm-store,target=/pnpm-store \
    pnpm fetch
COPY packages/ ./packages/
COPY apps/keel/web/ ./apps/keel/web/
# `build` typechecks tests/unit too, and the template test imports the vectors shared with keel_core.
COPY specs/060-keel-enroll-settings/contracts/template-vectors.json ./specs/060-keel-enroll-settings/contracts/
# The in-app help (spec 063 R6) bundles the Keel guides, and tests/unit checks their anchors.
COPY docs/guides/keel/ ./docs/guides/keel/
RUN --mount=type=cache,id=keel-pnpm-store,target=/pnpm-store \
    pnpm install --offline --frozen-lockfile --filter @companion/keel-web... \
    && pnpm --filter @companion/keel-web build

# ---- Runtime: distroless cc (glibc, libgcc, libssl: webauthn-rs links OpenSSL), non-root as
# uid/gid 10001 (the keel_server Ansible role chowns the master key and TLS key to it).
# No shell and no curl, so there is no HEALTHCHECK here; compose orders start on the database.
FROM gcr.io/distroless/cc-debian13:nonroot AS server
# Build metadata (spec 061 R2). Empty means unknown: an untagged build has no VERSION, and a plain
# `docker build` (or compose's build) has no REVISION or CREATED. Keel refuses to start on a
# malformed value, so the defaults stay empty rather than placeholders. These live in this stage
# only, so changing them never invalidates the cargo-chef or build layers.
ARG VERSION=
ARG REVISION=
ARG CREATED=
ARG SOURCE=https://github.com/mbround18/fathom
LABEL org.opencontainers.image.title="keel" \
      org.opencontainers.image.description="Keel: the Ansible control plane bound to source control (server)" \
      org.opencontainers.image.source="${SOURCE}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=builder /src/target/release/keel /usr/local/bin/keel
COPY --from=builder --chown=10001:10001 /out/var/lib/keel /var/lib/keel
COPY --from=web /src/apps/keel/web/dist /usr/share/keel/web
# Served at /runner/latest/… from disk; operators pin hosts to this file's sums
# (docker run --rm mbround18/keel:<tag> cat /usr/share/keel/runner/SHA256SUMS).
COPY --from=runner-dist / /usr/share/keel/runner/
ENV KEEL_LISTEN=0.0.0.0:7830 \
    KEEL_RUNNER_LISTEN=0.0.0.0:7831 \
    KEEL_STATIC_DIR=/usr/share/keel/web \
    KEEL_RUNNER_DIST_DIR=/usr/share/keel/runner \
    KEEL_DATA_DIR=/var/lib/keel \
    KEEL_BUILD_VERSION=${VERSION} \
    KEEL_BUILD_REVISION=${REVISION} \
    KEEL_BUILD_DATE=${CREATED} \
    KEEL_BUILD_SOURCE=${SOURCE}
USER 10001:10001
EXPOSE 7830 7831
ENTRYPOINT ["/usr/local/bin/keel"]
