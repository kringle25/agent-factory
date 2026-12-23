#!/usr/bin/env bash
# Prepares a fresh Debian container as the dispatcher host (D9) and makes the
# release this file is part of the live one.
# Idempotent: rerunning it on a host already set up changes nothing, and
# repairs anything that drifted (binary, modes, unit).
#
# Run by `bun run dispatcher:deploy`, which unpacks the release first.
# Usage (as root on the host): bash setup.sh <bun-version> <hostname>
#   bun-version: the repo's packageManager pin, e.g. 1.5.0
#   hostname: dispatcher.hostname in config/factory.yaml, the name workers upload to
#
# Every run downloads the pinned Bun zip and checks it against the sha256
# committed in bun-sha256.txt, then installs it unless the binary already
# there is identical. The backup client that copies the state away is pinned in
# backup-client-sha256.txt and checked the same way. It creates the
# unprivileged `dispatcher` user, its state directory, a root:dispatcher 0640 env file, the secret the forge signs
# its webhooks with, the operator's token and the upload endpoint's self-signed
# certificate (kept while it is valid). Then it installs the
# release's packages, verifies its units and proves each service's sandbox by
# loading the release under it, all before the switch: Bun on PATH, the units
# and /opt/agent-factory change together, and go back together if the new
# release does not come up. The dispatcher is enabled and started on the new
# release, whether or not it was running, and so are the timers of the weekly
# template rebuild, the nightly live proofs, the copies of the state and their
# drill. The proofs also run now, behind it.
# Bash rather than TypeScript only because Bun is not on the host yet.
set -euo pipefail

BUN_VERSION="${1:?usage: setup.sh <bun-version> <hostname>}"
UPLOAD_HOST="${2:?usage: setup.sh <bun-version> <hostname>}"
[[ "$BUN_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bun version must be X.Y.Z, got $BUN_VERSION" >&2; exit 2; }
[[ "$UPLOAD_HOST" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || { echo "hostname must be a full DNS name, got $UPLOAD_HOST" >&2; exit 2; }
HERE="$(cd "$(dirname "$0")" && pwd)"
RELEASE="$(cd "$HERE/../.." && pwd)"
RELEASES=/opt/agent-factory-releases
APP=/opt/agent-factory
UNIT=agent-factory-dispatcher.service
REBUILD=agent-factory-template-rebuild
PROOFS=agent-factory-live-proofs
# After each deploy: those that need no agent, beside the work that goes on.
QUICK=agent-factory-quick-proofs
DEPLOY=agent-factory-deploy
COPY=agent-factory-state-copy
DRILL=agent-factory-state-drill
# The proofs' last: the last line of all says when the next ones are.
TIMERS=("$DEPLOY.timer" "$REBUILD.timer" "$COPY.timer" "$DRILL.timer" "$PROOFS.timer")
WATCHES=("$REBUILD.path")
UNITS=("$UNIT" "$DEPLOY.service" "$REBUILD.service" "$PROOFS.service" "$QUICK.service" "$COPY.service" "$DRILL.service" "${TIMERS[@]}" "${WATCHES[@]}")
STATE=/var/lib/agent-factory
# Root's own, as dispatcher.deploy.dir in config/factory.yaml names it.
DEPLOYS=/var/lib/agent-factory-deploy
KEPT="$DEPLOYS/state-before"
ENVFILE=/etc/agent-factory/dispatcher.env
TLS_CERT=/etc/agent-factory/tls/upload.crt
TLS_KEY=/etc/agent-factory/secrets/upload.key
die() { echo "setup.sh: $*" >&2; exit 1; }
exec 9>/run/lock/agent-factory-setup.lock
flock -n 9 || { echo "setup.sh: another setup is running on this host" >&2; exit 75; }

[[ "$(dirname "$RELEASE")" == "$RELEASES" ]] || die "run this from a release under $RELEASES; bun run dispatcher:deploy puts it there"
OLD=""
if [[ -L "$APP" ]]; then OLD="$(readlink -f "$APP")"; fi

# How each release went, one line of JSON each (DeployRecord in the dispatcher's deploys.ts).
RESULT=refused
record() {
  install -d -m 0755 "$DEPLOYS"
  printf '{"at":"%s","release":"%s","was":"%s","result":"%s"}\n' \
    "$(date -u +%FT%TZ)" "$(basename "$RELEASE")" "$(basename "$OLD")" "$RESULT" >>"$DEPLOYS/deploys.jsonl"
}
trap record EXIT

case "$(uname -m)" in
  x86_64) ASSET="bun-linux-x64.zip" ;;
  aarch64) ASSET="bun-linux-aarch64.zip" ;;
  *) die "unsupported arch $(uname -m)" ;;
