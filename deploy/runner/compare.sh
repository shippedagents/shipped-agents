#!/usr/bin/env bash
# Says how two builds of the runner's VM image differ, for CI's check that a commit always gives the same image: which
# of its files differ, and for the root filesystem, which files in it. It exits 1 when the builds differ, after saying
# how, and 0 when they are the same.
#
#   deploy/runner/compare.sh A B
#
# It mounts each rootfs.img read-only to compare their files, so it needs sudo when those differ.
set -euo pipefail

a=$1
b=$2
status=0
diff "$a/SHA256SUMS" "$b/SHA256SUMS" || status=1
if cmp -s "$a/image.json" "$b/image.json"; then :; else diff "$a/image.json" "$b/image.json" || true; fi
if cmp -s "$a/rootfs.img" "$b/rootfs.img"; then exit "$status"; fi
mounts=$(mktemp -d)
mkdir "$mounts/a" "$mounts/b"
sudo mount -o loop,ro,noload "$a/rootfs.img" "$mounts/a"
sudo mount -o loop,ro,noload "$b/rootfs.img" "$mounts/b"
trap 'sudo umount "$mounts/a" "$mounts/b"; rmdir "$mounts/a" "$mounts/b" "$mounts"' EXIT
echo "Files whose contents differ:"
sudo diff -rq --no-dereference "$mounts/a" "$mounts/b" | head -50 || true
echo "Files whose owner, mode or times differ:"
list() { sudo find "$1" -xdev -printf '%P %U:%G %m %T@ %s\n' | LC_ALL=C sort; }
diff <(list "$mounts/a") <(list "$mounts/b") | head -50 || true
exit 1
