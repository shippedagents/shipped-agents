#!/bin/bash
# Copies what a runner keeps between installs, its keys, its settings and its VM images, out of the runner's folder
# into a new folder for the operator:
#
#   copy-back.sh [--check] <runner folder> <new folder> <user> <group>
#
# uninstall-user.sh runs it as root, once no process of the runner's user is left; --check runs every check and copies
# nothing, for the undo's dry run. The runner's user owned that folder, so nothing in it is trusted: a symlink, a
# hard-linked file or an odd name anywhere it copies from refuses the whole copy before anything is copied, so a runner
# that was taken over cannot hand the operator a link to a file such as /etc/sudoers. Every file is a new copy, owned
# by the operator, with no extended attributes and no ACL, in a temporary folder renamed to the new folder only once the
# copy is whole. The rest stays behind and goes with the runner's home: state.json, whose processes the operator's
# runner would signal on its next start, the jobs, tmp and anything else.
set -euo pipefail

die() {
  printf 'copy-back: %s\n' "$*" >&2
  exit 1
}

check=0
if [ "${1:-}" = --check ]; then
  check=1
  shift
fi
[ $# = 4 ] || die "Usage: copy-back.sh [--check] <runner folder> <new folder> <user> <group>"
src=$1
dst=$2
owner=$3:$4

there() { [ -e "$1" ] || [ -L "$1" ]; }
plain_dir() { if [ -L "$1" ] || [ ! -d "$1" ]; then die "$1 is not a plain folder; nothing was copied."; fi; }
plain_file() {
  if [ -L "$1" ] || [ ! -f "$1" ]; then die "$1 is not a plain file; nothing was copied."; fi
  if [ "$(stat -f %l "$1")" != 1 ]; then die "$1 has another hard link; nothing was copied."; fi
}

plain_dir "$src"
! there "$dst" || die "$dst is already there; nothing was copied."
plain_dir "$src/keys"
files=
count=0
take() {
  plain_file "$src/$1"
  files="$files $1"
  count=$((count + 1))
}
for key in sign.pem seal.pem desk.secret; do
  there "$src/keys/$key" || die "$src/keys/$key is missing; nothing was copied."
  take "keys/$key"
done
if there "$src/config.json"; then take config.json; fi
images=
if there "$src/images"; then
  plain_dir "$src/images"
  while IFS= read -r -d '' image; do
    name=${image##*/}
    # A half-added image has a temporary name and is left behind.
    [[ $name =~ ^[0-9a-f]{64}$ ]] || continue
    plain_dir "$image"
    images="$images $name"
    while IFS= read -r -d '' file; do
      [[ ${file##*/} =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "$file is not a name an image holds; nothing was copied."
      take "images/$name/${file##*/}"
    done < <(find "$image" -mindepth 1 -maxdepth 1 -print0)
  done < <(find "$src/images" -mindepth 1 -maxdepth 1 -print0)
fi
if [ "$check" = 1 ]; then
  printf '  would copy %s files into %s\n' "$count" "$dst"
  exit 0
fi

tmp=$(dirname "$dst")/.$(basename "$dst").copying-$$
# Its files are this run's own copies, so their flags can go before they do.
trap 'chflags -R -P 0 "$tmp" 2>/dev/null; rm -rf "$tmp"' EXIT
# The operator's own, with its mode, and nothing the runner set on the original: no file flags, no extended attributes,
# no ACL. A clone keeps the original's flags, and an immutable one would stop the chown, so they are cleared first; one
# that stays immutable or append-only is refused. macOS keeps com.apple.provenance, which no process sets by choice;
# any other attribute left is refused.
made() {
  chflags -h 0 "$1" 2>/dev/null || true
  local flags
  flags=$(stat -f %Xf "$1")
  if (( 0x$flags & 0x60006 )); then die "$1 kept an immutable or append-only flag after copying; nothing was copied."; fi
  chown -h "$owner" "$1"
  chmod "$2" "$1"
  chmod -N "$1"
  xattr -c "$1" 2>/dev/null || true
  # Read first, then searched: grep -q in a pipe may stop xattr early, and pipefail would then hide what it found.
  local attrs
  attrs=$(xattr "$1") || die "Could not read the extended attributes of $1; nothing was copied."
  if [ -n "$attrs" ] && grep -qvx com.apple.provenance <<<"$attrs"; then die "$1 kept extended attributes after copying; nothing was copied."; fi
}
mkdir "$tmp" "$tmp/keys" "$tmp/images"
for dir in "$tmp" "$tmp/keys" "$tmp/images"; do made "$dir" 700; done
for name in $images; do mkdir "$tmp/images/$name"; done
for file in $files; do
  # A clone where the disk allows it: an image's root file system is gigabytes.
  cp -c "$src/$file" "$tmp/$file" 2>/dev/null || cp "$src/$file" "$tmp/$file"
  case $file in images/*) made "$tmp/$file" 444 ;; *) made "$tmp/$file" 600 ;; esac
done
for name in $images; do made "$tmp/images/$name" 555; done
# Onto a folder that appeared meanwhile, mv would move the copy inside it.
! there "$dst" || die "$dst appeared while copying; nothing was copied."
mv "$tmp" "$dst"
trap - EXIT
printf '  copied %s files into %s\n' "$count" "$dst"