esac
WANT="$(awk -v v="$BUN_VERSION" -v a="$ASSET" '$1 == v && $2 == a { print $3 }' "$HERE/bun-sha256.txt")"
[[ "$WANT" =~ ^[0-9a-f]{64}$ ]] || die "no pinned sha256 for bun $BUN_VERSION $ASSET in bun-sha256.txt"

export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8 LANG=C.UTF-8
apt-get update -qq
apt-get install -y -qq ca-certificates curl unzip git openssl >/dev/null

# Bun: verified against the committed hash on every run.
TMP="$(mktemp -d)"
SWITCHING="" # set while go_live runs: an exit then goes back to the old release
on_exit() {
  local rc=$?
  set +e
  rm -rf "$TMP"
  if [[ -n "$SWITCHING" ]]; then
    go_back
    rc=1
  fi
  if [[ "$RESULT" == live ]] && ((rc != 0)); then RESULT=live_with_error; fi
  record || echo "setup.sh: could not write to $DEPLOYS/deploys.jsonl" >&2
  exit "$rc"
}
go_back() {
  local rc
  RESULT=between
  if [[ -z "$OLD" || "$OLD" == "$RELEASE" ]]; then
    echo "setup.sh: the switch failed and there is no release to go back to" >&2
    return
  fi
  # Not inside an `if`, which would switch off its set -e.
  (set -e; trap - EXIT; put_state_back; go_live "$OLD" "$OLD_BUN")
  rc=$?
  if ((rc == 0)); then
    RESULT=taken_back
    echo "setup.sh: the switch failed; $OLD is live again" >&2
  else
    echo "setup.sh: the switch failed, and so did going back to $OLD: the host is between releases" >&2
  fi
}
trap on_exit EXIT
# The forge's copy first (the template build's too, tool-mirror.ts), GitHub when the forge
# does not give it: GitHub's downloads have failed this setup. The sha256 check is the same.
# The forge's generic registry of the target's owner, as tool-mirror.ts makes it from the
# target's config. Bun is not here yet to read that, so it is written out here, and
# tool-mirror.test.ts fails until it is the same: change it with your forge or target. Empty
# for a target on GitHub, which keeps no such registry: Bun then comes from its release there.
MIRROR="https://git.example.com/api/packages/acme/generic"
PACKAGES_TOKEN=/etc/agent-factory/secrets/forge-packages.token
GITHUB="https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/$ASSET"
FORGE_URL="$MIRROR/bun/$BUN_VERSION/$ASSET"
WHY="" # why Bun did not come from the forge; told to the alerts below
if [[ -z "$MIRROR" ]]; then
  curl -fsSL -o "$TMP/$ASSET" "$GITHUB"
elif [[ ! -e "$PACKAGES_TOKEN" ]]; then
  WHY="there is no package token ($PACKAGES_TOKEN)"
elif [[ -z "$(tr -d '[:space:]' <"$PACKAGES_TOKEN")" ]]; then
  WHY="the package token file is empty"
else
  # A header file, so the token is never in an argument list.
  (umask 077; printf 'Authorization: token %s\n' "$(tr -d '[:space:]' <"$PACKAGES_TOKEN")" >"$TMP/header")
  if ! curl -fsS --connect-timeout 10 --max-time 300 -H @"$TMP/header" -o "$TMP/$ASSET" "$FORGE_URL"; then
    WHY="the forge did not give $FORGE_URL"
  elif ! echo "$WANT  $TMP/$ASSET" | sha256sum -c --strict --quiet -; then
    WHY="the forge's $FORGE_URL is not the pinned file: delete package bun $BUN_VERSION on the forge"
  fi
fi
if [[ -n "$WHY" ]]; then
  echo "setup.sh: WARN: $WHY; downloading $GITHUB" >&2
  curl -fsSL -o "$TMP/$ASSET" "$GITHUB"
