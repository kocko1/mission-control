# Sandbox image. No secrets, no provider CLIs: only toolchains and the "hand".
FROM node:24-bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ripgrep curl ca-certificates python3 python3-pip python3-venv make g++ procps jq unzip \
  && rm -rf /var/lib/apt/lists/* \
  && npm i -g pnpm@10 bun@1 && npm cache clean --force \
  && pip install --break-system-packages --no-cache-dir uv pytest ruff
RUN usermod -l agent -d /home/agent -m node && groupmod -n agent node \
  && mkdir -p /work && chown agent:agent /work
COPY hand.mjs /opt/uao/hand.mjs
ENV PIP_BREAK_SYSTEM_PACKAGES=1 PIP_DISABLE_PIP_VERSION_CHECK=1 NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false CI=1
USER agent
WORKDIR /work
CMD ["sleep", "infinity"]

# Optional: docker build --target rust -t uao-worker-rust
FROM base AS rust
USER root
COPY --from=rust:1-slim-bookworm /usr/local/cargo /usr/local/cargo
COPY --from=rust:1-slim-bookworm /usr/local/rustup /usr/local/rustup
ENV RUSTUP_HOME=/usr/local/rustup PATH=/usr/local/cargo/bin:$PATH CARGO_HOME=/home/agent/.cargo
USER agent
RUN mkdir -p /home/agent/.cargo && printf '[source.crates-io]\nreplace-with = "uao"\n[source.uao]\nregistry = "sparse+http://gateway:3142/"\n' > /home/agent/.cargo/config.toml
