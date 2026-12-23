#!/bin/bash
# Undoes install-user.sh: stops and removes the LaunchDaemon, copies the runner's keys, settings and VM images back into
# a new folder in the operator's home (copy-back.sh says what it refuses and leaves behind), and removes the runner's
# root-owned files, its user, its group and its home, its logs with it. The runner then stays stopped: it serves a real
# desk only as its own user, so install-user.sh is how it serves again. Run with sudo from the operator's account:
#
#   sudo deploy/runner/macos/uninstall-user.sh --node "$(command -v node)"
#
# --dry-run prints every command that would change something, and changes nothing. Run again, it does only what is not
# done yet.
set -euo pipefail

RUNNER_USER=_shippedrunner
RUNNER_HOME=/private/var/$RUNNER_USER
PREFIX=/usr/local/libexec/shipped-runner
LABEL=com.shippedagents.runner
DAEMON=/Library/LaunchDaemons/$LABEL.plist
VFKIT_DEFAULT=/opt/homebrew/bin/vfkit
HERE=$(cd "$(dirname "$0")" && pwd)

dry=0
node=
to=

usage() {
  cat >&2 <<'EOF'
Usage: sudo uninstall-user.sh --node <node> [--to <dir>] [--dry-run]

  --node     a node of the account running sudo, which edits the copied settings
  --to       the new folder for the runner's keys, settings and images (default ~/.shipped-runner of that account)
  --dry-run  print what would change, change nothing
EOF
}

die() {
  printf 'uninstall-user: %s\n' "$*" >&2
  exit 1
}
note() { printf '  %s\n' "$*"; }
run() {
  printf '+'
  printf ' %q' "$@"
  printf '\n'
  if [ "$dry" = 0 ]; then "$@"; fi
}

while [ $# -gt 0 ]; do
  case $1 in
    --node) node=${2:?--node takes a file}; shift 2 ;;
    --to) to=${2:?--to takes a folder}; shift 2 ;;
    --dry-run) dry=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage; exit 64 ;;
  esac
done

[ "$(uname -s)" = Darwin ] || die "This undoes a runner's move on macOS."
if [ "$dry" = 0 ] && [ "$(id -u)" != 0 ]; then die "Run it with sudo."; fi
owner=${SUDO_USER:-}
if [ -z "$owner" ]; then
  [ "$dry" = 1 ] || die "Run it with sudo from the operator's account."
  owner=$(id -un)
