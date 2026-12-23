#!/bin/bash
# Moves the Shipped Agents runner off the operator's own login onto a hidden user of its own, which a LaunchDaemon
# runs. Run once, with sudo, from the account the runner runs as now:
#
#   sudo deploy/runner/macos/install-user.sh --bundle ops/out/runner/shipped-runner.mjs --node "$(command -v node)"
#
# It makes the user _shippedrunner and its group: no admin, no password (it cannot log in or unlock anything, and only
# an admin's sudo acts as it), shell /usr/bin/false, hidden from the login window, its home in /private/var where no
# one browses and nothing shares it. The runner's folder (~/.shipped-runner, with its keys and images) moves into that
# home, readable by that user only. vfkit, node and the runner bundle are copied into /usr/local/libexec/shipped-runner,
# owned by root, so neither the operator's Homebrew nor the runner can change what the daemon runs; a copy keeps each
# binary's embedded signature, vfkit's virtualization entitlement with it. The launchd agent is stopped and removed,
# and a LaunchDaemon runs the runner as that user under the same `env -i` and sandbox-exec wrapping.
#
# --dry-run prints every command that would change something, and changes nothing. Run again, it does only what is not
# done yet. deploy/runner/macos/uninstall-user.sh undoes it.
set -euo pipefail

RUNNER_USER=_shippedrunner
RUNNER_HOME=/private/var/$RUNNER_USER
PREFIX=/usr/local/libexec/shipped-runner
LABEL=com.shippedagents.runner
DAEMON=/Library/LaunchDaemons/$LABEL.plist
ENTITLEMENT=com.apple.security.virtualization

dry=0
changed=0
bundle=
node=
vfkit=/opt/homebrew/bin/vfkit
from=
desk_flag=()

usage() {
  cat >&2 <<'EOF'
Usage: sudo install-user.sh --bundle <shipped-runner.mjs> --node <node> [--vfkit <vfkit>] [--from <dir>] [--dry-run]

  --bundle   the runner bundle (npm run runner:bundle writes ops/out/runner/shipped-runner.mjs)
  --node     Node 24 or later, copied for the daemon
  --vfkit    the vfkit to copy (default /opt/homebrew/bin/vfkit)
  --from     the runner's folder to move (default ~/.shipped-runner of the account running sudo)
  --dry-run  print what would change, change nothing
  --test-desk  CI only: the daemon takes a plain http desk on this machine
EOF
}

die() {
  printf 'install-user: %s\n' "$*" >&2
  exit 1
}
note() { printf '  %s\n' "$*"; }
run() {
  printf '+'
  printf ' %q' "$@"
  printf '\n'
  changed=1
  if [ "$dry" = 0 ]; then "$@"; fi
}

while [ $# -gt 0 ]; do
  case $1 in
    --bundle) bundle=${2:?--bundle takes a file}; shift 2 ;;
    --node) node=${2:?--node takes a file}; shift 2 ;;
    --vfkit) vfkit=${2:?--vfkit takes a file}; shift 2 ;;
    --from) from=${2:?--from takes a folder}; shift 2 ;;
    --test-desk) desk_flag=(--test-desk); shift ;;
    --dry-run) dry=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage; exit 64 ;;
  esac
done

# The first id from 400 to 499 that no user and no group has, nor `taken`: below 500, out of the login window and
# Users & Groups.
free_id() {
  local used n
  used=$({ dscl . -list /Users UniqueID; dscl . -list /Groups PrimaryGroupID; echo "${1:-}"; } | awk '{print $NF}')
  for n in $(seq 400 499); do
    if ! grep -qx "$n" <<<"$used"; then
      echo "$n"
      return
    fi
  done
  die "No id from 400 to 499 is free for the runner's user and group."
}

# Dies unless an existing id is in the range this script makes ids in: an account made elsewhere, at a low id such as
# root's or staff's, would run the runner with what that id may do.
in_range() {
  case $2 in '' | *[!0-9]*) die "$1 has no numeric id." ;; esac
  if [ "$2" -lt 400 ] || [ "$2" -gt 499 ]; then die "$1 has id $2, outside 400 to 499 where this script makes it. Remove it, then run this again."; fi
}

# Dies when the runner's user is in a group beyond its own and those every account is in, as macOS's nobody is.
check_groups() {
  local every group extra=
  every=$(id -Gn nobody 2>/dev/null | tr ' ' '\n' | grep -vx nobody || printf 'everyone\nlocalaccounts\n_lpoperator\n')
  for group in $(id -Gn "$RUNNER_USER"); do
    if [ "$group" != "$RUNNER_USER" ] && ! grep -qx "$group" <<<"$every"; then extra="$extra $group"; fi
  done
  [ -z "$extra" ] || die "$RUNNER_USER is also in:$extra. Take it out of those groups, then run this again."
}

