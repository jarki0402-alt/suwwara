#!/usr/bin/env bash
# Brings back a Suwwara container that Docker itself gave up on.
#
# `restart: unless-stopped` covers a process that exits: Docker starts it again in seconds. It does not cover Docker
# failing to start it. 2026-12-19: ytdlp-service's watchdog exited as designed, and Docker's restart failed with
# "failed to create task for container: AlreadyExists" (a containerd leftover). The container then sat "exited" for
# ~17 hours, every new song failing, until someone looked. Removing the container and creating a fresh one (new id,
# nothing for containerd to collide with) is what fixed it by hand; this does the same, only for that case.
#
# Run by suwwara-watchdog.timer every 2 minutes (a few ms of `docker inspect`, no process left running, so nothing
# added to the 1GB VM's RAM). Deliberate stops are left alone: `docker stop` / `docker compose stop` end with code
# 0/137/143 and no State.Error. Logs go to the journal: `journalctl -u suwwara-watchdog`.
#
# Off switch: `sudo touch /etc/suwwara-watchdog.disabled` (on again: remove the file).
# DRY_RUN=1 only says what it would do.
set -u

DIR="${SUWWARA_DIR:-$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd)}"
# Docker's own restart gets this long first, and a container that just exited is never raced.
GRACE_S="${GRACE_S:-120}"
DRY_RUN="${DRY_RUN:-0}"
SERVICES="postgres bgutil-provider ytdlp-service backend frontend discord-bot"

if [ -e /etc/suwwara-watchdog.disabled ]; then
  exit 0
fi
cd "$DIR" || { echo "suwwara-watchdog: cannot cd to $DIR"; exit 1; }

to_epoch() {
  # GNU date on the VM; BSD date (a Mac, for a dry run) needs the fraction and zone trimmed.
  date -d "$1" +%s 2>/dev/null || date -j -u -f '%Y-%m-%dT%H:%M:%S' "${1%%.*}" +%s 2>/dev/null || echo 0
}

now=$(date +%s)
for svc in $SERVICES; do
  profile=()
  [ "$svc" = discord-bot ] && profile=(--profile discord)
  id=$(docker compose ${profile[@]+"${profile[@]}"} ps -a -q "$svc" 2>/dev/null | head -n 1)
  [ -z "$id" ] && continue  # never created here (the bot without a token, say): nothing to bring back

  IFS='|' read -r status code finished created err < <(docker inspect -f '{{.State.Status}}|{{.State.ExitCode}}|{{.State.FinishedAt}}|{{.Created}}|{{.State.Error}}' "$id" 2>/dev/null)
  case "$status" in
    exited) since=$(to_epoch "$finished") ;;
    # "created" with an error is a start that never happened, the AlreadyExists case when `up` itself hit it.
    created) [ -n "$err" ] || continue; since=$(to_epoch "$created") ;;
    *) continue ;;
  esac
  if [ -z "$err" ]; then
    case "$code" in 0|137|143) continue ;; esac
  fi
  [ $((now - since)) -lt "$GRACE_S" ] && continue

  echo "suwwara-watchdog: $svc is $status (exit $code, error: ${err:-none}) for $((now - since))s, recreating it"
  if [ "$DRY_RUN" = 1 ]; then
    echo "suwwara-watchdog: DRY_RUN, would run: docker compose ${profile[*]+${profile[*]}} rm -sf $svc && docker compose ${profile[*]+${profile[*]}} up -d --no-build $svc"
    continue
  fi
  if docker compose ${profile[@]+"${profile[@]}"} rm -sf "$svc" && docker compose ${profile[@]+"${profile[@]}"} up -d --no-build "$svc"; then
    echo "suwwara-watchdog: $svc recreated"
  else
    echo "suwwara-watchdog: recreating $svc failed; if this repeats, Docker itself may need 'sudo systemctl restart docker'"
  fi
done