fi
[ "$owner" != root ] || die "Run it with sudo from the operator's account, not as root."
owner_group=$(id -gn "$owner")
owner_home=$(dscl . -read "/Users/$owner" NFSHomeDirectory | awk '{print $2}')
to=${to:-$owner_home/.shipped-runner}
source=$RUNNER_HOME/.shipped-runner
if [ -z "$node" ] || [ ! -x "$node" ]; then die "There is no node at '${node}'. Pass your own: --node \"\$(command -v node)\""; fi
node=$(realpath "$node")
case $node in "$PREFIX"/*) die "That node goes with the runner's user. Pass your own: --node \"\$(command -v node)\"" ;; esac

# Runs a command as the operator, from /, with nothing of this session's environment.
as_owner() { (cd / && sudo -u "$owner" env -i HOME="$owner_home" PATH=/usr/bin:/bin "$@"); }

if [ ! -e "$DAEMON" ] && ! id "$RUNNER_USER" >/dev/null 2>&1 && [ ! -e "$PREFIX" ] && [ ! -e "$RUNNER_HOME" ]; then
  echo "The runner's own user is not installed: nothing to undo."
  exit 0
fi

echo "The LaunchDaemon"
if launchctl print "system/$LABEL" >/dev/null 2>&1; then run launchctl bootout "system/$LABEL"; else note "not loaded"; fi
if [ -e "$DAEMON" ]; then run rm -f "$DAEMON"; else note "no $DAEMON"; fi

# With the daemon stopped, what may still run as the runner's user is macOS's own helpers for it, which a VM starts and
# leaves for a while (the agents of that user's launchd domain, the Virtualization service), and anything the daemon
# left. The user is the runner's alone, so all of it stops: its launchd domain first, then each process left, by pid.
echo "What still runs as $RUNNER_USER"
if uid=$(id -u "$RUNNER_USER" 2>/dev/null); then
  # It stops every process of this uid, so only for the user install-user.sh made: an id from 400 to 499 that no other
  # user has.
  if [ "$uid" -lt 400 ] || [ "$uid" -gt 499 ]; then die "$RUNNER_USER has id $uid, outside 400 to 499 where install-user.sh makes it, so none of its processes were stopped. Remove it by hand, then run this again."; fi
  holders=$(dscl . -search /Users UniqueID "$uid" | awk '/UniqueID = \(/ {print $1}' | sort -u | tr '\n' ' ')
  [ "$holders" = "$RUNNER_USER " ] || die "Id $uid belongs to ${holders:-no user dscl names}, not to $RUNNER_USER alone, so none of its processes were stopped. Remove the others or the runner's user by hand, then run this again."
  left_of() { { pgrep -U "$uid" || true; } | tr '\n' ' '; }
  named() {
    local pid
    for pid in "$@"; do printf '%s (%s) ' "$pid" "$(ps -o comm= -p "$pid" 2>/dev/null || echo gone)"; done
  }
  settled() {
    local second
    for second in 1 2 3 4 5 6 7 8 9 10; do
      [ -n "$(left_of)" ] || return 0
      [ "$second" = 10 ] || sleep 1
    done
    return 1
  }
  left=$(left_of)
  # The pids are digits and spaces, split on purpose.
  # shellcheck disable=SC2086,SC2046
  if [ -z "$left" ]; then
    note "nothing"
  elif [ "$dry" = 1 ]; then
    note "running now, the daemon's own among them: $(named $left)"
    run launchctl bootout "user/$uid"
    note "then for each process still left after 10 seconds, and with KILL after 10 more:"
    for pid in $left; do run kill -TERM "$pid"; done
  else
    run launchctl bootout "user/$uid" 2>/dev/null || true
    if ! settled; then
      left=$(left_of)
      note "still running: $(named $left)"
      for pid in $left; do run kill -TERM "$pid" 2>/dev/null || true; done
      if ! settled; then
        for pid in $(left_of); do run kill -KILL "$pid" 2>/dev/null || true; done
        settled || die "Processes of $RUNNER_USER still run: $(named $(left_of)). Stop them, then run this again."
      fi
    fi
  fi
else
  note "no user $RUNNER_USER"
fi

# Whether $to holds the runner's own keys, byte for byte: only then does the runner's home go.
same_keys() {
  local key
  for key in sign.pem seal.pem desk.secret; do
    cmp -s "$source/keys/$key" "$to/keys/$key" || return 1
  done
}

echo "The runner's keys, settings and images, copied to $to"
[ ! -L "$RUNNER_HOME" ] || die "$RUNNER_HOME is a symlink; nothing was copied."
if [ -e "$to" ] || [ -L "$to" ]; then
  # A run cut short after the copy, or a folder of the operator's: told apart by its keys before the home goes.
  [ ! -L "$to" ] || die "$to is a symlink. Move it aside, then run this again."
  note "$to is already there; its keys are compared with the runner's before the runner's home goes"
  if [ "$dry" = 1 ]; then
    if [ ! -e "$source" ]; then
      note "the runner's folder is gone: this is a run that stopped after the copy, and the rest would go"
    elif [ ! -r "$source/keys" ] || [ ! -x "$source/keys" ]; then
      note "the runner's keys are not readable here; run the dry run with sudo to see whether they match"
    elif same_keys; then
      note "they match: the runner's home would go"
    else
      note "they differ: the undo would stop here and change nothing more"
    fi
  fi
elif [ "$dry" = 1 ]; then
  # The copy's own checks, copying nothing: what it would copy, or what it would refuse.
  if [ -r "$source" ] && [ -x "$source" ]; then
    "$HERE/copy-back.sh" --check "$source" "$to" "$owner" "$owner_group"
  else
    note "the runner's folder is not readable here; run the dry run with sudo to see what the copy would take or refuse"
  fi
elif [ -e "$source" ] || [ -L "$source" ]; then
  run "$HERE/copy-back.sh" "$source" "$to" "$owner" "$owner_group"
else
  die "The runner's folder is neither in $source nor copied to $to."
fi
if [ "$dry" = 0 ] && [ -e "$source" ] && ! same_keys; then die "The keys in $to are not the runner's in $source, so nothing more was changed. Move $to aside, then run this again."; fi
config=$to/config.json
vfkit_now=
if [ -f "$config" ]; then vfkit_now=$("$node" -p 'try { JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).vfkit ?? "" } catch { "" }' "$config"); fi
if [ "$vfkit_now" = "$PREFIX/vfkit" ]; then
  printf '+ set vfkit back to the default, %s, in %s\n' "$VFKIT_DEFAULT" "$config"
  if [ "$dry" = 0 ]; then
    as_owner "$node" -e '
      const fs = require("fs");
      const path = process.argv[1];
      const { vfkit, ...config } = JSON.parse(fs.readFileSync(path, "utf8"));
      fs.writeFileSync(path + ".tmp", JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(path + ".tmp", path);' "$config"
  fi
fi

echo "The runner's files, user, group and home"
# A runner that was taken over could set an immutable or append-only flag on something in its home, and the rm at the
# end would stop halfway. Before anything goes, the flags come off what is the runner's own: its folders, and files of
# its with one link. A hard link may be someone else's file, so it keeps its flag, and any flag left stops the undo here
# with the home whole.
FLAGS=uchg,uappnd,schg,sappnd
if [ -d "$RUNNER_HOME" ] && [ ! -L "$RUNNER_HOME" ]; then
  runner_uid=${uid:-}
  if [ -z "$runner_uid" ]; then
    # The user is gone from a run cut short: the home's owner is the uid it had, if it is one install-user.sh gives.
    runner_uid=$(stat -f %u "$RUNNER_HOME")
    if [ "$runner_uid" -lt 400 ] || [ "$runner_uid" -gt 499 ]; then runner_uid=; fi
  fi
  kept=
  while IFS= read -r -d '' path; do
    read -r links owner <<<"$(stat -f '%l %u' "$path")"
    if [ -n "$runner_uid" ] && [ "$owner" = "$runner_uid" ] && { [ "$links" = 1 ] || { [ -d "$path" ] && [ ! -L "$path" ]; }; }; then
      run chflags -h 0 "$path"
    else
      kept="$kept$path"$'\n'
    fi
  done < <(find "$RUNNER_HOME" -xdev -flags "+$FLAGS" -print0)
  if [ -n "$kept" ]; then
    list=$(printf '%s' "$kept" | head -5 | tr '\n' ' ')
    list=${list% }
    if [ "$dry" = 1 ]; then
      note "would stop here, the home whole: these keep an immutable or append-only flag, as hard links or not the runner's: $list"
    else
      die "These keep an immutable or append-only flag, as hard links or files not the runner's: $list. The runner's home was left whole. Check what each is, clear its flag with chflags, then run this again."
    fi
  fi
  if [ "$dry" = 0 ] && left=$(find "$RUNNER_HOME" -xdev -flags "+$FLAGS" | head -5 | tr '\n' ' ') && [ -n "$left" ]; then
    die "These kept an immutable or append-only flag after it was cleared: ${left% }. The runner's home was left whole. Clear the flag with chflags, then run this again."
  fi
fi
made=
if [ -f "$PREFIX/made-folders" ]; then made=$(cat "$PREFIX/made-folders"); fi
if [ -e "$PREFIX" ]; then run rm -rf "$PREFIX"; else note "no $PREFIX"; fi
# The folders above it that install-user.sh made, innermost first, once nothing else is in them.
for dir in $(printf '%s\n' "$made" | tail -r); do
  case $dir in /usr/local | /usr/local/libexec) ;; *) continue ;; esac
  if [ "$dry" = 1 ]; then
    note "$dir goes too, once nothing else is in it"
  elif [ -d "$dir" ] && [ -z "$(ls -A "$dir")" ]; then
    run rmdir "$dir"
  else
    note "$dir stays: it holds other files"
  fi
done
if id "$RUNNER_USER" >/dev/null 2>&1; then run dscl . -delete "/Users/$RUNNER_USER"; else note "no user $RUNNER_USER"; fi
if dscl . -read "/Groups/$RUNNER_USER" >/dev/null 2>&1; then run dscl . -delete "/Groups/$RUNNER_USER"; else note "no group $RUNNER_USER"; fi
if [ -e "$RUNNER_HOME" ]; then
  run rm -rf "$RUNNER_HOME"
else
  note "no $RUNNER_HOME"
fi

if [ "$dry" = 1 ]; then
  echo "A dry run: nothing changed."
else
  echo "The runner is stopped, its keys, settings and images in $to. To serve again, install it as its own user: sudo deploy/runner/macos/install-user.sh --bundle <file> --node \"\$(command -v node)\""
fi
