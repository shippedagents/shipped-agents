# syntax=docker/dockerfile:1.7
# The desk's image. Both bases are pinned by digest, dependencies come from the lockfile with install scripts off, and
# the runtime is distroless: no shell, no package manager, a non-root user. Build it for linux/amd64 with the command in
# docs/release.md, push it, and put the pushed digest in the release file.
# The web app is built in its own stage, with the dev dependencies the build needs, and only its output is copied on.
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS web
WORKDIR /app
COPY package.json package-lock.json ./
# The registry sometimes drops a connection in the middle of an install (EIDLETIMEOUT). npm ci starts clean each time,
# so each install is tried up to three times, half a minute apart, before the build fails with npm's own error.
RUN for try in 1 2 3; do npm ci --ignore-scripts --no-audit --no-fund && break; [ "$try" = 3 ] && exit 1; sleep 30; done
COPY src ./src
COPY web ./web
COPY ops/build-web.ts ./ops/build-web.ts
RUN node --disable-warning=ExperimentalWarning ops/build-web.ts --out /web-dist

FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# viem, abitype and ox name typescript as an optional peer, so the lockfile marks it devOptional, and --omit=dev alone
# keeps the compiler and its native binary. No package the desk runs is optional.
RUN for try in 1 2 3; do npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && break; [ "$try" = 3 ] && exit 1; sleep 30; done && npm cache clean --force
COPY src ./src
# The desk scrubs a runner hire's secrets from its workroom's output with the very scrubber the workroom runs.
COPY workroom/scrub.ts ./workroom/scrub.ts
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
