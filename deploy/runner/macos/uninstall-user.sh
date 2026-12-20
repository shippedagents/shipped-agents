#!/bin/bash
# Undoes install-user.sh: stops and removes the LaunchDaemon, moves the runner's folder and logs back to the operator's
# home, installs the launchd agent again with the operator's node, and removes the runner's root-owned files, its user,
# its group and its home. Run with sudo from the account the runner should run as again:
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

dry=0
node=
to=

usage() {
  cat >&2 <<'EOF'
Usage: sudo uninstall-user.sh --node <node> [--to <dir>] [--dry-run]

  --node     the node the launchd agent runs the runner with, as the account running sudo
  --to       where the runner's folder goes back to (default ~/.shipped-runner of the account running sudo)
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
  [ "$dry" = 1 ] || die "Run it with sudo from the account the runner should run as again."
  owner=$(id -un)
fi
[ "$owner" != root ] || die "Run it with sudo from the account the runner should run as again, not as root."
owner_group=$(id -gn "$owner")
owner_home=$(dscl . -read "/Users/$owner" NFSHomeDirectory | awk '{print $2}')
to=${to:-$owner_home/.shipped-runner}
source=$RUNNER_HOME/.shipped-runner
if [ -z "$node" ] || [ ! -x "$node" ]; then die "There is no node at '${node}'. Pass the one the agent should run with: --node \"\$(command -v node)\""; fi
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
if [ "$dry" = 0 ] && uid=$(id -u "$RUNNER_USER" 2>/dev/null) && left=$(pgrep -U "$uid"); then
  die "Processes of $RUNNER_USER still run (pid $(echo "$left" | tr '\n' ' ')). Stop them, then run this again."
fi

echo "The runner's folder, back to $to"
if [ -e "$source" ]; then
  [ ! -e "$to" ] || die "Both $source and $to exist. Move one aside, then run this again."
  run mv "$source" "$to"
elif [ -e "$to" ]; then
  note "it is in $to"
else
  die "The runner's folder is neither in $source nor in $to."
fi
if [ ! -d "$to" ] || [ -n "$(find "$to" \( ! -user "$owner" -o ! -group "$owner_group" \) -print -quit)" ]; then
  run chown -R "$owner:$owner_group" "$to"
fi
logs=$owner_home/Library/Logs/shipped-runner
if [ -d "$RUNNER_HOME/Library/Logs/shipped-runner" ] && [ ! -e "$logs" ]; then
  run mv "$RUNNER_HOME/Library/Logs/shipped-runner" "$logs"
  run chown -R "$owner:$owner_group" "$logs"
fi
config=$to/config.json
[ -d "$to" ] || config=$source/config.json
vfkit_now=$("$node" -p 'try { JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).vfkit ?? "" } catch { "" }' "$config")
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

echo "The launchd agent of $owner"
bundle=$PREFIX/shipped-runner.mjs
[ -f "$bundle" ] || bundle=$to/app/shipped-runner.mjs
[ -f "$bundle" ] || [ "$dry" = 1 ] || die "There is no runner bundle to install the agent from. Build one, then run: shipped-runner install --bundle <file>"
printf '+ as %s: %q %q install --bundle %q\n' "$owner" "$node" "$bundle" "$bundle"
# From a sudo session launchd may refuse the operator's own request to load into their login session; root may not.
if [ "$dry" = 0 ] && ! as_owner "$node" "$bundle" install --bundle "$bundle"; then
  agent=$owner_home/Library/LaunchAgents/$LABEL.plist
  [ -f "$agent" ] || die "The launchd agent could not be installed. Run as $owner: shipped-runner install --bundle <file>"
  run launchctl bootstrap "gui/$(id -u "$owner")" "$agent"
fi

echo "The runner's files, user, group and home"
if [ -e "$PREFIX" ]; then run rm -rf "$PREFIX"; else note "no $PREFIX"; fi
if id "$RUNNER_USER" >/dev/null 2>&1; then run dscl . -delete "/Users/$RUNNER_USER"; else note "no user $RUNNER_USER"; fi
if dscl . -read "/Groups/$RUNNER_USER" >/dev/null 2>&1; then run dscl . -delete "/Groups/$RUNNER_USER"; else note "no group $RUNNER_USER"; fi
if [ -e "$RUNNER_HOME" ]; then
  [ "$dry" = 1 ] || [ ! -e "$source" ] || die "$source is still there; it was not moved back."
  run rm -rf "$RUNNER_HOME"
else
  note "no $RUNNER_HOME"
fi

if [ "$dry" = 1 ]; then
  echo "A dry run: nothing changed."
else
  echo "The runner runs as $owner again, from its launchd agent."
fi