# A directory-service attribute, set only when it differs.
ensure_attr() {
  local current
  # dscl names an attribute outside its standard set dsAttrTypeNative:<name>, as it does IsHidden.
  current=$(dscl . -read "$1" "$2" 2>/dev/null | sed -E "1s/^(dsAttrTypeNative:)?$2:[[:space:]]*//" | tr '\n' ' ' | sed 's/^ *//;s/ *$//') || true
  if [ "$current" = "$3" ]; then return; fi
  run dscl . -create "$1" "$2" "$3"
}

# A folder with its owner (user:group) and mode, each set only when it differs. Folders in the runner's home are its
# user's to change, so a symlink there is refused, never followed.
ensure_dir() {
  [ ! -L "$1" ] || die "$1 is a symlink. Remove it, then run this again."
  if [ ! -d "$1" ]; then
    run mkdir -p "$1"
    run chown -h "$2" "$1"
    run chmod "$3" "$1"
    return
  fi
  if [ "$(stat -f %Su:%Sg "$1")" != "$2" ]; then run chown -h "$2" "$1"; fi
  if [ "$(stat -f %Lp "$1")" != "$3" ]; then run chmod -h "$3" "$1"; fi
}

# A root-owned copy of a file, made only when the copy is missing, differs or has another owner or mode.
install_file() {
  if [ -f "$2" ] && cmp -s "$1" "$2" && [ "$(stat -f '%Su:%Sg %Lp' "$2")" = "root:wheel $3" ]; then
    note "$2 is current"
    return
  fi
  run install -m "$3" -o root -g wheel "$1" "$2"
}

# A root-owned file with this text, written only when it differs.
write_file() {
  if [ -f "$1" ] && [ "$(cat "$1")" = "$3" ] && [ "$(stat -f '%Su:%Sg %Lp' "$1")" = "root:wheel $2" ]; then
    note "$1 is current"
    return
  fi
  printf '+ write %s (root:wheel %s)\n' "$1" "$2"
  changed=1
  if [ "$dry" = 1 ]; then return; fi
  local temp
  temp=$(mktemp "$1.XXXXXX")
  printf '%s\n' "$3" >"$temp"
  chown root:wheel "$temp"
  chmod "$2" "$temp"
  mv "$temp" "$1"
}

# Runs a command as the runner's user, from /, with nothing of this session's environment.
as_runner() { (cd / && sudo -u "$RUNNER_USER" env -i HOME="$RUNNER_HOME" PATH=/usr/bin:/bin "$@"); }

[ "$(uname -s)" = Darwin ] || die "This moves a runner on macOS."
if [ "$dry" = 0 ] && [ "$(id -u)" != 0 ]; then die "Run it with sudo."; fi
owner=${SUDO_USER:-}
if [ -z "$owner" ]; then
  [ "$dry" = 1 ] || die "Run it with sudo from the account the runner runs as now."
  owner=$(id -un)
fi
[ "$owner" != root ] || die "Run it with sudo from the account the runner runs as now, not as root."
owner_uid=$(id -u "$owner")
owner_home=$(dscl . -read "/Users/$owner" NFSHomeDirectory | awk '{print $2}')
from=${from:-$owner_home/.shipped-runner}
target=$RUNNER_HOME/.shipped-runner

if [ -z "$bundle" ] || [ ! -f "$bundle" ]; then die "There is no runner bundle at '${bundle}'. Build it with: npm run runner:bundle"; fi
if [ -z "$node" ] || [ ! -x "$node" ]; then die "There is no node at '${node}'. Pass the one the runner runs with: --node \"\$(command -v node)\""; fi
bundle=$(realpath "$bundle")
node=$(realpath "$node")
major=$("$node" -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 24 ] || die "$node is Node $major; the runner needs Node 24 or later."
[ -x "$vfkit" ] || die "There is no vfkit at $vfkit. Install it with: brew install vfkit"
vfkit=$(realpath "$vfkit")
codesign --verify --strict "$vfkit" || die "$vfkit does not pass codesign --verify."
grep -q "$ENTITLEMENT" <<<"$(codesign -d --entitlements - "$vfkit" 2>/dev/null)" || die "$vfkit lacks the $ENTITLEMENT entitlement."

echo "The runner's user and group"
if gid=$(dscl . -read "/Groups/$RUNNER_USER" PrimaryGroupID 2>/dev/null | awk '{print $2}') && [ -n "$gid" ]; then
  in_range "group $RUNNER_USER" "$gid"
  note "group $RUNNER_USER is there, gid $gid"
