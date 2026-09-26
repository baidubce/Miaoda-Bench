ARG JUDGE_RUNTIME_IMAGE=code-arena-judge:0.4-codex-0.142.5
ARG NODE_VERSION=22.20.0
ARG IMAGE_VERSION=0.1.0
ARG SOURCE_COMMIT=0000000000000000000000000000000000000000
ARG NPM_REGISTRY=https://registry.npmjs.org

FROM node:${NODE_VERSION}-bookworm-slim AS bench-base
ARG TARGETARCH
RUN test "${TARGETARCH}" = "amd64" \
    && apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git make g++ procps sqlite3 tar unzip tini \
    && rm -rf /var/lib/apt/lists/*

FROM bench-base AS bench-builder
ARG NPM_REGISTRY
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund --registry="${NPM_REGISTRY}"
COPY tsconfig.json tsconfig.build.json vitest.config.ts ./
COPY Dockerfile docker-compose.yml .env.example ./
COPY .github ./.github
COPY docker ./docker
COPY scripts ./scripts
COPY src ./src
COPY tests ./tests
COPY templates ./templates
COPY benchmark ./benchmark
COPY configs/judge ./configs/judge
COPY config.example.yaml ./
RUN npm run check
RUN npm prune --omit=dev

FROM bench-base AS runtime-base
ENV NODE_ENV=production
RUN useradd --uid 10001 --create-home --home-dir /home/bench bench
WORKDIR /app
COPY docker/entrypoint.sh /usr/local/bin/code-arena-entrypoint
RUN chmod 0755 /usr/local/bin/code-arena-entrypoint \
    && mkdir -p /work /output \
    && chown -R bench:bench /work /output /home/bench
USER bench
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/code-arena-entrypoint"]
CMD ["help"]

FROM runtime-base AS bench
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl python3 \
    && rm -rf /var/lib/apt/lists/*
USER bench
ARG IMAGE_VERSION
ARG SOURCE_COMMIT
LABEL org.opencontainers.image.title="Code Arena Bench" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${SOURCE_COMMIT}" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=bench-builder /build/dist ./dist
COPY --from=bench-builder /build/node_modules ./node_modules
COPY --from=bench-builder /build/package.json ./package.json
COPY --from=bench-builder /build/templates ./templates
COPY --from=bench-builder /build/benchmark ./benchmark

FROM ${JUDGE_RUNTIME_IMAGE} AS judge-runtime

FROM judge-runtime AS judge-builder
ARG NPM_REGISTRY
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund --registry="${NPM_REGISTRY}"
COPY tsconfig.json tsconfig.build.json vitest.config.ts ./
COPY Dockerfile docker-compose.yml .env.example ./
COPY .github ./.github
COPY docker ./docker
COPY scripts ./scripts
COPY src ./src
COPY tests ./tests
COPY templates ./templates
COPY benchmark ./benchmark
COPY configs/judge ./configs/judge
COPY config.example.yaml ./
RUN npm run check
RUN npm prune --omit=dev

FROM judge-runtime AS judge
ARG SOURCE_COMMIT
ARG IMAGE_VERSION
USER root
WORKDIR /app
RUN rm -rf /app/dist /app/node_modules /app/templates /app/benchmark /opt/code-arena-judge-skills
COPY --from=judge-builder /build/dist ./dist
COPY --from=judge-builder /build/node_modules ./node_modules
COPY --from=judge-builder /build/package.json ./package.json
COPY --from=judge-builder /build/templates ./templates
COPY --from=judge-builder /build/benchmark ./benchmark
COPY docker/judge/skills /opt/code-arena-judge-skills
LABEL org.opencontainers.image.title="Code Arena Judge" \
      org.opencontainers.image.version="${IMAGE_VERSION}" \
      org.opencontainers.image.revision="${SOURCE_COMMIT}"

FROM bench AS final
