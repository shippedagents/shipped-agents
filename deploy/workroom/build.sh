#!/usr/bin/env bash
# Builds the workroom image the one way whose id is the same on every machine for one commit, loads it into Docker as
# shipped-agents-workroom, and prints its id: the value for SA_SHELL_IMAGE. CI tests the image this builds, then builds
# it again with --no-cache and checks that the id did not change.
#
#   deploy/workroom/build.sh [--no-cache]
#
# What makes it the same: the base image and Debian's archive are pinned in the Dockerfile; BuildKit itself is pinned
# below by digest, in a builder of its own; every time in the image is the commit's (SOURCE_DATE_EPOCH, which the
# environment may set instead), with file times in the layers rewritten to it.
set -euo pipefail

BUILDKIT="moby/buildkit:v0.35.1@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c"
TAG="shipped-agents-workroom"

cd "$(dirname "$0")/../.."
no_cache=""
case "${1:-}" in
  "") ;;
  --no-cache) no_cache="--no-cache" ;;
  *) echo "usage: deploy/workroom/build.sh [--no-cache]" >&2; exit 2 ;;
esac

# A builder per BuildKit pin, so moving the pin never reuses a builder of another version.
builder="sa-workroom-${BUILDKIT##*sha256:}"
builder="${builder:0:24}"
docker buildx inspect "$builder" > /dev/null 2>&1 || docker buildx create --name "$builder" --driver docker-container --driver-opt "image=$BUILDKIT" > /dev/null

SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct)}"
export SOURCE_DATE_EPOCH
docker buildx build --builder "$builder" --platform linux/amd64 --build-arg SOURCE_DATE_EPOCH --provenance=false --sbom=false $no_cache \
  --file deploy/workroom/Dockerfile --output "type=docker,name=$TAG,rewrite-timestamp=true" workroom >&2
docker image inspect --format '{{.Id}}' "$TAG"