else
  gid=$(free_id)
  run dscl . -create "/Groups/$RUNNER_USER"
  run dscl . -create "/Groups/$RUNNER_USER" PrimaryGroupID "$gid"
fi
ensure_attr "/Groups/$RUNNER_USER" RealName "Shipped runner"
ensure_attr "/Groups/$RUNNER_USER" Password "*"
if uid=$(id -u "$RUNNER_USER" 2>/dev/null); then
  in_range "user $RUNNER_USER" "$uid"
  note "user $RUNNER_USER is there, uid $uid"
else
  # Not the group's id either: a dry run has made no group to hold it.
  uid=$(free_id "$gid")
  run dscl . -create "/Users/$RUNNER_USER"
  run dscl . -create "/Users/$RUNNER_USER" UniqueID "$uid"
fi
ensure_attr "/Users/$RUNNER_USER" PrimaryGroupID "$gid"
ensure_attr "/Users/$RUNNER_USER" UserShell /usr/bin/false
ensure_attr "/Users/$RUNNER_USER" NFSHomeDirectory "$RUNNER_HOME"
ensure_attr "/Users/$RUNNER_USER" RealName "Shipped runner"
ensure_attr "/Users/$RUNNER_USER" IsHidden 1
ensure_attr "/Users/$RUNNER_USER" Password "*"
if [ "$dry" = 0 ] && grep -q "is a member" <<<"$(dsmemberutil checkmembership -U "$RUNNER_USER" -G admin)"; then
  die "$RUNNER_USER is an admin. Take it out of the admin group, then run this again."
fi
if [ "$dry" = 0 ] || id "$RUNNER_USER" >/dev/null 2>&1; then check_groups; fi

echo "The launchd agent of $owner"
if launchctl print "gui/$owner_uid/$LABEL" >/dev/null 2>&1; then
  run launchctl bootout "gui/$owner_uid/$LABEL"
else
  note "no agent is loaded"
fi
if running=$(pgrep -u "$owner_uid" -f "shipped-runner.mjs serve"); then
  die "The runner still runs as $owner (pid $(echo "$running" | tr '\n' ' ')). Stop it with: shipped-runner stop --now"
fi
agent=$owner_home/Library/LaunchAgents/$LABEL.plist
if [ -e "$agent" ]; then run rm -f "$agent"; else note "no agent plist"; fi

echo "The runner's home, $RUNNER_HOME"
ensure_dir "$RUNNER_HOME" "$RUNNER_USER:$RUNNER_USER" 700
# Once moved, the folder is the runner's user's to change, and nothing in it is changed recursively again: a hard link
# it planted would hand it the file linked to. So the operator's folder is made the runner's before the move, while
# it is still in the operator's home, where the runner's user cannot reach it.
if [ -e "$target" ] || [ -L "$target" ]; then
  [ ! -e "$from" ] || die "Both $from and $target exist. Move one aside, then run this again."
  note "the runner's folder is in $target"
elif [ -d "$from" ] && [ ! -L "$from" ]; then
  linked=$(find "$from" \( -type l -o \( -type f -links +1 \) \) -print -quit)
  [ -z "$linked" ] || die "$linked is a symlink or a hard-linked file, which the chown would hand to $RUNNER_USER. Replace it with a plain file, then run this again."
  run chown -R "$RUNNER_USER:$RUNNER_USER" "$from"
  run mv "$from" "$target"
else
  die "There is no runner folder at $from. Make the runner's keys first (shipped-runner keys), or name the folder with --from."
fi
if [ -d "$target" ]; then
  ensure_dir "$target" "$RUNNER_USER:$RUNNER_USER" 700
  for dir in jobs images tmp keys; do ensure_dir "$target/$dir" "$RUNNER_USER:$RUNNER_USER" 700; done
  for key in sign.pem seal.pem desk.secret; do
    file=$target/keys/$key
    if [ ! -e "$file" ] && [ ! -L "$file" ]; then continue; fi
    if [ -L "$file" ] || [ ! -f "$file" ] || [ "$(stat -f %l "$file")" != 1 ]; then die "$file is not a plain file with one link. Move it aside, then run this again."; fi
    if [ "$(stat -f %Lp "$file")" != 600 ]; then run chmod 600 "$file"; fi
  done
else
  note "after the move: its folders 700 and its keys 600, each set only where it differs"
