#!/bin/bash
# Copies what a runner keeps between installs, its keys, its settings and its VM images, out of the runner's folder
# into a new folder for the operator:
#
#   copy-back.sh <runner folder> <new folder> <user> <group>
#
# uninstall-user.sh runs it as root, once no process of the runner's user is left. The runner's user owned that folder,
# so nothing in it is trusted: a symlink, a hard-linked file or an odd name anywhere it copies from refuses the whole
# copy before anything is copied, so a runner that was taken over cannot hand the operator a link to a file such as
# /etc/sudoers. Every file is a new copy in a new folder, owned by the operator. The rest stays behind and goes with the
# runner's home: state.json, whose processes the operator's runner would signal on its next start, the jobs, tmp and
# anything else.
set -euo pipefail

die() {
  printf 'copy-back: %s\n' "$*" >&2
  exit 1
}

[ $# = 4 ] || die "Usage: copy-back.sh <runner folder> <new folder> <user> <group>"
src=$1
dst=$2
owner=$3:$4

there() { [ -e "$1" ] || [ -L "$1" ]; }
plain_dir() { if [ -L "$1" ] || [ ! -d "$1" ]; then die "$1 is not a plain folder; nothing was copied."; fi; }
plain_file() {
  if [ -L "$1" ] || [ ! -f "$1" ]; then die "$1 is not a plain file; nothing was copied."; fi
  [ "$(stat -f %l "$1")" = 1 ] || die "$1 has another hard link; nothing was copied."
}

plain_dir "$src"
! there "$dst" || die "$dst is already there; nothing was copied."
plain_dir "$src/keys"
files=
for key in sign.pem seal.pem desk.secret; do
  there "$src/keys/$key" || die "$src/keys/$key is missing; nothing was copied."
  plain_file "$src/keys/$key"
  files="$files keys/$key"
done
if there "$src/config.json"; then
  plain_file "$src/config.json"
  files="$files config.json"
fi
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
      plain_file "$file"
      files="$files images/$name/${file##*/}"
    done < <(find "$image" -mindepth 1 -maxdepth 1 -print0)
  done < <(find "$src/images" -mindepth 1 -maxdepth 1 -print0)
fi

made() {
  chown -h "$owner" "$1"
  chmod "$2" "$1"
}
mkdir "$dst" "$dst/keys" "$dst/images"
for dir in "$dst" "$dst/keys" "$dst/images"; do made "$dir" 700; done
for name in $images; do mkdir "$dst/images/$name"; done
count=0
for file in $files; do
  # A clone where the disk allows it: an image's root file system is gigabytes.
  cp -c "$src/$file" "$dst/$file" 2>/dev/null || cp "$src/$file" "$dst/$file"
  case $file in images/*) made "$dst/$file" 444 ;; *) made "$dst/$file" 600 ;; esac
  count=$((count + 1))
done
for name in $images; do made "$dst/images/$name" 555; done
printf '  copied %s files into %s\n' "$count" "$dst"
