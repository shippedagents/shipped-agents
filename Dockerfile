# syntax=docker/dockerfile:1.7
# The desk's image. Both bases are pinned by digest, dependencies come from the lockfile with install scripts off, and
# the runtime is distroless: no shell, no package manager, a non-root user. Build it for linux/amd64 with the command in
# docs/release.md, push it, and put the pushed digest in the release file.
# The web app is built in its own stage, with the dev dependencies the build needs, and only its output is copied on.
FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8 AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY web ./web
COPY ops/build-web.ts ./ops/build-web.ts
RUN node --disable-warning=ExperimentalWarning ops/build-web.ts --out /web-dist

FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8 AS build
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# viem, abitype and ox name typescript as an optional peer, so the lockfile marks it devOptional, and --omit=dev alone
# keeps the compiler and its native binary. No package the desk runs is optional.
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src ./src
COPY skills ./skills
COPY --from=web /web-dist ./web/dist
RUN mkdir -p /data

FROM gcr.io/distroless/nodejs24-debian12:nonroot@sha256:14d42e2511532589a7c7e01a753667a74fcc96266e137e8125006b87b0c32d0a
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
# A new named volume takes the ownership of the image directory it is mounted on, so the volume starts writable for
# the desk's user while everything else stays read-only.
COPY --from=build --chown=65532:65532 /data /data
USER 65532:65532
EXPOSE 8080
CMD ["--disable-warning=ExperimentalWarning", "src/bin/desk.ts"]