fi
logs=$RUNNER_HOME/Library/Logs/shipped-runner
ensure_dir "$RUNNER_HOME/Library" "$RUNNER_USER:$RUNNER_USER" 700
ensure_dir "$RUNNER_HOME/Library/Logs" "$RUNNER_USER:$RUNNER_USER" 700
old_logs=$owner_home/Library/Logs/shipped-runner
if [ ! -e "$logs" ] && [ ! -L "$logs" ] && [ -d "$old_logs" ] && [ ! -L "$old_logs" ]; then
  run chown -R "$RUNNER_USER:$RUNNER_USER" "$old_logs"
  run mv "$old_logs" "$logs"
fi
ensure_dir "$logs" "$RUNNER_USER:$RUNNER_USER" 700

echo "What the daemon runs, in $PREFIX"
# Its parents are left as they are: on an Intel Mac, Homebrew owns the folders in /usr/local. Those this run makes are
# listed in $PREFIX/made-folders, so the undo removes them once they are empty.
made=
for dir in /usr/local /usr/local/libexec; do [ -d "$dir" ] || made="$made$dir"$'\n'; done
if [ -n "$made" ]; then run mkdir -p "$(dirname "$PREFIX")"; fi
ensure_dir "$PREFIX" root:wheel 755
if [ -n "$made" ]; then write_file "$PREFIX/made-folders" 644 "${made%$'\n'}"; fi
install_file "$vfkit" "$PREFIX/vfkit" 755
install_file "$node" "$PREFIX/node" 755
install_file "$bundle" "$PREFIX/shipped-runner.mjs" 644
if [ "$dry" = 0 ]; then
  grep -q "$ENTITLEMENT" <<<"$(codesign -d --entitlements - "$PREFIX/vfkit" 2>/dev/null)" || die "The copy of vfkit lost its $ENTITLEMENT entitlement."
  as_runner "$PREFIX/node" -e 0 || die "$PREFIX/node does not run as $RUNNER_USER. Pass a node that runs on its own, such as the one from nodejs.org."
fi
# Printed by the bundle being installed, for the paths the daemon has; the same text from the copy or the original.
printing=(env -i HOME="$RUNNER_HOME" PATH=/usr/bin:/bin "$node" "$bundle")
profile=$(cd / && "${printing[@]}" sandbox --node "$PREFIX/node" --profile "$PREFIX/sandbox.sb")
write_file "$PREFIX/sandbox.sb" 644 "$profile"

config=$target/config.json
[ -d "$target" ] || config=$from/config.json
vfkit_now=$("$node" -p 'try { JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).vfkit ?? "" } catch { "" }' "$config")
if [ "$vfkit_now" != "$PREFIX/vfkit" ]; then
  printf '+ set vfkit to %s in %s\n' "$PREFIX/vfkit" "$config"
  changed=1
  if [ "$dry" = 0 ]; then
    as_runner "$PREFIX/node" -e '
      const fs = require("fs");
      const [path, vfkit] = process.argv.slice(1);
      let config = {};
      try { config = JSON.parse(fs.readFileSync(path, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
      fs.writeFileSync(path + ".tmp", JSON.stringify({ ...config, vfkit }, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(path + ".tmp", path);' "$config" "$PREFIX/vfkit"
  fi
fi

echo "The LaunchDaemon, $DAEMON"
plist=$(cd / && "${printing[@]}" plist --daemon "$RUNNER_USER" --node "$PREFIX/node" --bundle "$PREFIX/shipped-runner.mjs" --profile "$PREFIX/sandbox.sb" ${desk_flag[@]+"${desk_flag[@]}"})
write_file "$DAEMON" 644 "$plist"
if [ "$dry" = 0 ]; then plutil -lint -s "$DAEMON" || die "$DAEMON is not a valid plist."; fi
loaded=0
if launchctl print "system/$LABEL" >/dev/null 2>&1; then loaded=1; fi
if [ "$loaded" = 1 ] && [ "$changed" = 0 ]; then
  note "the daemon is loaded and nothing changed"
else
  if [ "$loaded" = 1 ]; then run launchctl bootout "system/$LABEL"; fi
  run launchctl bootstrap system "$DAEMON"
fi

if [ "$dry" = 1 ]; then
  echo "A dry run: nothing changed."
  exit 0
fi
for _ in $(seq 1 20); do
  pid=$(launchctl print "system/$LABEL" 2>/dev/null | awk '$1 == "pid" {print $3}')
  if [ -n "$pid" ]; then break; fi
  sleep 0.5
done
[ -n "${pid:-}" ] || die "The daemon did not start. Its log: $logs/launchd.log"
echo "The runner serves as $(ps -o user= -p "$pid" | tr -d ' '), pid $pid. Its log: $logs/runner.log"
