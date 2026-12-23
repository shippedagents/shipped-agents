#!/usr/bin/env bash
# Builds the runner's VM image for linux/arm64 and prints its id: the SHA-256 of its SHA256SUMS, which a desk pins as
# SA_RUNNER_IMAGE. CI builds it on an arm64 runner, tests the guest inside it, and builds it again from scratch to
# compare.
#
#   deploy/runner/build.sh OUT [--no-cache]
#
# OUT gets rootfs.img, vmlinux, initrd.img, image.json and SHA256SUMS. The guest's files are also loaded into Docker as
# shipped-agents-runner, so the tests can run its supervisor and browser in a container as the VM would; with
# --no-cache every stage is built again and nothing is loaded.
#
# What makes it the same each time: the base image, Debian's archive and every download are pinned in the Dockerfile;
# BuildKit is pinned below by digest, in a builder of its own; every time in the image is the commit's
# (SOURCE_DATE_EPOCH, which the environment may set instead).
set -euo pipefail

BUILDKIT="moby/buildkit:v0.35.1@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c"
TAG="shipped-agents-runner"

usage() {
  echo "usage: deploy/runner/build.sh OUT [--no-cache]" >&2
  exit 2
}
[ $# -ge 1 ] || usage
out=$(mkdir -p "$1" && cd "$1" && pwd)
no_cache=""
case "${2:-}" in
  "") ;;
  --no-cache) no_cache="--no-cache" ;;
  *) usage ;;
esac
cd "$(dirname "$0")/../.."

builder="sa-runner-${BUILDKIT##*sha256:}"
builder="${builder:0:22}"
docker buildx inspect "$builder" > /dev/null 2>&1 || docker buildx create --name "$builder" --driver docker-container --driver-opt "image=$BUILDKIT" > /dev/null

SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct)}"
export SOURCE_DATE_EPOCH
build() {
  docker buildx build --builder "$builder" --platform linux/arm64 --build-arg SOURCE_DATE_EPOCH --provenance=false --sbom=false \
    --file deploy/runner/Dockerfile "$@" . >&2
}
# The image's own build takes the guest's stages from the builder's cache, so the guest loaded is the guest booted.
[ -n "$no_cache" ] || build --target guest --output "type=docker,name=$TAG,rewrite-timestamp=true"
rm -rf "${out:?}"/*
build $no_cache --target image --output "type=local,dest=$out"
sha256sum "$out/SHA256SUMS" | cut -d " " -f 1