fi
echo "$WANT  $TMP/$ASSET" | sha256sum -c --strict --quiet - || die "$ASSET does not match the pinned sha256"
# What the forge lacked is put there, now that it is checked, so the next deploy finds it.
if [[ "$WHY" == "the forge did not give"* ]]; then
  if curl -fsS --max-time 300 -H @"$TMP/header" -o /dev/null -X PUT --upload-file "$TMP/$ASSET" "$FORGE_URL"; then
    # Mended: the next deploy finds it there, so nothing is left to tell.
    echo "setup.sh: put bun $BUN_VERSION $ASSET on the forge"
    WHY=""
  else
    WHY="$WHY, and storing it there failed too"
  fi
fi
rm -f "$TMP/header"
# Where Bun came from, for the alerts (tool-mirror.ts reads HOST_STATUS): a broken forge copy
# is told, not left to this journal while every deploy quietly downloads from GitHub. Written
# now, before anything later can stop this script, in root's folder the dispatcher reads.
install -d -m 0755 "$DEPLOYS"
PROBLEMS="[]"
if [[ -n "$WHY" ]]; then
  SAFE=${WHY//\\/\/}
  SAFE=${SAFE//\"/\'}
  PROBLEMS="[\"bun $BUN_VERSION $ASSET came from GitHub: $SAFE\"]"
fi
printf '{"at":%s,"problems":%s}\n' "$(($(date +%s) * 1000))" "$PROBLEMS" >"$DEPLOYS/tool-mirror.json.tmp"
chmod 0644 "$DEPLOYS/tool-mirror.json.tmp"
mv "$DEPLOYS/tool-mirror.json.tmp" "$DEPLOYS/tool-mirror.json"
unzip -q "$TMP/$ASSET" -d "$TMP"
NEW="$TMP/${ASSET%.zip}/bun"
[[ "$("$NEW" --version)" == "$BUN_VERSION" ]] || die "downloaded bun does not report $BUN_VERSION"
DEST="/opt/bun-$BUN_VERSION"
install -d "$DEST"
cmp -s "$NEW" "$DEST/bun" || install -m 0755 "$NEW" "$DEST/bun"
chown root:root "$DEST/bun"
chmod 0755 "$DEST/bun"
cmp -s "$NEW" "$DEST/bun" || die "$DEST/bun is not the verified binary"
[[ "$(stat -c '%U:%G %a' "$DEST/bun")" == "root:root 755" ]] || die "$DEST/bun has the wrong owner or mode"
# Only a first setup puts it on PATH here; later ones do it in go_live.
[[ -e /usr/local/bin/bun ]] || ln -sfn "$DEST/bun" /usr/local/bin/bun

# What copies the state to the backup server. There is none for another machine than
# x86_64, and a host without it works, so this stops nothing there.
read -r CLIENT_VERSION CLIENT_SHA < <(grep -v '^#' "$HERE/backup-client-sha256.txt")
CLIENT=proxmox-backup-client
if [[ "$(uname -m)" != x86_64 ]]; then
  echo "WARNING: there is no $CLIENT for $(uname -m); no copies of the state are made" >&2
elif [[ "$(dpkg-query -W -f '${db:Status-Status} ${Version}' "$CLIENT" 2>/dev/null)" != "installed $CLIENT_VERSION" || -n "$(dpkg --verify "$CLIENT")" ]]; then
  BAD="$(dpkg --verify "$CLIENT" 2>/dev/null || true)"
  # Without -f: a version that is gone there (404) is not a server that is down.
  GOT="$(curl -sSL --retry 3 -o "$TMP/client.deb" -w '%{http_code}' "https://download.proxmox.com/debian/pbs-client/dists/trixie/main/binary-amd64/${CLIENT}_${CLIENT_VERSION}_amd64.deb" || true)"
  if [[ "$GOT" == 200 ]]; then
    echo "$CLIENT_SHA  $TMP/client.deb" | sha256sum -c --strict --quiet - || die "$CLIENT $CLIENT_VERSION does not match the pinned sha256"
    chmod 0755 "$TMP" # apt reads the package as a user of its own
    apt-get install -y -qq --no-install-recommends --reinstall --allow-downgrades "$TMP/client.deb" >/dev/null
    "$CLIENT" version >/dev/null || die "$CLIENT $CLIENT_VERSION does not start"
  elif [[ "$GOT" == 404 ]]; then
    die "there is no $CLIENT $CLIENT_VERSION to fetch any more: pin another one"
  elif [[ -n "$BAD" ]]; then
    die "$CLIENT is not as it was installed, and cannot be fetched now ($GOT): $BAD"
  else
    # A server that is down is no reason to leave an old release running. The
    # alerts say when no copies are made, and the next deploy tries it again.
    echo "WARNING: $CLIENT $CLIENT_VERSION cannot be fetched now ($GOT)" >&2
  fi
fi

# Unprivileged service user; persistent state lives only under $STATE.
getent group dispatcher >/dev/null || groupadd --system dispatcher
id dispatcher >/dev/null 2>&1 || useradd --system -g dispatcher --home-dir "$STATE" --shell /usr/sbin/nologin dispatcher
[[ "$(getent passwd dispatcher | cut -d: -f6,7)" == "$STATE:/usr/sbin/nologin" ]] || die "user dispatcher exists with another home or shell"
install -d -o dispatcher -g dispatcher -m 0750 "$STATE"
install -d -o root -g dispatcher -m 0750 /etc/agent-factory
install -d -o root -g dispatcher -m 0750 /etc/agent-factory/secrets
# Only root's, unlike the others: what else runs here has no use for it.
if [[ -e /etc/agent-factory/secrets/forge-deploy.token ]]; then
  chown root:root /etc/agent-factory/secrets/forge-deploy.token
  chmod 0600 /etc/agent-factory/secrets/forge-deploy.token
fi
[[ -e "$ENVFILE" ]] || install -o root -g dispatcher -m 0640 /dev/null "$ENVFILE"
[[ -f "$ENVFILE" && ! -L "$ENVFILE" ]] || die "$ENVFILE is not a regular file"
chown root:dispatcher "$ENVFILE"
chmod 0640 "$ENVFILE"
[[ "$(stat -c '%U:%G %a' "$ENVFILE")" == "root:dispatcher 640" ]] || die "$ENVFILE has the wrong owner or mode"

# The upload endpoint's certificate. Workers are handed this exact file and
# trust nothing else, so self-signed is enough and no outside issuer is
# involved. Replaced when missing, for another name, not matching its key, or
# within 90 days of its end.
cert_problem() { # prints what is wrong with the certificate, nothing when it is fine
  [[ -f "$TLS_CERT" && -f "$TLS_KEY" ]] || { echo "there was none"; return; }
  openssl x509 -in "$TLS_CERT" -noout >/dev/null 2>&1 || { echo "the old one cannot be read"; return; }
  openssl x509 -in "$TLS_CERT" -noout -checkhost "$UPLOAD_HOST" | grep -q 'does match' ||
    { echo "the old one is for another name: $(openssl x509 -in "$TLS_CERT" -noout -subject)"; return; }
  openssl x509 -in "$TLS_CERT" -noout -checkend $((90 * 86400)) >/dev/null ||
    { echo "the old one ends within 90 days: $(openssl x509 -in "$TLS_CERT" -noout -enddate)"; return; }
  [[ "$(openssl x509 -in "$TLS_CERT" -noout -pubkey)" == "$(openssl pkey -in "$TLS_KEY" -pubout 2>/dev/null)" ]] ||
    echo "the old one does not match its key"
}
install -d -o root -g dispatcher -m 0750 "$(dirname "$TLS_CERT")"
why="$(cert_problem)"
if [[ -n "$why" ]]; then
  out="$(umask 077 && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -subj "/CN=$UPLOAD_HOST" -addext "subjectAltName=DNS:$UPLOAD_HOST" \
    -keyout "$TMP/upload.key" -out "$TMP/upload.crt" 2>&1)" || die "could not make the upload certificate: $out"
  install -o root -g dispatcher -m 0640 "$TMP/upload.key" "$TLS_KEY"
  install -o root -g dispatcher -m 0640 "$TMP/upload.crt" "$TLS_CERT"
  left="$(cert_problem)"
  [[ -z "$left" ]] || die "the new upload certificate does not check out: $left"
  echo "made a new upload certificate for $UPLOAD_HOST ($why)" >&2
fi
chown root:dispatcher "$TLS_CERT" "$TLS_KEY"
chmod 0640 "$TLS_CERT" "$TLS_KEY"

# Two secrets of the dispatcher's own, each made once: what the forge signs its
# webhooks with, and what the operator shows for status, pause and resume.
own_secret() { # <file> <what to say when it is new>
  local file="/etc/agent-factory/secrets/$1"
  if [[ ! -s "$file" ]]; then
    (umask 077 && openssl rand -hex 32 >"$TMP/$1")
    install -o root -g dispatcher -m 0640 "$TMP/$1" "$file"
    echo "made a new $2" >&2
  fi
  chown root:dispatcher "$file"
  chmod 0640 "$file"
}
own_secret forge-webhook.secret "forge webhook secret: give it to the forge (docs/runbooks/dispatcher-host.md, Webhooks)"
own_secret operator.token "operator token (docs/runbooks/pause-and-resume.md)"

# Everything the release needs, checked before anything live changes.
out="$(cd "$RELEASE" && "$DEST/bun" install --frozen-lockfile --production --ignore-scripts 2>&1)" || die "bun install failed in $RELEASE: $out"
[[ -L "$APP" || ! -e "$APP" ]] || rmdir "$APP" || die "$APP is a directory with something in it; move it away"

# A unit must pass verify, and what systemd loads must be the committed file
# alone: neither verify nor the probe below sees a drop-in.
check_unit() {
  local unit="$1" out dropins
  # verify exits 0 on unknown keys and unparsable values, so any output fails.
  if ! out="$(systemd-analyze verify "$HERE/$unit" 2>&1)" || [[ -n "$out" ]]; then
    die "$unit failed verify: $out"
  fi
  if [[ "$(systemctl show -p LoadState --value "$unit")" == not-found ]]; then
    [[ ! -e "/etc/systemd/system/$unit.d" ]] || die "$unit has drop-ins waiting in /etc/systemd/system/$unit.d"
    return 0
  fi
  dropins="$(systemctl show -p DropInPaths --value "$unit")"
  [[ -z "$dropins" ]] || die "$unit has drop-ins overriding the committed unit: $dropins"
  [[ "$(systemctl show -p FragmentPath --value "$unit")" == "/etc/systemd/system/$unit" ]] || die "systemd loads $unit from another path"
}
# A service's sandbox must let the service user load this release's code with
# this Bun and write to the state directory.
check_sandbox() {
  local unit="$1" code="$2" outside line props=()
  # The probe only runs the marked block, so no sandbox key may sit outside it.
  outside="$(sed '/^# sandbox:begin$/,/^# sandbox:end$/d' "$HERE/$unit" | grep -E '^(Protect|Restrict|Private|NoNewPrivileges|ReadWritePaths|ReadOnlyPaths|InaccessiblePaths|CapabilityBoundingSet|AmbientCapabilities|MemoryDeny|SystemCall|UMask|LockPersonality|DynamicUser)' || true)"
  [[ -z "$outside" ]] || die "sandbox settings outside the sandbox markers in $unit: $outside"
  while IFS= read -r line; do props+=(-p "$line"); done < <(sed -n '/^# sandbox:begin$/,/^# sandbox:end$/{/^#/d;/^$/d;p;}' "$HERE/$unit")
  ((${#props[@]} >= 20)) || die "found only $((${#props[@]} / 2)) sandbox lines in $unit"
  systemd-run --quiet --wait --pipe --collect -p User=dispatcher -p Group=dispatcher -p "WorkingDirectory=$RELEASE" "${props[@]}" \
    "$DEST/bun" -e "await import('$RELEASE/$code'); require('fs').writeFileSync('$STATE/.sandbox-probe', 'ok')" || die "bun failed under $unit's sandbox"
  [[ "$(cat "$STATE/.sandbox-probe")" == ok ]] || die "$unit's sandbox probe wrote nothing"
  rm -f "$STATE/.sandbox-probe"
}
systemctl daemon-reload # so a drop-in nobody loaded yet shows
for unit in "${UNITS[@]}"; do check_unit "$unit"; done
for unit in "$UNIT" "$REBUILD.service"; do check_sandbox "$unit" infra/proxmox/build-template.ts; done
for unit in "$PROOFS.service" "$QUICK.service"; do check_sandbox "$unit" infra/dispatcher/prove-all.ts; done
for unit in "$COPY.service" "$DRILL.service"; do check_sandbox "$unit" infra/dispatcher/state-copies.ts; done

# Switches the host to a release: its Bun, its units, the symlink.
go_live() {
  local release="$1" bun="$2" unit state calendar
  for unit in "${UNITS[@]}"; do
    # A release from before a unit has none; a timer of it would start what is not there.
    if [[ ! -e "$release/infra/dispatcher/$unit" ]]; then
      [[ -e "/etc/systemd/system/$unit" ]] || continue
      systemctl disable --quiet --now "$unit"
      rm "/etc/systemd/system/$unit"
      continue
    fi
    install -m 0644 "$release/infra/dispatcher/$unit" "/etc/systemd/system/$unit"
  done
  ln -sfn "$bun" /usr/local/bin/bun.new
  mv -T /usr/local/bin/bun.new /usr/local/bin/bun
  ln -sfn "$release" "$APP.new"
  mv -T "$APP.new" "$APP"
  systemctl daemon-reload
  # Restarted so a changed schedule takes effect now.
  for unit in "${TIMERS[@]}"; do
    [[ -e "$release/infra/dispatcher/$unit" ]] || continue
    systemctl enable --quiet "$unit"
    systemctl restart "$unit"
    state="$(systemctl is-active "$unit" || true)"
    [[ "$state" == active ]] || die "$unit is $state"
    # Asked of its calendar: the timer itself has no next run while its service
    # runs, as the deploy's does when the host deploys itself.
    calendar="$(systemctl show -p TimersCalendar --value "$unit")"
    [[ "$calendar" == *next_elapse=[!\(]* ]] || die "$unit has no next run"
    next="$(systemctl show -p NextElapseUSecRealtime --value "$unit")"
  done
  for unit in "${WATCHES[@]}"; do
    [[ -e "$release/infra/dispatcher/$unit" ]] || continue
    systemctl enable --quiet "$unit"
    systemctl restart "$unit"
  done
  # Only a release from before the dispatcher (P3.2) has none to run.
  if [[ ! -e "$release/packages/dispatcher/src/main.ts" ]]; then
    systemctl disable --quiet --now "$UNIT"
    return 0
  fi
  # Fail unless the dispatcher is still running after its RestartSec, and
  # without having been restarted in between (Type=simple returns at fork).
  systemctl enable --quiet "$UNIT"
  systemctl restart "$UNIT"
  sleep 15
  state="$(systemctl show -p SubState --value "$UNIT") after $(systemctl show -p NRestarts --value "$UNIT") restarts"
  if [[ "$state" != "running after 0 restarts" ]]; then
    journalctl -u "$UNIT" -n 20 --no-pager -o cat >&2
    die "$UNIT is $state; its last lines are above"
  fi
  # Up is not yet working. A release from before this test has none.
  [[ -e "$release/infra/dispatcher/smoke.ts" ]] || return 0
  if ! (cd "$release" && "$bun" infra/dispatcher/smoke.ts "$(basename "$release")"); then
    journalctl -u "$UNIT" -n 20 --no-pager -o cat >&2
    die "$(basename "$release") is up and does not work; the smoke test says why, and the last lines of $UNIT are above"
  fi
}

# The state file as it was before the switch. A release may bring it to a newer
# schema, which the one before refuses; then going back takes this copy. The
# dispatcher is stopped meanwhile, but live proofs may have the file open too, so
# SQLite makes the copy: one of its files alone may lack what was written last.
on_state() { # as the user it belongs to, since SQLite may make files beside it
  runuser -u dispatcher -- "$DEST/bun" -e \
    "const d = new (require('bun:sqlite').Database)('$STATE/state.sqlite'); $1; d.close()"
}
schema() { on_state "console.log(d.query('PRAGMA user_version').get().user_version)"; }
keep_state() {
  rm -rf "$KEPT" "$STATE/state.copy"
  [[ -e "$STATE/state.sqlite" ]] || return 0
  install -d -m 0700 "$KEPT"
  on_state "d.run('PRAGMA busy_timeout = 10000'); d.run(\"VACUUM INTO '$STATE/state.copy'\")"
  chmod --reference="$STATE/state.sqlite" "$STATE/state.copy"
  mv "$STATE/state.copy" "$KEPT/state.sqlite"
  OLD_SCHEMA="$(schema)"
}
put_state_back() {
  local now
  [[ -n "$OLD_SCHEMA" ]] || return 0
  systemctl stop "$UNIT"
  now="$(schema)"
  [[ "$now" != "$OLD_SCHEMA" ]] || return 0
  # They would go on with the file that is taken away here. go_live starts the timers again.
  systemctl stop "$PROOFS.timer" "$COPY.timer" "$DRILL.timer" "$PROOFS.service" "$QUICK.service" "$COPY.service" "$DRILL.service"
  rm -rf "$KEPT-newer"
  install -d -m 0700 "$KEPT-newer"
  mv "$STATE"/state.sqlite* "$KEPT-newer/"
  cp -p "$KEPT/state.sqlite" "$STATE/"
  echo "setup.sh: $(basename "$RELEASE") had brought the state file from schema $OLD_SCHEMA to $now: the one from before the switch is back, the newer is in $KEPT-newer" >&2
}
OLD_BUN="$(readlink -f /usr/local/bin/bun)"
OLD_SCHEMA=""
SWITCHING=1
if [[ -n "$OLD" ]]; then
  systemctl stop "$UNIT"
  keep_state
fi
go_live "$RELEASE" "$DEST/bun"
SWITCHING=""
RESULT=live

# Keep this release and the two before it that were live; a deploy that failed
# never was, and goes. A newer one is being unpacked by another deploy, and one
# that something still works in, as live proofs do for hours, goes the next time.
tidy() {
  local bad=0 kept=0 name used
  used="$(readlink /proc/[0-9]*/cwd || true)"
  touch "$RELEASE/.live" || bad=1
  if [[ -d "$OLD" ]]; then touch "$OLD/.live" || bad=1; fi
  while IFS= read -r name; do
    [[ "$name" < "$(basename "$RELEASE")" ]] || continue
    if [[ -e "$RELEASES/$name/.live" ]] && ((kept < 2)); then
      kept=$((kept + 1))
    elif [[ "$used"$'\n' == *"$RELEASES/$name"[/$'\n']* ]]; then
      echo "setup.sh: $name is still in use, so it stays until the next deploy"
    else
      rm -rf "${RELEASES:?}/$name" || bad=1
    fi
  done < <(find "$RELEASES" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort -rn)
  return "$bad"
}
tidy || echo "WARNING: could not tidy $RELEASES; the new release is live all the same" >&2

[[ -s /etc/agent-factory/secrets/forge-deploy.token ]] ||
  echo "WARNING: /etc/agent-factory/secrets/forge-deploy.token is missing or empty; this host does not follow main without it" >&2
for secret in proxmox-token forge-agent-bot.token; do
  runuser -u dispatcher -- test -s "/etc/agent-factory/secrets/$secret" ||
    echo "WARNING: /etc/agent-factory/secrets/$secret is missing, empty or unreadable to the dispatcher; the template rebuild fails without it, and /status cannot list the VMs without the first" >&2
done
runuser -u dispatcher -- test -s /etc/agent-factory/secrets/alerts-webhook.url ||
  echo "WARNING: /etc/agent-factory/secrets/alerts-webhook.url is missing, empty or unreadable to the dispatcher; nobody is told when something is wrong without it" >&2
runuser -u dispatcher -- test -s /etc/agent-factory/secrets/state-copies.token ||
  echo "WARNING: /etc/agent-factory/secrets/state-copies.token is missing, empty or unreadable to the dispatcher; no copies of the state are made without it" >&2
# The operator sends it by hand, from another machine.
CONTEXT=/etc/agent-factory/context.md
head="$(runuser -u dispatcher -- head -n 1 "$CONTEXT" || true)"
if [[ "$head" == "<!-- agent-factory context "* ]]; then
  # It may lag the release on purpose (it waits on the benchmark), so this only says its age.
  echo "setup.sh: the live context was built $(awk '{print $4}' <<<"$head"); a later change to config/context goes live only once it is sent"
else
  echo "WARNING: $CONTEXT is missing or unreadable to the dispatcher; build and send it with bun run dispatcher:context" >&2
fi
state="$(systemctl is-active "$UNIT" || true)"
[[ "$state" == active ]] || die "the switch worked, but $UNIT is now $state; see journalctl -u $UNIT"
# Only those that need no agent, beside the work that goes on; the agents'
# run every night. Nobody waits here: GET /proofs says how they went. If some are running,
# these wait for them, or hand over to this release's.
systemctl start --no-block "$QUICK.service" || die "the switch worked, but the quick live proofs did not start"
echo "dispatcher host ready: $(basename "$RELEASE"), bun $BUN_VERSION, user dispatcher, sandbox probes ok, $UNIT active, quick live proofs going, all of them next ${next:-after the ones that run now}"
