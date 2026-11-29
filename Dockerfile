# syntax=docker/dockerfile:1.7
# The desk's image. Both bases are pinned by digest, dependencies come from the lockfile with install scripts off, and
# the runtime is distroless: no shell, no package manager, a non-root user. Build it for linux/amd64 with the command in
# docs/release.md, push it, and put the pushed digest in the release file.
# The web app is built in its own stage, with the dev dependencies the build needs, and only its output is copied on.
FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY web ./web
COPY ops/build-web.ts ./ops/build-web.ts
RUN node --disable-warning=ExperimentalWarning ops/build-web.ts --out /web-dist

FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS build
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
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
