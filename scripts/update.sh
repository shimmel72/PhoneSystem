#!/usr/bin/env bash
#
# Updates the deployment: pull, build, restart, push config to the switch.
#
#   sudo ./scripts/update.sh                             the newest code on main
#   sudo REF=v2026.12.1 ./scripts/update.sh              a named release (a tag, or a commit) instead
#   sudo ./scripts/update.sh --rollback                  back to the commit before the last update
#   sudo ./scripts/update.sh --rollback --with-database  and the database back to the copy taken then
#
# Every step here is one somebody has done by hand and got wrong in a way that
# looks like success.
#
# The repository is owned by the service account, and git refuses to operate on
# a repository owned by somebody else -- "detected dubious ownership". Run as
# yourself it fails; run under sudo it fails as root for the same reason. So
# the pull happens as the owner, whoever that is, worked out from the directory
# rather than assumed.
#
# And it reports the commit before and after. A pull that fetched nothing and a
# pull that failed look identical from the outside, and the symptom of the
# second is a portal that keeps behaving exactly as it did before it was
# "updated" -- which sends somebody debugging code they are not running.
#
# And when the pull changes this file, it is the new copy that does the rest
# of the update, not the one bash had already started on ("the rest is the
# new copy's", after the pull).
#
# And it can be undone. Before it changes anything it takes a copy of the
# database and writes down the commit it started from ("a way back"), and
# after the restart it waits for the portal to answer its health check rather
# than taking a running process for a working one. When the portal does not
# come up it says so, and gives the one command that goes back. It never goes
# back by itself: whether the old code or the new one is the lesser evil is
# for a person to decide.
#
set -euo pipefail

APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BRANCH="${BRANCH:-main}"
# This file, and what was in it when bash started on it, for after the pull.
SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
SELF_SUM="$(sha256sum 2>/dev/null < "$SELF" || true)"

say()  { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "run this with sudo -- it restarts the service and writes /etc/asterisk"

# Given to git on the command line, and it can come from the environment --
# `sudo BRANCH=stable ./scripts/update.sh` -- so it has to be a branch name,
# and not something git would take for an option.
case "$BRANCH" in
  ''|-*|*[!A-Za-z0-9._/+-]*) fail "BRANCH=\"$BRANCH\" is not a branch name" ;;
esac

# A named release, from the environment the same way -- `sudo REF=v2026.12.1
# ./scripts/update.sh` -- and given to git the same way, so it is held to the
# same rule. Which tag or commit it is, and that it is on origin/$BRANCH, is
# asked of git once it has fetched ("pull", below).
REF="${REF:-}"
if [ -n "$REF" ]; then
  case "$REF" in
    -*|*[!A-Za-z0-9._/+-]*) fail "REF=\"$REF\" is not the name of a tag or a commit" ;;
  esac
fi

# What else was asked for. Any other argument is passed on, as it always has
# been, to the copy a pull brings: a newer copy may know words this one does
# not.
ROLLBACK=""
WITH_DATABASE=""
for ARG in "$@"; do
  case "$ARG" in
    --rollback) ROLLBACK=1 ;;
    --with-database) WITH_DATABASE=1 ;;
  esac
done
if [ -n "$WITH_DATABASE" ] && [ -z "$ROLLBACK" ]; then
  fail "--with-database goes with --rollback: sudo $APP/scripts/update.sh --rollback --with-database"
fi
if [ -n "$ROLLBACK" ] && [ -n "$REF" ]; then
  fail "--rollback goes back to the commit before the last update, and REF= goes to the one it names: give one or the other"
fi

OWNER="$(stat -c '%U' "$APP")"
[ -n "$OWNER" ] || fail "cannot determine who owns $APP"
asowner() { sudo -u "$OWNER" -H "$@"; }

# Resolved here and called by absolute path below. sudo replaces PATH with its
# own secure_path, so `sudo -u someone npm` finds nothing when npm lives
# outside it -- and the failure is "command not found" partway through an
# update that has already pulled.
NPM="$(command -v npm || true)"
[ -n "$NPM" ] || fail "cannot find npm on PATH"
GIT="$(command -v git || true)"
[ -n "$GIT" ] || fail "cannot find git on PATH"

# ---- picking up from the copy that pulled
#
# When a pull changes this file, the copy that pulled hands the rest of the
# update to the new one (after the pull, where it says why), and tells it in
# PHONESYSTEM_UPDATE_PULLED that the pull is done: "process:commit", the
# process it handed over in and what HEAD was before the pull. exec keeps the
# process, so the number is this one's. The commit is BEFORE from here on, for
# a step that wants to know what the pull brought, and it can go to git on the
# command line, so it has to be one, as rev-parse --short writes it -- or
# "unknown", when that could not be read.
#
# Anything else is refused, before anything is pulled, rather than taken as a
# reason not to pull: an update that skips the pull and then builds and
# restarts is exactly the one that looks as if it worked. sudo's env_reset
# keeps the variable out of a plain `sudo ./scripts/update.sh`, whatever the
# caller's shell has set. Somebody who sets it by hand anyway -- with `sudo
# PHONESYSTEM_UPDATE_PULLED=...`, or in a root shell -- names a process that
# is not this one, and is refused. Only a shell that sets it to its own number
# and then execs this script gets past, and the update then says, where it
# would have pulled, that it is going on without a pull.
#
# It is taken out of the environment either way, so that nothing the update
# runs sees it. Its name and form stay as they are: the copy a pull brings
# next is the one that reads it.
PULLED_FROM=""
if [ -n "${PHONESYSTEM_UPDATE_PULLED+set}" ]; then
  HANDOFF="$PHONESYSTEM_UPDATE_PULLED"
  unset PHONESYSTEM_UPDATE_PULLED
  case "$HANDOFF" in
    "$$:unknown") PULLED_FROM=unknown ;;
    "$$:"*)
      if [[ ${HANDOFF#"$$:"} =~ ^[0-9a-f]{4,64}$ ]]; then
        PULLED_FROM="${HANDOFF#"$$:"}"
      fi
      ;;
  esac
  [ -n "$PULLED_FROM" ] || fail "PHONESYSTEM_UPDATE_PULLED=$(printf '%q' "$HANDOFF") was not set by the copy of this script that pulled, and would skip the pull. Nothing has been changed; run the update without it."
fi

# ---- where the way back is kept
#
# Beside the data, wherever server/.env puts it: the copies of the database
# taken before each update in pre-update/, and releases.log, a line for each
# update and rollback -- when, from which commit, to which, and the copy
# taken first. Where that is, and where the portal answers its health check,
# is read from server/.env by scripts/release.mjs with the loader every
# script uses, never by this file.
#
# Worked out once, here, before anything changes: a rollback can put the
# checkout back to a commit from before release.mjs existed, and still has to
# write down that it did and wait for the portal. With no node, no
# release.mjs or no server/.env to read, the update goes on without a copy
# or a record, and says so where it would have taken the copy.
NODE="$(command -v node || true)"
if [ -z "$NODE" ] && [ -x "$(dirname "$NPM")/node" ]; then
  NODE="$(dirname "$NPM")/node"
fi
DB_FILE=""
SNAPSHOT_DIR=""
RELEASES_LOG=""
HEALTH_URL=""
WHERE_WHY=""
if [ -z "$NODE" ]; then
  WHERE_WHY="node cannot be found, and it is what takes the copy"
elif [ ! -f "$APP/scripts/release.mjs" ]; then
  WHERE_WHY="this checkout has no scripts/release.mjs, which is what takes the copy"
elif WHERE="$("$NODE" "$APP/scripts/release.mjs" where 2>&1)"; then
  # Each has to be a plain path, as it goes to mv, cp and a shell redirect.
  is_path() { printf '%s' "$1" | grep -Eqx '/[A-Za-z0-9_./-]+'; }
  WHERE_DB="$(printf '%s\n' "$WHERE" | sed -n 's/^db=//p')"
  WHERE_SNAPSHOTS="$(printf '%s\n' "$WHERE" | sed -n 's/^snapshots=//p')"
  WHERE_LOG="$(printf '%s\n' "$WHERE" | sed -n 's/^log=//p')"
  WHERE_HEALTH="$(printf '%s\n' "$WHERE" | sed -n 's/^health=//p')"
  if is_path "$WHERE_DB" && is_path "$WHERE_SNAPSHOTS" && is_path "$WHERE_LOG"; then
    DB_FILE="$WHERE_DB"
    SNAPSHOT_DIR="$WHERE_SNAPSHOTS"
    RELEASES_LOG="$WHERE_LOG"
  else
    WHERE_WHY="the database's path in server/.env ($WHERE_DB) has characters this will not hand to a shell"
  fi
  if printf '%s' "$WHERE_HEALTH" | grep -Eqx 'http://127\.0\.0\.1:[0-9]{1,5}/api/health'; then
    HEALTH_URL="$WHERE_HEALTH"
  fi
else
  WHERE_WHY="$(printf '%s\n' "$WHERE" | tail -n 1)"
fi

# The full commit a tag or a commit id names, or nothing. Branch names and
# anything else git would take for a revision are not asked about: a release
# is a tag, or a commit.
ref_commit() {
  local found=""
  found="$(asowner "$GIT" -C "$APP" rev-parse --verify --quiet "refs/tags/$1^{commit}" 2>/dev/null || true)"
  if [ -z "$found" ] && printf '%s' "$1" | grep -Eqx '[0-9a-f]{4,64}'; then
    found="$(asowner "$GIT" -C "$APP" rev-parse --verify --quiet "$1^{commit}" 2>/dev/null || true)"
  fi
  printf '%s' "$found"
}

# A line in the releases log: when, what (update or rollback), from, to, and
# the copy of the database taken first ("-" for none). Tab-separated, so it
# reads as a table and awk reads it back. Never a reason for the update to
# stop: with no log, an update cannot be rolled back with --rollback, which
# is where every update was before there was one.
#
# A line already written for the same change is not written again: the copy
# a pull hands over to writes one too (below), for when the copy that pulled
# is from before there was a log.
#
# Root's, in a directory the service account owns, so it is never followed
# through a link. And it is kept to its last hundred lines.
RECORDED=""
record_release() {
  local last=""
  [ -n "$RELEASES_LOG" ] || return 0
  if [ -L "$RELEASES_LOG" ] || { [ -e "$RELEASES_LOG" ] && [ ! -f "$RELEASES_LOG" ]; }; then
    say "$RELEASES_LOG is not a plain file, so this $1 was not written down in it. Move it away."
    return 0
  fi
  last="$(tail -n 1 "$RELEASES_LOG" 2>/dev/null || true)"
  if [ "$2" != "$3" ] && [ "$(printf '%s\n' "$last" | cut -f 2-4)" = "$(printf '%s\t%s\t%s' "$1" "$2" "$3")" ]; then
    RECORDED=1
    return 0
  fi
  if ! printf '%s\t%s\t%s\t%s\t%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "${4:--}" >> "$RELEASES_LOG" 2>/dev/null; then
    say "Could not write to $RELEASES_LOG, so this $1 was not written down and --rollback will not find it."
    return 0
  fi
  RECORDED=1
  if [ "$(wc -l < "$RELEASES_LOG")" -gt 100 ]; then
    local keep=""
    keep="$(mktemp)"
    if tail -n 100 "$RELEASES_LOG" > "$keep"; then
      cat "$keep" > "$RELEASES_LOG" || true
    fi
    rm -f "$keep"
  fi
  return 0
}

if [ -z "$PULLED_FROM" ]; then
  say "app:     $APP"
  say "owner:   $OWNER"
  say "branch:  $BRANCH"
  if [ -n "$REF" ]; then
    say "release: $REF"
  fi
  if [ -n "$ROLLBACK" ]; then
    say "undoing: the last update${WITH_DATABASE:+, and the database with it}"
  fi
  say ""
fi

# ---- a database moved aside and never put back
#
# A rollback --with-database moves the database aside and puts the copy in
# its place, two renames apart. Stopped between them with no chance to tidy
# up -- the power going, a kill -9 -- the server is left with no database
# and the old one beside where it should be. Started on that, the portal
# makes a new, empty one, and the next push to the switch takes every phone
# off it. So nothing goes on from there, whatever was asked: the update says
# what it found and the commands that put the database back, and stops
# before it builds or restarts anything.
if [ -n "$DB_FILE" ] && [ ! -e "$DB_FILE" ]; then
  LEFT_ASIDE="$(ls -1d "$DB_FILE".before-rollback-* 2>/dev/null | grep -Ex '.*\.before-rollback-[0-9]{8}T[0-9]{6}Z' | sort | tail -n 1 || true)"
  if [ -n "$LEFT_ASIDE" ]; then
    say "There is no database at $DB_FILE, but $LEFT_ASIDE is beside it:"
    say "a rollback --with-database was stopped after it had moved the database aside and before it put the"
    say "copy in its place. Started now, the portal would make a new, empty database, and the next push would"
    say "take every phone off the switch. So this stops here, with nothing built or restarted."
    say ""
    say "Put the database back where it was:"
    say "  sudo mv $LEFT_ASIDE $DB_FILE"
    for SIDE in -wal -shm; do
      if [ -e "$LEFT_ASIDE$SIDE" ]; then say "  sudo mv $LEFT_ASIDE$SIDE $DB_FILE$SIDE"; fi
    done
    say "and then run again what you ran:"
    say "  sudo ${REF:+REF=$REF }$APP/scripts/update.sh${*:+ $*}"
    exit 1
  fi
fi

# ---- a way back
#
# Before anything changes: where the checkout is, and a copy of the database.
# An update used to pull, build and restart with neither, so an update that
# went wrong had nothing to go back to.
#
# The copy is taken through SQLite while the portal runs (release.mjs, with
# the nightly backup's own code for it), named with the commit it was taken
# at, and only the newest five are kept. No database yet, not enough room,
# or nothing to take it with: the update goes on without one, and says so.
# A copy is for going back; an update that refused to run without one would
# leave the server on the code it has, which is what the update was for.
#
# A rollback first finds what it goes back to, in the releases log, and
# refuses -- having changed nothing -- when nothing is written down there, or
# when the checkout is no longer where the last update left it (other than
# where a rollback that did not finish left it, below). With
# --with-database it takes no copy of its own: the database there now is
# moved aside whole, not deleted.
#
# Once an update, by the copy that pulls: a copy handed the update has
# nothing to add.
SNAPSHOT=""
TARGET=""
TARGET_SNAPSHOT=""
if [ -z "$PULLED_FROM" ]; then
  BEFORE="$(asowner "$GIT" -C "$APP" rev-parse --short HEAD 2>/dev/null || echo unknown)"

  if [ -n "$ROLLBACK" ]; then
    refuse() {
      for LINE in "$@"; do say "$LINE"; done
      say "Nothing has been changed."
      exit 1
    }
    [ -n "$RELEASES_LOG" ] || refuse "There is nothing to roll back to: where updates are written down could not be worked out -- $WHERE_WHY."
    [ -f "$RELEASES_LOG" ] || refuse "There is nothing to roll back to: no update has been written down on this server ($RELEASES_LOG is not there)."
    # The last change: an update that moved the code, or a rollback. An
    # update that found nothing new moved nothing and is passed over.
    LAST="$(awk -F '\t' '
      NF >= 4 && $2 == "update" && $3 != $4 { line = $0 }
      NF >= 4 && $2 == "rollback" { line = $0 }
      END { print line }
    ' "$RELEASES_LOG" 2>/dev/null || true)"
    LAST_WHEN="$(printf '%s\n' "$LAST" | cut -f 1)"
    LAST_FROM="$(printf '%s\n' "$LAST" | cut -f 3)"
    LAST_TO="$(printf '%s\n' "$LAST" | cut -f 4)"
    LAST_COPY="$(printf '%s\n' "$LAST" | cut -f 5)"
    case "$(printf '%s\n' "$LAST" | cut -f 2)" in
      update) ;;
      rollback)
        refuse "The last change written down in $RELEASES_LOG is a rollback, from $LAST_FROM to $LAST_TO, at $LAST_WHEN:" \
               "there is nothing before it to go back to. To go forward again, run the update as usual:" \
               "  sudo $APP/scripts/update.sh"
        ;;
      *) refuse "There is nothing to roll back to: no update that changed the code is written down in $RELEASES_LOG." ;;
    esac
    if ! printf '%s' "$LAST_FROM" | grep -Eqx '[0-9a-f]{4,64}'; then
      refuse "Where the checkout was before the last update ($LAST_FROM) could not be read when it ran, so there is no commit to go back to."
    fi
    TARGET_FULL="$(ref_commit "$LAST_FROM")"
    [ -n "$TARGET_FULL" ] || refuse "The commit before the last update, $LAST_FROM, is not in this checkout, so it cannot be gone back to."
    # A rollback is written down only once it has restarted the portal (and
    # put the database back, when asked to), so one that stopped before that
    # -- a build that failed, a dropped connection -- left the checkout at
    # the commit it goes back to with the update still the last thing
    # written down. Run again, it finishes: moving the checkout is then
    # nothing, and the rest is done as the first time.
    HEAD_NOW="$(asowner "$GIT" -C "$APP" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null || true)"
    RESUMING=""
    if [ -n "$HEAD_NOW" ] && [ "$HEAD_NOW" = "$TARGET_FULL" ]; then
      RESUMING=1
    elif [ "$HEAD_NOW" != "$(ref_commit "$LAST_TO")" ]; then
      refuse "The last update written down went from $LAST_FROM to $LAST_TO, and the checkout is at $BEFORE now: something has" \
             "moved it since, and going back to $LAST_FROM would undo that as well. If that is what you want:" \
             "  sudo REF=$LAST_FROM $APP/scripts/update.sh"
    fi
    TARGET="$LAST_FROM"
    UNDOING="$LAST_TO"
    COPY_SAYS=""
    if [ -n "$WITH_DATABASE" ]; then
      if ! printf '%s' "$LAST_COPY" | grep -Eqx 'phonesystem-[0-9]{8}T[0-9]{6}Z-([0-9a-f]{4,64}|unknown)\.db'; then
        refuse "No copy of the database was taken before that update, so there is none to put back. Without --with-database" \
               "the code goes back and the database stays as it is:" \
               "  sudo $APP/scripts/update.sh --rollback"
      fi
      if ! systemctl list-unit-files phonesystem.service >/dev/null 2>&1; then
        refuse "The database is put back only where systemd runs the portal, which has to be stopped first, and there is no phonesystem.service here."
      fi
      COPY_SAYS="$("$NODE" "$APP/scripts/release.mjs" check "$LAST_COPY" 2>&1)" || refuse "$COPY_SAYS"
      TARGET_SNAPSHOT="$LAST_COPY"
    fi
    if [ -n "$RESUMING" ]; then
      say "The checkout is already at $TARGET: a rollback from $UNDOING was started and did not finish. This finishes it."
    else
      say "Going back from $BEFORE to $TARGET, where the checkout was before the update at $LAST_WHEN."
    fi
    if [ -n "$WITH_DATABASE" ]; then
      say "$COPY_SAYS"
      say "THE DATABASE GOES BACK TO THAT COPY. Everything entered in the portal since that update -- accounts, lines,"
      say "numbers, settings, voicemail and call records, invoices -- is LOST from it. The database as it is now is moved"
      say "aside, not deleted, and where it is is said when it is done."
    else
      say "The database is left as it is: what the code changes in it is only ever added to, and the older code starts on it."
    fi
    say ""
  fi

  if [ -z "$WITH_DATABASE" ]; then
    if [ -n "$WHERE_WHY" ]; then
      say "No copy of the database was taken first: $WHERE_WHY. The update goes on without one."
    else
      SNAPSHOT_ERR="$(mktemp)"
      if SNAPSHOT_OUT="$("$NODE" "$APP/scripts/release.mjs" snapshot "$BEFORE" 2>"$SNAPSHOT_ERR")" \
         && printf '%s' "$SNAPSHOT_OUT" | grep -Eqx 'phonesystem-[0-9]{8}T[0-9]{6}Z-([0-9a-f]{4,64}|unknown)\.db'; then
        SNAPSHOT="$SNAPSHOT_OUT"
        cat "$SNAPSHOT_ERR"
      else
        say "No copy of the database was taken first:"
        sed 's/^/  /' "$SNAPSHOT_ERR"
        say "The update goes on without one."
      fi
      rm -f "$SNAPSHOT_ERR"
    fi
    say ""
  fi
fi

# ---- pull
#
# Loud on failure. A pull that could not run must not be followed by a build
# and a restart that together look like a successful update.
#
# And once an update. A copy handed the update after a pull, above, starts
# here with the pull done.
#
# A rollback does not pull: it puts the checkout back to the commit it found
# above. A named release is fetched, and has to be on origin/$BRANCH -- a
# commit the next ordinary update can pull forward from. Both move the branch
# with reset --keep, the pull run in whichever direction: it changes only
# what differs between the two commits, and stops rather than lose anything
# edited in place. The checkout stays on $BRANCH, so the update after either
# is an ordinary pull.
if [ -n "$PULLED_FROM" ]; then
  BEFORE="$PULLED_FROM"
  # A copy from before there were rollbacks and named releases, given either,
  # pulls the newest code and hands it here -- the opposite of what was asked
  # (it is the copy there after a rollback to a commit that old). That pull
  # is undone, and nothing is built or restarted.
  STRAY=""
  if [ -n "$ROLLBACK" ]; then
    STRAY="--rollback was given to a copy of $SELF from before there were rollbacks, and it pulled the newest code instead."
  elif [ -n "$REF" ] && [ "$(ref_commit "$REF")" != "$(asowner "$GIT" -C "$APP" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null || true)" ]; then
    STRAY="REF=$REF was given to a copy of $SELF from before there was REF, and it pulled the newest code on origin/$BRANCH instead."
  fi
  if [ -n "$STRAY" ]; then
    say "$STRAY"
    if [ "$BEFORE" != unknown ] && PUT_BACK="$(asowner "$GIT" -C "$APP" reset -q --keep "$BEFORE" 2>&1)"; then
      say "That pull is undone: the checkout is back at $BEFORE, and nothing was built or restarted."
    else
      say "Putting the checkout back failed${PUT_BACK:+: $PUT_BACK}. It is at $(asowner "$GIT" -C "$APP" rev-parse --short HEAD 2>/dev/null || echo unknown),"
      say "and nothing was built or restarted: the portal is running what it ran before."
    fi
    if [ -n "$ROLLBACK" ]; then
      say "Nothing was rolled back. That copy does not write updates down, so there is no update written down to go back to."
    else
      say "Nothing was updated. A named release needs a copy of $SELF that knows REF=: update as usual first, then"
      say "run this again."
    fi
    exit 1
  fi
  say "Continuing the update with the new copy of $SELF, without pulling again."
  say ""
elif [ -n "$ROLLBACK" ] || [ -n "$REF" ]; then
  if [ -n "$ROLLBACK" ]; then
    MOVE_TO="$TARGET"
  else
    say "Fetching $REF..."
    if ! asowner "$GIT" -C "$APP" fetch --tags origin "$BRANCH" 2>&1 | sed 's/^/  /'; then
      say ""
      say "The fetch failed. Nothing has been changed."
      exit 1
    fi
    MOVE_TO="$(ref_commit "$REF")"
    if [ -z "$MOVE_TO" ]; then
      say ""
      say "REF=$REF is not a tag or a commit on origin. Nothing has been changed. The newest tags:"
      say "  sudo -u $OWNER git -C $APP tag --sort=-creatordate | head"
      exit 1
    fi
    if ! asowner "$GIT" -C "$APP" merge-base --is-ancestor "$MOVE_TO" "refs/remotes/origin/$BRANCH" 2>/dev/null; then
      say ""
      say "$REF is not on origin/$BRANCH, so the update after this one could not pull forward from it."
      say "Nothing has been changed. A release is a tag on $BRANCH (docs/deploy-centos10.md, \"10. Upgrades\")."
      exit 1
    fi
  fi
  say "Moving the checkout to ${REF:-$MOVE_TO}..."
  if ! PUT_BACK="$(asowner "$GIT" -C "$APP" reset -q --keep "$MOVE_TO" 2>&1)"; then
    printf '%s\n' "$PUT_BACK" | sed 's/^/  /'
    say ""
    say "git would not move the checkout, so nothing has been changed. If it names files that would be"
    say "overwritten, something was edited in place: sudo -u $OWNER git -C $APP status"
    exit 1
  fi
else
  say "Pulling..."
  if ! asowner "$GIT" -C "$APP" pull --ff-only origin "$BRANCH" 2>&1 | sed 's/^/  /'; then
    say ""
    say "The pull failed. Nothing has been changed."
    say ""
    say "If it says 'dubious ownership', the repository belongs to $OWNER and you are not"
    say "them. That is what the sudo -u above is for, so this is something else --"
    say "read the message. If it says the working tree is dirty, something was edited"
    say "in place: sudo -u $OWNER git -C $APP status"
    exit 1
  fi
fi
AFTER="$(asowner "$GIT" -C "$APP" rev-parse --short HEAD)"

# ---- what the pull brought
#
# Said once, by the copy that pulled, as soon as it has: it is the one that
# knows where the checkout was before. Whatever comes after -- a hand-over, a
# new copy that does not parse and stops the update, a hand-over that fails,
# or a copy from before there were hand-overs, which pulls again and finds
# nothing new -- what this pull brought has been said, and the next update,
# which will find nothing new either, would not say it. A copy handed the
# update has nothing to add.
if [ -z "$PULLED_FROM" ]; then
  say ""
  if [ "$BEFORE" = "$AFTER" ] && [ -n "$ROLLBACK" ]; then
    say "Already at $AFTER, where the update at $LAST_WHEN started."
  elif [ "$BEFORE" = "$AFTER" ] && [ -n "$REF" ]; then
    say "Already at $AFTER, which is $REF."
  elif [ "$BEFORE" = "$AFTER" ]; then
    say "Already at $AFTER -- nothing new on origin/$BRANCH."
  elif [ "$BEFORE" = unknown ]; then
    say "Now at $AFTER. Where the checkout was before could not be read, so what changed is not listed."
  elif asowner "$GIT" -C "$APP" merge-base --is-ancestor "$AFTER" "$BEFORE" 2>/dev/null; then
    say "Went back $BEFORE -> $AFTER. No longer running:"
    asowner "$GIT" -C "$APP" --no-pager log --oneline "$AFTER..$BEFORE" | sed 's/^/  /'
  else
    say "Updated $BEFORE -> $AFTER"
    asowner "$GIT" -C "$APP" --no-pager log --oneline "$BEFORE..$AFTER" | sed 's/^/  /'
  fi
  say ""
fi

# ---- the rest is the new copy's
#
# git does not change this file in place when a pull changes it: it writes a
# new one where it was. bash goes on reading the old one, which it has open,
# so a step added here used to run only on the update after the one that
# brought it -- and nothing said so. That is how a switch's copy of its
# certificate expired: the update that installs the certbot hook had been
# run, by the copy from before, which did not install it.
#
# So when the file is not what it was when this started, the new copy takes
# over from here: after the pull, before anything is built, with the same
# arguments, and told (above) that the pull is done, so it neither pulls nor
# hands over again. The file is compared by checksum, not by asking git
# whether the pull touched it: the checksum answers the question that
# matters -- is what is running what is there -- and needs nothing from
# git, so it works when the commit before the pull is "unknown". With
# nothing to compare, it hands over anyway, which costs nothing: the new
# copy does not pull.
#
# The file is read through first, changed or not. bash reads a script as it
# runs it, so a copy with a mistake halfway down would do the first half of an
# update and then stop; this stops before either half, with nothing built or
# restarted. (bash -n runs nothing, a shopt included, so this file has to
# parse without one.) Unchanged, the file is this copy, which may not have
# come through here -- pulled by hand, say -- and would otherwise run on into
# its own mistake.
#
# And a pull that brought a copy that does not parse is undone. Left in the
# checkout, that copy is the next update, from the start, and with its
# mistake above the pull it could never pull the copy that mends it. Put
# back, the next update is this copy again, which pulls, and stops here
# again or hands over to the mended one. reset --keep is the pull run
# backwards: it changes only what the pull changed, and stops rather than
# lose anything edited in place. Where the checkout cannot be put back --
# that failed, or where it was is "unknown" -- the update says how to go on
# by hand.
#
# Run by the bash running this, not by the file's first line: under `sudo
# bash scripts/update.sh` the file need not be executable, and the bash that
# read it through is the one that runs it. BRANCH goes with it, so the new
# copy works on the branch this one pulled, whatever its own default.
#
# Except after going back: a rollback, or REF= naming a release older than
# what was running. Either is finished by the copy that started it, which is
# the one that knows how. The copy it went back to may be from before there
# were rollbacks, and would neither put the database back nor wait for the
# portal -- or from before there were hand-overs, and would ignore being told
# the pull is done, pull the newest code straight back, and finish the update
# there, with the releases log saying it had gone back. bash goes on reading
# this copy, which it has open.
GOING_BACK=""
if [ -n "$ROLLBACK" ]; then
  GOING_BACK=1
elif [ -z "$PULLED_FROM" ] && [ -n "$REF" ] && [ "$BEFORE" != "$AFTER" ] && [ "$BEFORE" != unknown ] \
     && asowner "$GIT" -C "$APP" merge-base --is-ancestor "$AFTER" "$BEFORE" 2>/dev/null; then
  GOING_BACK=1
fi
if [ -z "$PULLED_FROM" ] && [ -z "$GOING_BACK" ]; then
  if ! PARSED="$("$BASH" -n "$SELF" 2>&1)"; then
    say "bash cannot read $SELF:"
    printf '%s\n' "$PARSED" | sed 's/^/  /'
    say ""
    say "So the update stops here, with nothing built or restarted: the portal is running"
    say "what it ran before."
    if [ "$BEFORE" != "$AFTER" ] && [ "$BEFORE" != unknown ]; then
      if PUT_BACK="$(asowner "$GIT" -C "$APP" reset -q --keep "$BEFORE" 2>&1)"; then
        say "The pull is undone, and the checkout back at $BEFORE: the next update is the copy"
        say "that ran now, which stops here again until the copy on origin/$BRANCH is mended."
        say "Once it is, run the update again."
        exit 1
      fi
      say ""
      say "Putting the checkout back at $BEFORE failed:"
      printf '%s\n' "$PUT_BACK" | sed 's/^/  /'
    fi
    say ""
    say "The checkout is at $AFTER, and the copy bash cannot read is the one the next"
    say "update would run, which may stop before it pulls anything. Once the copy on"
    say "origin/$BRANCH is mended, pull it by hand, and then run the update:"
    say "  sudo -u $OWNER git -C $APP pull --ff-only origin $BRANCH"
    exit 1
  fi
fi

# ---- written down
#
# In the releases log ("where the way back is kept"), once the checkout has
# moved and before anything is built: an update whose build then fails has
# still changed the code, and is still what --rollback goes back from. By the
# copy that moved it, which knows where it was and which copy of the
# database it took; and by the copy it hands over to, which writes nothing
# when that line is already there -- and otherwise is the first copy that
# writes them, handed the update by one from before.
#
# A rollback is written down later, once it has restarted the portal with
# the database put back when that was asked ("restart", below). Written down
# here, a rollback whose build failed, or that was stopped partway, was taken
# for done: running it again was refused as going back from a rollback, and
# the database half of it could never be finished.
if [ -z "$ROLLBACK" ]; then
  record_release update "$BEFORE" "$AFTER" "$SNAPSHOT"
fi

if [ -z "$PULLED_FROM" ] && [ -z "$GOING_BACK" ]; then
  if [ -z "$SELF_SUM" ] || [ "$(sha256sum 2>/dev/null < "$SELF" || true)" != "$SELF_SUM" ]; then
    if [ -n "$SELF_SUM" ]; then
      say "That pull changed $SELF, and the copy running is the one from before it."
    else
      say "Whether that pull changed $SELF could not be checked, so the copy there takes over."
    fi
    export PHONESYSTEM_UPDATE_PULLED="$$:$BEFORE"
    export BRANCH
    # An exec that fails comes back here, to say where that leaves things
    # rather than end the update on bash's one line about the file: execfail
    # lets it come back, and only with -e off. Under -e bash exits from a
    # failed exec whatever follows it, execfail or not. The new copy sets its
    # own options.
    shopt -s execfail
    set +e
    exec "$BASH" "$SELF" "$@"
    fail "could not start the new copy of $SELF. Nothing has been built or restarted; run the update again, and the new copy runs from the start."
  fi
fi

# ---- which phones are there
#
# Before anything is built or restarted, so that what is lost can be told by
# account and by name afterwards (scripts/phones-back.mjs). An update never
# waits on it, and never fails because of it.
if [ -n "${NODE:-}" ] && [ -f "$APP/scripts/phones-back.mjs" ]; then
  PHONES="$(timeout 30 "$NODE" "$APP/scripts/phones-back.mjs" --before 2>/dev/null || true)"
  if [ -n "$PHONES" ]; then
    say "$PHONES"
    say ""
  fi
fi

# ---- build
#
# The order matters and is easy to get wrong: vite is a devDependency, so
# installing without dev dependencies first leaves nothing to build the
# interface with. Install everything, build, then prune.
#
# A rollback whose build fails says how to finish it: it is not written down
# as done, so the same command, run again once the build works, picks up
# where it stopped.
build_failed() {
  if [ -n "$ROLLBACK" ]; then
    printf 'error: %s\n' "$1" >&2
    say ""
    say "The checkout is at $AFTER, the commit the rollback goes back to, but it is not built: the portal was"
    say "not restarted${WITH_DATABASE:+, and the database was not put back}. Read what the build said above, and once it is"
    say "put right, the same command finishes the rollback:"
    say "  sudo $APP/scripts/update.sh --rollback${WITH_DATABASE:+ --with-database}"
    exit 1
  fi
  fail "$1"
}
say "Installing and building..."
asowner "$NPM" --prefix "$APP" ci --silent 2>&1 | tail -3 | sed 's/^/  /' || build_failed "npm ci failed"
asowner "$NPM" --prefix "$APP" run build --silent 2>&1 | tail -3 | sed 's/^/  /' || build_failed "build failed"
asowner "$NPM" --prefix "$APP" prune --omit=dev --silent 2>&1 | tail -2 | sed 's/^/  /' || true
say ""

# ---- reading uploaded hold music and prompts
#
# An account can upload its own hold music and recorded prompts. A WAV is
# converted inside the portal with nothing installed; an MP3, M4A or anything
# else compressed needs ffmpeg, and without it that upload is refused with a
# sentence saying so. Installed here when it is missing -- ffmpeg-free is in
# EPEL on EL10 -- and never a reason for the update to stop: a host without
# EPEL keeps working, it just takes WAV files only. Before the portal restarts,
# because the portal asks once whether ffmpeg is there and keeps the answer.
if ! command -v ffmpeg >/dev/null 2>&1 && command -v dnf >/dev/null 2>&1; then
  # Bounded: a host that cannot reach a mirror must not hold the update up.
  if timeout 300 dnf -q -y install ffmpeg-free >/dev/null 2>&1; then
    say "Installed ffmpeg-free, so uploaded MP3 and M4A hold music and prompts can be converted."
  else
    say "ffmpeg is not installed and dnf could not install ffmpeg-free. WAV uploads still work."
    say "  For MP3 and M4A uploads: sudo dnf install epel-release && sudo dnf install ffmpeg-free"
  fi
fi

# ---- restart
#
# The portal reads server/.env once, at start, so a configuration change is not
# live until this happens -- and neither is any of the code just pulled.
#
# And it is not done until the portal answers. This used to wait two seconds
# and ask systemd whether the unit was active, which it is from the moment
# node starts -- including for a portal about to stop on its first request,
# or still opening the database. So the health check is asked, every second,
# for up to a minute and a half (UPDATE_HEALTH_WAIT, in seconds, for a slower
# server), and what it found is said: the commit now running and whether it
# answers. Asked of the portal on this machine, where it answers in full --
# and never through a proxy: a root shell whose profile sets http_proxy sent
# it to the proxy, and a portal that was fine was reported as not coming up,
# with the update stopping before the push.
#
# When it does not come up: the journal, as before, and then the one command
# that goes back. Nothing is undone here. Going back is for a person to
# choose, knowing what the update was for.
#
# A rollback --with-database puts the database back here, between the build
# and the start, so the portal is stopped for seconds rather than for the
# build. The copy is laid out beside the database first, owned and labelled
# like it, while the portal still runs. Only then are the portal and the
# sync stopped, the database moved aside with its log beside it, and the copy
# moved into its place -- renames in one directory, so the database is
# missing for no longer than they take. The sync's timer is started again if
# it was on.
#
# It used to stop the portal and move the database aside before it made the
# copy, and an update stopped there -- Ctrl-C, a dropped ssh session -- left
# the server with no database at all: the portal, the next update or a
# reboot made a new, empty one, and the push that follows took every phone
# off the switch. Now, if this is stopped between moving the database aside
# and the copy being in place, the trap below moves the database back where
# it was and starts the portal and the sync again, on the code already gone
# back to -- where a rollback without the database would have left them --
# and says the same command finishes it. A stop with no chance to run the
# trap (the power going, a kill -9) is caught by the next run, before it
# starts anything ("a database moved aside and never put back", above).
HEALTH_WAIT="${UPDATE_HEALTH_WAIT:-90}"
if ! printf '%s' "$HEALTH_WAIT" | grep -Eqx '[0-9]{1,4}'; then
  HEALTH_WAIT=90
fi
DB_ASIDE=""
DB_PUT_BACK=""
# How far the swap has got: copying (the copy is being laid out), stopped
# (the portal and the sync have been told to stop), aside (the database has
# been moved aside), or nothing (not started, or finished).
SWAP=""
# Back to where it was before the swap started, from wherever it got to. Run
# by the trap, so the files are dealt with first and anything said last: a
# hung-up terminal can make printing fail, and nothing after that would run.
undo_swap() {
  local was="$SWAP" moved_back=""
  SWAP=""
  if [ "$was" = aside ] && [ -n "$DB_ASIDE" ] && [ -e "$DB_ASIDE" ] && [ ! -e "$DB_FILE" ]; then
    for SIDE in -wal -shm; do
      if [ -e "$DB_ASIDE$SIDE" ] && [ ! -e "$DB_FILE$SIDE" ]; then mv "$DB_ASIDE$SIDE" "$DB_FILE$SIDE" || true; fi
    done
    if mv "$DB_ASIDE" "$DB_FILE"; then moved_back=1; fi
  fi
  rm -f "$DB_FILE.restoring" || true
  if [ "$was" = stopped ] || [ "$was" = aside ]; then
    systemctl start phonesystem 2>/dev/null || true
    if [ -n "$SYNC_TIMER_WAS_ON" ]; then systemctl start phonesystem-sync.timer 2>/dev/null || true; fi
  fi
  if [ "$was" = aside ] && [ -z "$moved_back" ]; then
    say "  AND IT COULD NOT BE MOVED BACK: the database is $DB_ASIDE. Move it back before anything else:" || true
    say "    sudo mv $DB_ASIDE $DB_FILE" || true
  fi
  DB_ASIDE=""
  return 0
}
swap_stopped() {
  local code="$1"
  trap '' HUP INT TERM
  trap - EXIT
  local was="$SWAP"
  if [ -n "$was" ]; then
    undo_swap
    say "" || true
    say "The rollback was stopped before the database was put back. The database is as it was." || true
    if [ "$was" = copying ]; then
      say "The code has gone back to $AFTER and is built, but the portal was not restarted. The same command" || true
      say "finishes the rollback:" || true
    else
      say "The code has gone back to $AFTER, and the portal has been started again on it. The same command" || true
      say "finishes the rollback:" || true
    fi
    say "  sudo $APP/scripts/update.sh --rollback --with-database" || true
  fi
  exit "$code"
}
put_database_back() {
  local copy="$SNAPSHOT_DIR/$TARGET_SNAPSHOT"
  local reference="$DB_FILE"
  say "Putting the database back to the copy taken before that update..."
  trap 'swap_stopped 129' HUP
  trap 'swap_stopped 130' INT
  trap 'swap_stopped 143' TERM
  trap 'swap_stopped $?' EXIT
  SWAP=copying
  if [ ! -e "$DB_FILE" ]; then
    reference="$(dirname "$DB_FILE")"
  fi
  if ! { cp "$copy" "$DB_FILE.restoring" \
         && chown --reference="$reference" "$DB_FILE.restoring" \
         && { [ "$reference" != "$DB_FILE" ] || chmod --reference="$reference" "$DB_FILE.restoring"; }; }; then
    undo_swap
    say "  The copy could not be laid out beside the database, so the database was NOT put back. It is as it was."
    trap - HUP INT TERM EXIT
    return 0
  fi
  if systemctl is-active --quiet phonesystem-sync.timer 2>/dev/null; then
    SYNC_TIMER_WAS_ON=1
  fi
  SWAP=stopped
  if ! systemctl stop phonesystem.service; then
    undo_swap
    say "  The portal would not stop, so the database was NOT put back. It is as it was."
    trap - HUP INT TERM EXIT
    return 0
  fi
  systemctl stop phonesystem-sync.timer phonesystem-sync.service 2>/dev/null || true
  if [ -e "$DB_FILE" ]; then
    DB_ASIDE="$DB_FILE.before-rollback-$(date -u +%Y%m%dT%H%M%SZ)"
    if ! mv "$DB_FILE" "$DB_ASIDE"; then
      DB_ASIDE=""
      undo_swap
      say "  The database could not be moved aside, so it was NOT put back. It is as it was."
      trap - HUP INT TERM EXIT
      return 0
    fi
    SWAP=aside
    # Its log and index go with it under the same new name, so that it still
    # opens as what it was -- and so that they are not replayed into the copy.
    for SIDE in -wal -shm; do
      if [ -e "$DB_FILE$SIDE" ]; then mv "$DB_FILE$SIDE" "$DB_ASIDE$SIDE" || true; fi
    done
  fi
  if mv "$DB_FILE.restoring" "$DB_FILE"; then
    SWAP=""
    trap - HUP INT TERM EXIT
    DB_PUT_BACK=1
    command -v restorecon >/dev/null 2>&1 && restorecon -F "$DB_FILE" 2>/dev/null || true
    if [ -n "$DB_ASIDE" ]; then
      say "  Done. The database as it was until now is $DB_ASIDE: moved aside, not deleted."
      say "  Everything entered since the update is in it, and nowhere else. Remove it (and the -wal and -shm"
      say "  beside it) only once you are sure nothing in it is wanted."
    else
      say "  Done. There was no database there, so nothing was moved aside."
    fi
  else
    undo_swap
    trap - HUP INT TERM EXIT
    say "  The copy could not be put in place, so the database was NOT put back. It is as it was."
  fi
  return 0
}
# Whether the portal answers its health check, asked every second for up to
# HEALTH_WAIT seconds. Leaves what it answered, or why not, in HEALTH_SAID.
#
# The answer has to come from the portal just started. One started by hand
# and still holding the port answers too, while the one systemd started
# cannot listen -- so an answer from something that has been up for longer
# than this has been waiting is not the update's portal, and is said so.
wait_for_health() {
  local started=$SECONDS state="" uptime=""
  HEALTH_SAID=""
  while :; do
    if HEALTH_SAID="$(curl -sS --max-time 5 --noproxy 127.0.0.1 --fail "$HEALTH_URL" 2>&1)" \
       && printf '%s' "$HEALTH_SAID" | grep -q '"service":"phonesystem-api"'; then
      uptime="$(printf '%s' "$HEALTH_SAID" | sed -n 's/.*"uptime_seconds":\([0-9]*\).*/\1/p')"
      if [ -n "$uptime" ] && [ "$uptime" -gt $((SECONDS - started + 5)) ]; then
        HEALTH_SAID="what answers there has been running for ${uptime}s, so it is not the portal just restarted -- one started by hand?"
        return 1
      fi
      HEALTH_TOOK=$((SECONDS - started))
      return 0
    fi
    HEALTH_SAID="$(printf '%s\n' "$HEALTH_SAID" | tail -n 1 | cut -c 1-200)"
    # A portal that has stopped will not answer, however long this waits.
    state="$(systemctl is-active phonesystem 2>/dev/null || true)"
    if [ "$state" = failed ] || [ "$state" = inactive ]; then
      HEALTH_SAID="the service is $state"
      return 1
    fi
    if [ $((SECONDS - started)) -ge "$HEALTH_WAIT" ]; then
      return 1
    fi
    sleep 1
  done
}
# Whether the update.sh now in the checkout -- the one the next command runs
# -- knows --rollback. After REF= went back to an older release, it may not,
# and given --rollback it would pull the newest code instead; what it can do
# is go forward to that.
checkout_knows_rollback() { grep -qF -- '--rollback) ROLLBACK=1' "$SELF" 2>/dev/null; }
say_old_copy() {
  say "The update.sh now in the checkout is from before there were rollbacks. To go forward again, to the newest"
  say "code on origin/$BRANCH:"
  say "  sudo $APP/scripts/update.sh"
}

# A rollback is written down as done here, once the portal has been
# restarted on it ("written down", above) -- unless it was asked to put the
# database back and could not, which is then said at the end, with the
# command that tries again. Left unwritten, that command is not refused.
ROLLBACK_UNFINISHED=""
rollback_done() {
  [ -n "$ROLLBACK" ] || return 0
  if [ -n "$WITH_DATABASE" ] && [ -z "$DB_PUT_BACK" ]; then
    ROLLBACK_UNFINISHED=1
    return 0
  fi
  record_release rollback "$UNDOING" "$AFTER"
}
SYNC_TIMER_WAS_ON=""
if systemctl list-unit-files phonesystem.service >/dev/null 2>&1; then
  if [ -n "$WITH_DATABASE" ] && [ -n "$TARGET_SNAPSHOT" ]; then
    put_database_back
  fi
  say "Restarting the portal..."
  # A restart systemd refuses is a portal that will not come up, said below
  # with its log, rather than the update stopping on systemctl's one line.
  systemctl restart phonesystem || true
  rollback_done
  if [ -n "$SYNC_TIMER_WAS_ON" ]; then
    systemctl start phonesystem-sync.timer || say "  The sync's timer did not start again: sudo systemctl start phonesystem-sync.timer"
  fi
  UP=""
  if [ -n "$HEALTH_URL" ] && command -v curl >/dev/null 2>&1; then
    if wait_for_health; then
      UP=1
      say "  running $AFTER, and answering its health check at $HEALTH_URL (after ${HEALTH_TOOK}s)"
      if printf '%s' "$HEALTH_SAID" | grep -q '"stale":true'; then
        say "  But the interface it hands out is OLDER than its code -- the build above did not take. Run the"
        say "  update again, and read what the build says."
      fi
    else
      say "  FAILED: the portal did not answer its health check at $HEALTH_URL within ${HEALTH_WAIT}s"
      say "  (${HEALTH_SAID:-no answer}). The last of its log:"
    fi
  else
    # No curl, or no health check to ask: what the update did before.
    if [ -n "$HEALTH_URL" ]; then
      NOT_ASKED="curl is not installed: sudo dnf install curl"
    else
      NOT_ASKED="where it answers could not be read"
    fi
    sleep 2
    if systemctl is-active --quiet phonesystem; then
      UP=1
      say "  running $AFTER (its health check was not asked: $NOT_ASKED)"
    else
      say "  FAILED to start:"
    fi
  fi
  if [ -z "$UP" ]; then
    journalctl -u phonesystem -n 20 --no-pager -o cat 2>/dev/null | sed 's/^/    /' || true
    say ""
    if [ -n "$ROLLBACK" ]; then
      say "The rollback to $AFTER did not come up either. Nothing more has been undone. To go forward again to"
      say "the newest code, run the update as usual:"
      say "  sudo $APP/scripts/update.sh"
      if [ -n "$DB_ASIDE" ]; then
        say "The database from before the rollback is $DB_ASIDE."
      elif [ -n "$ROLLBACK_UNFINISHED" ]; then
        say "The database was not put back (above): it is the one from before the rollback."
      fi
    elif [ "$BEFORE" = "$AFTER" ]; then
      say "This update changed no code, so there is nothing to undo: the log above says why the portal will not start."
    elif [ "$BEFORE" = unknown ]; then
      say "Where the checkout was before this update could not be read, so there is no commit to go back to."
      say "The log above says why the portal will not start."
    elif ! checkout_knows_rollback; then
      say "Nothing has been undone."
      say_old_copy
    else
      say "Nothing has been undone. To go back to the code from before this update ($BEFORE), leaving the"
      say "database as it is:"
      if [ -n "$RECORDED" ]; then
        say "  sudo $APP/scripts/update.sh --rollback"
      else
        say "  sudo REF=$BEFORE $APP/scripts/update.sh"
      fi
    fi
    exit 1
  fi
  say ""
else
  rollback_done
fi

# ---- Asterisk's copy of the certificate
#
# The app's WebSocket on 8089 and desk phones on TLS (5061) are served from a
# copy of the Let's Encrypt certificate in /etc/asterisk/keys, because
# Asterisk cannot read /etc/letsencrypt. deploy/asterisk/certbot-deploy-hook.sh
# refreshes that copy each time certbot renews -- when it is installed, which
# nothing here used to do, and when it knows which certificate is Asterisk's,
# which it did not. A switch's copy expired with the renewed certificate
# sitting beside it, and every app sat on "Registering...".
#
# So the hook is installed on every update, as the repository's, with this
# checkout's server/.env written into it for the SIP host. And a copy that is
# missing, expired, or older than certbot's is refreshed now, rather than at
# the next renewal up to two months away.
#
# And it says, loudly, when certbot cannot renew that certificate at all. The
# same switch's certificates had been issued with `certbot certonly --manual`,
# somebody putting a DNS record in by hand, which certbot cannot do for
# itself: every `certbot renew` failed on them from the day they were due,
# there was never a renewal for the hook to copy, and nothing here noticed.
# The update goes on regardless -- nothing in it depends on the certificate.
#
# Only on the switch. A portal-only host has /etc/letsencrypt for its own web
# certificate and no Asterisk to give one to, and certbot runs every hook in
# renewal-hooks/deploy on every renewal -- so the hook installed there would
# fail each time, on a host where it has nothing to do.
LE_ETC=/etc/letsencrypt
ASTERISK_KEYS_DIR=/etc/asterisk/keys
HOOK_SRC="$APP/deploy/asterisk/certbot-deploy-hook.sh"
HOOK_DST="$LE_ETC/renewal-hooks/deploy/asterisk-keys.sh"
# When a certificate expires, in seconds since the epoch; 0 if unreadable.
cert_end() {
  date -d "$(openssl x509 -in "$1" -noout -enddate 2>/dev/null | sed -n 's/^notAfter=//p')" +%s 2>/dev/null || echo 0
}
# One setting, $1, from the [renewalparams] section of certbot's renewal
# configuration $2, which says how the certificate was issued and so how
# certbot renews it. certbot reads the file with configobj: `key = value`,
# # comments on their own line or after a value that is not quoted, a value
# in quotes or not. Empty when it is not set.
#
# Or in triple quotes, which certbot writes for a hook with both kinds of
# quote in it (manual_auth_hook = '''/a.sh "x" 'y''''), or a newline: on one
# line, the value ends at the first closing quotes with nothing after them
# but a comment, so a quote at its end stays in it; otherwise it goes on to
# the first line after it with the quotes in, and those lines are the value
# whatever they look like. Read as anything else, such a hook was empty, and
# the update said certbot could not renew a certificate that it could.
renewal_param() {
  awk -v key="$1" '
    # Where on s the value in triple quotes q ends, as above; 0 for nowhere.
    function closing(s, q,    at, p) {
      at = 0
      while ((p = index(substr(s, at + 1), q)) > 0) {
        at += p
        if (substr(s, at + 3) ~ /^[[:space:]]*(#.*)?$/) return at
      }
      return 0
    }
    { sub(/\r$/, "") }
    multi != "" {
      if (index($0, multi)) {
        at = closing($0, multi)
        if (mine) found = at ? value "\n" substr($0, 1, at - 1) : ""
        multi = ""
      } else {
        value = value "\n" $0
      }
      next
    }
    /^[[:space:]]*(#|$)/ { next }
    /^[[:space:]]*\[/ { section = $0; gsub(/[[:space:]]/, "", section); sub(/#.*$/, "", section); next }
    /=/ {
      line = $0
      sub(/^[[:space:]]*/, "", line)
      name = line
      sub(/[[:space:]]*=.*$/, "", name)
      gsub(/^["\047]|["\047]$/, "", name)
      mine = section == "[renewalparams]" && name == key
      value = line
      sub(/^[^=]*=[[:space:]]*/, "", value)
      q = substr(value, 1, 3)
      if (q == "\047\047\047" || q == "\"\"\"") {
        value = substr(value, 4)
        at = closing(value, q)
        if (at) {
          if (mine) found = substr(value, 1, at - 1)
        } else if (index(value, q)) {
          # Something after the closing quotes: configobj refuses the file.
          if (mine) found = ""
        } else {
          multi = q
        }
        next
      }
      if (!mine) next
      q = substr(value, 1, 1)
      if (q == "\"" || q == "\047") {
        value = substr(value, 2)
        end = index(value, q)
        if (end) value = substr(value, 1, end - 1)
      } else {
        sub(/[[:space:]]*#.*$/, "", value)
        sub(/[[:space:]]+$/, "", value)
      }
      found = value
    }
    END { print found }
  ' "$2"
}
if [ -d "$LE_ETC" ] && [ -f "$HOOK_SRC" ] && [ -d "$(dirname "$ASTERISK_KEYS_DIR")" ]; then
  HOOK_TMP="$(mktemp)"
  # The .env this checkout's portal reads, in place of the default the hook
  # ships with -- unless the path has a character the hook's shell would
  # read as something other than part of a path.
  if printf '%s' "$APP" | grep -Eq '^[A-Za-z0-9_./-]+$'; then
    PORTAL_ENV_FILE="$APP/server/.env" awk '
      /^PORTAL_ENV="\$\{PORTAL_ENV:-[^}]*\}"$/ { print "PORTAL_ENV=\"${PORTAL_ENV:-" ENVIRON["PORTAL_ENV_FILE"] "}\""; next }
      { print }
    ' "$HOOK_SRC" > "$HOOK_TMP"
  else
    cp "$HOOK_SRC" "$HOOK_TMP"
  fi
  if [ ! -d "$(dirname "$HOOK_DST")" ]; then
    install -d -m 0755 -o root -g root "$(dirname "$HOOK_DST")"
  fi
  if ! cmp -s "$HOOK_TMP" "$HOOK_DST"; then
    install -m 0755 -o root -g root "$HOOK_TMP" "$HOOK_DST"
    say "Installed $HOOK_DST: each renewal of the switch's certificate is copied to Asterisk."
    say ""
  fi
  rm -f "$HOOK_TMP"

  CERT_COPY="$ASTERISK_KEYS_DIR/fullchain.pem"
  HOOK_ERR="$(mktemp)"
  # The hook says which certificate it would copy, by the same rules it
  # copies by.
  if LINEAGE="$(LETSENCRYPT_LIVE="$LE_ETC/live" ASTERISK_KEYS="$ASTERISK_KEYS_DIR" \
                "$HOOK_DST" --lineage 2>"$HOOK_ERR")"; then
    # Whether certbot can renew it. Issued with --manual and no
    # --manual-auth-hook, it cannot: certbot renews non-interactively, even
    # run from a terminal, and the manual plugin will not start that way
    # without a hook. certbot reads "None" back as no hook at all.
    CERT_NAME="$(basename "$LINEAGE")"
    RENEWAL_CONF="$LE_ETC/renewal/$CERT_NAME.conf"
    MANUAL=""
    if [ -r "$RENEWAL_CONF" ]; then
      case "$(renewal_param authenticator "$RENEWAL_CONF")" in
        manual | *:manual)
          AUTH_HOOK="$(renewal_param manual_auth_hook "$RENEWAL_CONF")"
          if [ -z "$AUTH_HOOK" ] || [ "$AUTH_HOOK" = None ]; then MANUAL=1; fi
          ;;
      esac
    fi

    STALE=""
    if [ ! -f "$CERT_COPY" ]; then
      STALE="Asterisk had no copy"
    elif ! openssl x509 -in "$CERT_COPY" -noout -checkend 0 >/dev/null 2>&1; then
      STALE="Asterisk's copy expired $(openssl x509 -in "$CERT_COPY" -noout -enddate 2>/dev/null | sed -n 's/^notAfter=//p' || true)"
    elif [ "$(cert_end "$CERT_COPY")" -lt "$(cert_end "$LINEAGE/fullchain.pem")" ]; then
      STALE="Asterisk's copy was older than certbot's"
    fi
    if [ -n "$STALE" ]; then
      if LETSENCRYPT_LIVE="$LE_ETC/live" ASTERISK_KEYS="$ASTERISK_KEYS_DIR" RENEWED_LINEAGE="$LINEAGE" \
           "$HOOK_DST" >/dev/null 2>"$HOOK_ERR"; then
        say "Copied the certificate in $LINEAGE to Asterisk ($STALE) and reloaded"
        say "its HTTP server, so the app's WebSocket on 8089 has it now. Desk phones on TLS (5061) get it"
        say "when Asterisk restarts, which drops the calls in progress -- so at a quiet moment:"
        say "  sudo systemctl restart asterisk"
      else
        say "Asterisk's copy of the certificate needs replacing ($STALE), and copying it failed:"
        sed 's/^/  /' "$HOOK_ERR"
      fi
      # Why, when that is known, is said below.
      if [ -z "$MANUAL" ] && ! openssl x509 -in "$LINEAGE/fullchain.pem" -noout -checkend 0 >/dev/null 2>&1; then
        say "certbot's own certificate in $LINEAGE has expired as well, so certbot is not renewing it:"
        say "  sudo certbot renew    and read what it says"
      fi
      say ""
    fi

    if [ -n "$MANUAL" ]; then
      ENDS="$(date -u -d "@$(cert_end "$LINEAGE/fullchain.pem")" +%Y-%m-%d 2>/dev/null || echo 'an unknown date')"
      if openssl x509 -in "$LINEAGE/fullchain.pem" -noout -checkend 0 >/dev/null 2>&1; then
        WHEN="It runs out on $ENDS, and every certbot renew from a month before that fails on it."
        THEN="When it runs out, every app sits on \"Registering...\" and desk phones on TLS cannot connect."
      else
        WHEN="It ran out on $ENDS, and every certbot renew for a month before that failed on it."
        THEN="Until it is renewed, every app sits on \"Registering...\" and desk phones on TLS cannot connect."
      fi
      say "------------------------------------------------------------------------------------------"
      say "certbot CANNOT RENEW the switch's certificate, in $LINEAGE."
      say "It was issued with certbot --manual, a DNS record put in by hand, and $RENEWAL_CONF"
      say "names no --manual-auth-hook. $WHEN"
      say "$THEN"
      say "With DNS at Cloudflare, have certbot prove the name itself from now on:"
      say "  sudo dnf install python3-certbot-dns-cloudflare    (from EPEL)"
      say "  a Cloudflare API token that can edit DNS in the one zone, in /etc/letsencrypt/cloudflare.ini as"
      say "    dns_cloudflare_api_token = <token>; then sudo chmod 0600 /etc/letsencrypt/cloudflare.ini"
      say "  sudo certbot reconfigure --cert-name $CERT_NAME -a dns-cloudflare \\"
      say "    --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini --dns-cloudflare-propagation-seconds 30"
      say "  sudo certbot renew"
      say "$HOOK_DST copies the renewal to Asterisk; TLS on 5061 takes it when Asterisk restarts."
      say "Another DNS provider has its own certbot-dns-* plugin: docs/deploy-centos10.md, 7.9,"
      say "\"A certificate that renews itself\". The host's other certificates: sudo node $APP/scripts/asterisk-doctor.mjs"
      say "------------------------------------------------------------------------------------------"
      say ""
    fi
  else
    say "Could not tell which certificate is Asterisk's, so its copy was not checked:"
    sed 's/^/  /' "$HOOK_ERR"
    say ""
  fi
  rm -f "$HOOK_ERR"
fi

# ---- room for every app's WebSocket
#
# deploy/asterisk/http.conf shipped `sessionlimit = 100` and called it a limit
# per address. It is the whole server's: every connected app holds one session
# for as long as it is connected, so the hundred-and-first could not open its
# WebSocket or register. The shipped line, exactly as shipped, is raised to
# what the file ships now; any other value is somebody's choice and is kept.
#
# Not reloaded here: the update has never reloaded Asterisk's modules itself
# (the sync reloads only what it writes), and a reload of the HTTP server is
# for a quiet time.
HTTP_CONF=/etc/asterisk/http.conf
ASTERISK_PIDFILE=/var/run/asterisk/asterisk.pid
PROC=/proc
if [ -f "$HTTP_CONF" ] && grep -qx 'sessionlimit = 100' "$HTTP_CONF"; then
  HTTP_BACKUP="$HTTP_CONF.$(date +%Y%m%d%H%M%S).bak"
  cp -p "$HTTP_CONF" "$HTTP_BACKUP"
  HTTP_TMP="$(mktemp)"
  sed 's/^sessionlimit = 100$/sessionlimit = 1000/' "$HTTP_CONF" > "$HTTP_TMP"
  # Into the file that is there, so it keeps its owner, mode and SELinux label.
  cat "$HTTP_TMP" > "$HTTP_CONF"
  rm -f "$HTTP_TMP"
  say "Raised sessionlimit in $HTTP_CONF from 100 to 1000: it is how many apps can be connected"
  say "at once, not a limit per address. The file as it was is $HTTP_BACKUP."
  say "Asterisk takes it when its HTTP server reloads; at a quiet time (apps reconnect on their own):"
  say "  sudo asterisk -rx 'module reload http'"
  # Each session is a file descriptor in Asterisk, and calls need theirs
  # too. Read from the running process, which is the limit that applies.
  AST_PID="$(cat "$ASTERISK_PIDFILE" 2>/dev/null || true)"
  if ! printf '%s' "$AST_PID" | grep -Eq '^[1-9][0-9]*$'; then
    AST_PID="$(systemctl show asterisk -p MainPID --value 2>/dev/null || true)"
  fi
  NOFILE=""
  if printf '%s' "$AST_PID" | grep -Eq '^[1-9][0-9]*$'; then
    NOFILE="$(awk '/^Max open files/ { print $4 }' "$PROC/$AST_PID/limits" 2>/dev/null || true)"
  fi
  if printf '%s' "$NOFILE" | grep -Eq '^[0-9]+$' && [ "$NOFILE" -lt 1512 ]; then
    say "Asterisk may open only $NOFILE files, and each of those sessions is one. Raise that first and"
    say "restart Asterisk at a quiet moment instead of the reload (a restart drops calls, and takes both):"
    say "  sudo mkdir -p /etc/systemd/system/asterisk.service.d"
    say "  printf '[Service]\\nLimitNOFILE=8192\\n' | sudo tee /etc/systemd/system/asterisk.service.d/limits.conf"
    say "  sudo systemctl daemon-reload && sudo systemctl restart asterisk"
  fi
  say ""
fi

# ---- keep the switch's logs from filling the disk
#
# Nothing trims /var/log/asterisk unless something is told to, and a full
# disk takes the portal's sign-in and every phone's registration with it
# (see deploy/logrotate.d/phonesystem-asterisk). So the rotation is put in
# place here, where it cannot be a step somebody skipped -- unless a
# rotation for that directory is already there, which is somebody's
# decision and is left alone.
LOG_DIR=/var/log/asterisk
ROTATE_SRC="$APP/deploy/logrotate.d/phonesystem-asterisk"
ROTATE_DST=/etc/logrotate.d/phonesystem-asterisk
if [ -d "$LOG_DIR" ] && [ -d /etc/logrotate.d ] && [ -f "$ROTATE_SRC" ] && command -v logrotate >/dev/null 2>&1; then
  # phonesystem-cdr is ours and rotates one file of its own, so it is not
  # "another file covering these logs".
  if [ ! -f "$ROTATE_DST" ] && grep -rlqs --exclude=phonesystem-cdr "$LOG_DIR" /etc/logrotate.d; then
    say "Log rotation for $LOG_DIR is already set up by another file in /etc/logrotate.d; left as it is."
    say "  sudo node $APP/scripts/asterisk-doctor.mjs says whether it covers every log."
  else
    ROTATE_TMP="$(mktemp)"
    LOG_OWNER="$(stat -c '%U %G' "$LOG_DIR" 2>/dev/null || true)"
    # Rotate as whoever owns the directory, which logrotate insists on when
    # that is not root.
    if printf '%s' "$LOG_OWNER" | grep -Eq '^[A-Za-z0-9_.-]+ [A-Za-z0-9_.-]+$' && [ "$LOG_OWNER" != "root root" ]; then
      sed "s|^    # su OWNER GROUP\$|    su $LOG_OWNER|" "$ROTATE_SRC" > "$ROTATE_TMP"
    else
      cp "$ROTATE_SRC" "$ROTATE_TMP"
    fi
    if ! cmp -s "$ROTATE_TMP" "$ROTATE_DST" 2>/dev/null; then
      install -m 0644 -o root -g root "$ROTATE_TMP" "$ROTATE_DST"
      say "Installed log rotation for $LOG_DIR (a week kept, compressed): $ROTATE_DST"
    fi
    rm -f "$ROTATE_TMP"
  fi
fi

# ---- a local copy of every call record
#
# The portal hears about a finished call once, over the manager interface,
# and a call that ended while it was restarting or cut off from the switch
# used to be lost from history and from the bill. deploy/asterisk/
# cdr_custom.conf has Asterisk also write every record to
# /var/log/asterisk/cdr-custom/phonesystem.csv, which the portal reads back
# whenever it connects (server/src/services/cdr-backfill.js), and
# deploy/logrotate.d/phonesystem-cdr keeps that file to two weeks.
#
# Ours to replace: no file, a file carrying our marker line, or the stock
# sample (nothing in it but comments and section headers -- every mapping in
# Asterisk's sample is commented out). A cdr_custom.conf with mappings of
# somebody else's is theirs, and is left alone with a note of the line to add.
# Reloading cdr_custom touches no call in progress.
CDR_CONF_SRC="$APP/deploy/asterisk/cdr_custom.conf"
CDR_CONF_DST=/etc/asterisk/cdr_custom.conf
CDR_DIR=/var/log/asterisk/cdr-custom
CDR_ROTATE_SRC="$APP/deploy/logrotate.d/phonesystem-cdr"
CDR_ROTATE_DST=/etc/logrotate.d/phonesystem-cdr
if [ -d /etc/asterisk ] && [ -d /var/log/asterisk ] && [ -f "$CDR_CONF_SRC" ]; then
  CDR_OURS=0
  if [ ! -e "$CDR_CONF_DST" ]; then
    CDR_OURS=1
  elif grep -q '^; phonesystem-managed' "$CDR_CONF_DST"; then
    CDR_OURS=1
  else
    # Read to the end rather than with grep -q: under pipefail an early exit
    # makes the first grep die of SIGPIPE, and a long file of somebody's own
    # mappings then reads as empty and is replaced.
    CDR_ACTIVE="$(grep -Ev '^[[:space:]]*(;.*)?$' "$CDR_CONF_DST" | grep -Ev '^[[:space:]]*\[[^]]*\][[:space:]]*(;.*)?$' || true)"
    if [ -z "$CDR_ACTIVE" ]; then CDR_OURS=1; fi
  fi
  CDR_CHANGED=0
  if [ "$CDR_OURS" -eq 1 ]; then
    if ! cmp -s "$CDR_CONF_SRC" "$CDR_CONF_DST"; then
      if [ -f "$CDR_CONF_DST" ]; then
        if ! grep -q '^; phonesystem-managed' "$CDR_CONF_DST"; then
          cp -p "$CDR_CONF_DST" "$CDR_CONF_DST.$(date +%Y%m%d%H%M%S).bak"
        fi
        # Into the file that is there, so it keeps its owner, mode and SELinux label.
        cat "$CDR_CONF_SRC" > "$CDR_CONF_DST"
      else
        install -m 0644 -o "$(stat -c %u /etc/asterisk)" -g "$(stat -c %g /etc/asterisk)" "$CDR_CONF_SRC" "$CDR_CONF_DST"
        command -v restorecon >/dev/null 2>&1 && restorecon -F "$CDR_CONF_DST" 2>/dev/null || true
      fi
      CDR_CHANGED=1
      say "Installed $CDR_CONF_DST: Asterisk now keeps a local copy of each call record, which the"
      say "portal reads back after a restart or an outage so no call is missing from history or the bill."
    fi
  elif ! grep -q 'phonesystem\.csv' "$CDR_CONF_DST"; then
    say "$CDR_CONF_DST has mappings of its own, so it was left alone. To keep call records through"
    say "an outage, add the phonesystem.csv line from $CDR_CONF_SRC under its [mappings] and run:"
    say "  sudo asterisk -rx 'module reload cdr_custom.so'"
  fi
  # Where it writes. Asterisk does not create the folder, and without it the
  # copy is silently not kept. The switch's log owner, and its group can read:
  # that is the group the portal is in (docs/deploy-centos10.md §6).
  if [ ! -d "$CDR_DIR" ]; then
    # By number: a directory owned by an id with no name is still owned.
    CDR_OWNER="$(stat -c '%u' /var/log/asterisk 2>/dev/null || echo 0)"
    CDR_GROUP="$(stat -c '%g' /var/log/asterisk 2>/dev/null || echo 0)"
    install -d -m 2750 -o "$CDR_OWNER" -g "$CDR_GROUP" "$CDR_DIR"
    command -v restorecon >/dev/null 2>&1 && restorecon -R "$CDR_DIR" 2>/dev/null || true
    CDR_CHANGED=1
  fi
  if [ "$CDR_CHANGED" -eq 1 ] && [ "$CDR_OURS" -eq 1 ] && command -v asterisk >/dev/null 2>&1; then
    if asterisk -rx 'module show like cdr_custom' 2>/dev/null | grep -q 'cdr_custom\.so'; then
      CDR_SAID="$(asterisk -rx 'module reload cdr_custom.so' 2>&1 || true)"
    else
      CDR_SAID="$(asterisk -rx 'module load cdr_custom.so' 2>&1 || true)"
    fi
    if asterisk -rx 'module show like cdr_custom' 2>/dev/null | grep -q 'cdr_custom\.so'; then
      say "Asterisk's cdr_custom module has read it."
    else
      say "Asterisk did not load cdr_custom (${CDR_SAID:-no answer}). When Asterisk is running:"
      say "  sudo asterisk -rx 'module load cdr_custom.so'"
    fi
  fi
  # Its rotation, in a file of its own: phonesystem-asterisk is left out when
  # something else already rotates /var/log/asterisk, and then nothing would
  # trim this one.
  if [ -d /etc/logrotate.d ] && [ -f "$CDR_ROTATE_SRC" ] && command -v logrotate >/dev/null 2>&1; then
    if [ ! -f "$CDR_ROTATE_DST" ] && grep -rlqs 'cdr-custom/phonesystem\.csv' /etc/logrotate.d; then
      say "Rotation of $CDR_DIR/phonesystem.csv is already set up in /etc/logrotate.d; left as it is."
    else
      CDR_ROTATE_TMP="$(mktemp)"
      CDR_LOG_OWNER="$(stat -c '%U %G' /var/log/asterisk 2>/dev/null || true)"
      if printf '%s' "$CDR_LOG_OWNER" | grep -Eq '^[A-Za-z0-9_.-]+ [A-Za-z0-9_.-]+$' && [ "$CDR_LOG_OWNER" != "root root" ] \
         && [ "$CDR_LOG_OWNER" != "UNKNOWN UNKNOWN" ]; then
        sed "s|^    # su OWNER GROUP\$|    su $CDR_LOG_OWNER|" "$CDR_ROTATE_SRC" > "$CDR_ROTATE_TMP"
      else
        cp "$CDR_ROTATE_SRC" "$CDR_ROTATE_TMP"
      fi
      if ! cmp -s "$CDR_ROTATE_TMP" "$CDR_ROTATE_DST" 2>/dev/null; then
        install -m 0644 -o root -g root "$CDR_ROTATE_TMP" "$CDR_ROTATE_DST"
        say "Installed rotation for the call-record copy (two weeks kept, compressed): $CDR_ROTATE_DST"
      fi
      rm -f "$CDR_ROTATE_TMP"
    fi
  fi
fi

# ---- our own phones are not attackers
#
# A handset whose credentials the switch does not have fails exactly the way
# a scanner does, and the SIP jail used to ban the office it sat in for it.
# deploy/fail2ban/jail.d/phonesystem-exemptions.local has the jail ask
# deploy/bin/phonesystem-f2b-ignore before it counts a failure, and the
# helper looks in the list of addresses the portal has seen its phones on.
# The same file has the repeat jail leave out bans logged before
# /var/lib/phonesystem/repeat-jail-since.
#
# Unlike the jail files, these two belong to the repository and are put back
# on every update, overwriting what is there. The .conf files beside them are
# still never touched: the .local changes only the settings it names.
#
# Before the repeat jail below, so that on a server getting both at once the
# date is already written when that jail first reads fail2ban's log, and the
# four weeks it reads back are left out.
F2B_ETC=/etc/fail2ban
SIP_JAIL="$F2B_ETC/jail.d/phonesystem-asterisk.conf"
IGNORE_SRC="$APP/deploy/bin/phonesystem-f2b-ignore"
IGNORE_DST=/usr/local/sbin/phonesystem-f2b-ignore
EXEMPT_SRC="$APP/deploy/fail2ban/jail.d/phonesystem-exemptions.local"
EXEMPT_DST="$F2B_ETC/jail.d/phonesystem-exemptions.local"
REPEAT_SINCE=/var/lib/phonesystem/repeat-jail-since
# What one section of a jail file sets, from its [header] to the next, with
# the comments and blank lines left out: two copies that differ only in what
# they say about a setting give the same answer.
f2b_settings() {
  awk -v want="[$1]" '
    /^\[/ { sub(/[[:space:]]+$/, ""); on = ($0 == want); next }
    on && !/^[[:space:]]*([#;].*)?$/ { print }
  ' "$2" 2>/dev/null || true
}
if command -v fail2ban-client >/dev/null 2>&1 && [ -f "$SIP_JAIL" ] \
   && [ -f "$IGNORE_SRC" ] && [ -f "$EXEMPT_SRC" ]; then
  F2B_SAID=0
  F2B_NEW_SINCE=0
  # The helper first: the .local names it, and a jail asking a command that
  # is not there logs an error for every failure and counts it anyway.
  if ! cmp -s "$IGNORE_SRC" "$IGNORE_DST"; then
    install -m 0755 -o root -g root "$IGNORE_SRC" "$IGNORE_DST"
    say "Installed $IGNORE_DST, which the SIP jail asks before it counts a failure."
    F2B_SAID=1
  fi
  # Written once, never moved. Bans logged before it are not counted towards
  # a permanent one, which on a server where the repeat jail is already
  # running means from now: what it counted so far included bans from before
  # it was installed, and there is no telling those apart afterwards.
  # Root's, and not writable by the portal: whoever can move this date can
  # excuse any ban from the count. A directory already there is left as it is.
  if [ ! -f "$REPEAT_SINCE" ]; then
    if [ ! -d "$(dirname "$REPEAT_SINCE")" ]; then
      install -d -m 0755 -o root -g root "$(dirname "$REPEAT_SINCE")"
    fi
    date +%s > "$REPEAT_SINCE"
    chmod 0644 "$REPEAT_SINCE"
    say "Recorded $(date -d "@$(cat "$REPEAT_SINCE")" 2>/dev/null || cat "$REPEAT_SINCE") in $REPEAT_SINCE:"
    say "  the repeat-offender jail does not count bans logged before it."
    F2B_SAID=1
    F2B_NEW_SINCE=1
  fi
  if ! cmp -s "$EXEMPT_SRC" "$EXEMPT_DST" || [ "$F2B_NEW_SINCE" -eq 1 ]; then
    EXEMPT_OLD=""
    if [ -f "$EXEMPT_DST" ]; then
      EXEMPT_OLD="$(mktemp)"
      cp -p "$EXEMPT_DST" "$EXEMPT_OLD"
    fi
    # Whether the repeat jail's count is wrong, which is the only reason to
    # restart it: the date has just been written, so the count can hold bans
    # from before it; or what this file tells that jail to leave out has
    # changed (a server with no copy was told nothing), so the count was made
    # by the old rule. A comment, or a setting of the SIP jail's, is not a
    # reason. A restart forgets every ban the jail has counted, and fail2ban
    # does not read them again -- it carries on from where it had got to in
    # each log -- so an address one ban short of permanent starts from none.
    F2B_RESTART_REPEAT="$F2B_NEW_SINCE"
    if [ "$(f2b_settings phonesystem-repeat "$EXEMPT_SRC")" != \
         "$(f2b_settings phonesystem-repeat "${EXEMPT_OLD:-/dev/null}")" ]; then
      F2B_RESTART_REPEAT=1
    fi
    install -m 0644 -o root -g root "$EXEMPT_SRC" "$EXEMPT_DST"
    F2B_SAID=1
    # Checked before it is taken, as below: one fail2ban refuses is taken
    # back out, and the copy that was there before is put back.
    if fail2ban-client -t >/dev/null 2>&1; then
      if systemctl is-active --quiet fail2ban 2>/dev/null; then
        # The SIP jail is reloaded, which keeps what it has counted. The
        # repeat jail is RESTARTED when its count is wrong (above), and
        # otherwise not touched at all. Never reloaded: a reload would keep
        # the wrong count, and it also reads a newly rotated log as new and
        # counts its bans a second time (see the note on logpath in
        # phonesystem-repeat.conf). A restart starts its count afresh from
        # here, and the permanent bans it has made are put back from
        # fail2ban's database.
        F2B_OK=1
        fail2ban-client reload phonesystem-asterisk >/dev/null 2>&1 || F2B_OK=0
        F2B_REPEAT=0
        if [ "$F2B_RESTART_REPEAT" -eq 1 ] && fail2ban-client status phonesystem-repeat >/dev/null 2>&1; then
          F2B_REPEAT=1
          fail2ban-client reload --restart phonesystem-repeat >/dev/null 2>&1 || F2B_OK=0
        fi
        if [ "$F2B_OK" -eq 1 ]; then
          say "The SIP jail no longer counts failures from an address the portal has seen one of its"
          say "phones on ($EXEMPT_DST)."
          say "  sudo $IGNORE_DST known 203.0.113.7; echo \$?    0 means that address is exempt"
          if [ "$F2B_REPEAT" -eq 1 ]; then
            if [ "$F2B_NEW_SINCE" -eq 0 ]; then
              say "What the repeat-offender jail leaves out of its count has changed."
            fi
            say "The repeat-offender jail was restarted to count from now. Permanent bans it made before"
            say "stand: the portal's Security page lists them, marked permanent, if one is an office's."
          fi
        else
          say "Installed $EXEMPT_DST, but fail2ban did not reload. Check: sudo systemctl status fail2ban"
        fi
      else
        say "Installed $EXEMPT_DST. fail2ban is not running, so nothing is being banned at all:"
        say "  sudo systemctl enable --now fail2ban"
      fi
    else
      if [ -n "$EXEMPT_OLD" ]; then
        install -m 0644 -o root -g root "$EXEMPT_OLD" "$EXEMPT_DST"
      else
        rm -f "$EXEMPT_DST"
      fi
      say "$EXEMPT_DST was NOT installed: fail2ban refused the configuration with it in place."
      say "  sudo fail2ban-client -t    shows what it objects to, with the file copied in by hand from"
      say "  $APP/deploy/fail2ban/jail.d"
    fi
    if [ -n "$EXEMPT_OLD" ]; then
      rm -f "$EXEMPT_OLD"
    fi
  fi
  if [ "$F2B_SAID" -eq 1 ]; then
    say ""
  fi
fi

# ---- the third ban is for good
#
# deploy/fail2ban/jail.d/phonesystem-repeat.conf: an address the other jails
# have banned three times in four weeks is banned with no end date. Put in
# place here on a server that already runs this repository's SIP jail, for
# the same reason as the rotation above -- and only when it is not there
# yet. A copy that is there is somebody's, with their own addresses and
# their own number of chances in it, and is left alone.
REPEAT_JAIL="$F2B_ETC/jail.d/phonesystem-repeat.conf"
REPEAT_FILTER="$F2B_ETC/filter.d/phonesystem-repeat.conf"
if command -v fail2ban-client >/dev/null 2>&1 && [ -f "$SIP_JAIL" ] && [ ! -f "$REPEAT_JAIL" ] \
   && [ -f "$APP/deploy/fail2ban/jail.d/phonesystem-repeat.conf" ]; then
  REPEAT_TMP="$(mktemp)"
  # The addresses the SIP jail never bans are never banned here either: its
  # ignoreip line, and any lines it continues onto, replace the shipped one.
  IGNORE="$(awk '
    /^[[:space:]]*#/ { next }
    /^ignoreip[[:space:]]*=/ { keep = 1; text = $0; next }
    keep && /^[[:space:]]+[^[:space:]#]/ { text = text "\n" $0; next }
    { keep = 0 }
    END { print text }
  ' "$SIP_JAIL")"
  if [ -n "$IGNORE" ]; then
    # Through the environment, not -v: the list can run over several lines,
    # and awk reads a -v value for escapes.
    IGNORE="$IGNORE" awk '/^ignoreip[[:space:]]*=/ { print ENVIRON["IGNORE"]; next } { print }' \
      "$APP/deploy/fail2ban/jail.d/phonesystem-repeat.conf" > "$REPEAT_TMP"
  else
    cp "$APP/deploy/fail2ban/jail.d/phonesystem-repeat.conf" "$REPEAT_TMP"
  fi
  install -m 0644 -o root -g root "$APP/deploy/fail2ban/filter.d/phonesystem-repeat.conf" "$REPEAT_FILTER"
  install -m 0644 -o root -g root "$REPEAT_TMP" "$REPEAT_JAIL"
  rm -f "$REPEAT_TMP"
  # fail2ban checks the whole configuration before it is asked to take it.
  # One it refuses is taken back out, so a mistake here cannot leave the
  # server with no jails at its next restart.
  if fail2ban-client -t >/dev/null 2>&1; then
    if systemctl is-active --quiet fail2ban 2>/dev/null; then
      if fail2ban-client reload >/dev/null 2>&1; then
        say "Installed the repeat-offender jail: an address banned three times in four weeks is banned for good."
        say "  sudo fail2ban-client status phonesystem-repeat"
      else
        say "Installed the repeat-offender jail, but fail2ban did not reload. Check: sudo systemctl status fail2ban"
      fi
    else
      say "Installed the repeat-offender jail. fail2ban is not running, so nothing is being banned at all:"
      say "  sudo systemctl enable --now fail2ban"
    fi
  else
    rm -f "$REPEAT_JAIL" "$REPEAT_FILTER"
    say "The repeat-offender jail was NOT installed: fail2ban refused the configuration with it in place."
    say "  sudo fail2ban-client -t    shows what it objects to, with the files copied in by hand from"
    say "  $APP/deploy/fail2ban"
  fi
  say ""
fi

# ---- a call trace, when the portal asks for one
#
# Support queue has a "Trace a call" card for super administrators. The
# portal cannot reach Asterisk's console, so it leaves a request that these two
# units answer (scripts/call-trace.mjs). They sit idle until somebody presses
# the button. The same rules as the watchdog's below: the repository's files
# with this server's paths in them, put back whenever they differ, switched
# on once, when first installed. None of it can fail the update: without them
# the card gives the command to type instead.
TRACE_UNITS=/etc/systemd/system
TRACE_SRC="$APP/deploy/systemd"
if [ -d "$TRACE_UNITS" ] && [ -f "$TRACE_SRC/phonesystem-trace.path" ] && [ -f "$TRACE_SRC/phonesystem-trace.service" ] \
   && [ -f "$APP/scripts/call-trace.mjs" ] && systemctl list-unit-files phonesystem.service >/dev/null 2>&1; then
  TRACE_NODE="$(command -v node || true)"
  if [ -z "$TRACE_NODE" ] && [ -x "$(dirname "$NPM")/node" ]; then
    TRACE_NODE="$(dirname "$NPM")/node"
  fi
  TRACE_NEW=0
  TRACE_CHANGED=0
  TRACE_OK=1
  [ -f "$TRACE_UNITS/phonesystem-trace.path" ] || TRACE_NEW=1
  # Both paths go into a unit file through sed, so they have to be paths and
  # nothing sed or systemd would read as more than that.
  if [ -n "$TRACE_NODE" ] && ! printf '%s\n%s\n' "$APP" "$TRACE_NODE" | grep -Evq '^/[A-Za-z0-9_./-]+$'; then
    # The service first: the .path starts it.
    for TRACE_UNIT in phonesystem-trace.service phonesystem-trace.path; do
      TRACE_TMP="$(mktemp)"
      sed -e "s|/opt/phonesystem/app|$APP|g" -e "s|/usr/bin/node|$TRACE_NODE|g" "$TRACE_SRC/$TRACE_UNIT" > "$TRACE_TMP" || TRACE_OK=0
      if [ "$TRACE_OK" -eq 1 ] && ! cmp -s "$TRACE_TMP" "$TRACE_UNITS/$TRACE_UNIT"; then
        if install -m 0644 -o root -g root "$TRACE_TMP" "$TRACE_UNITS/$TRACE_UNIT" 2>/dev/null; then
          TRACE_CHANGED=1
        else
          TRACE_OK=0
        fi
      fi
      rm -f "$TRACE_TMP"
    done
  else
    TRACE_OK=0
  fi
  if [ "$TRACE_OK" -eq 1 ] && [ "$TRACE_CHANGED" -eq 1 ]; then
    command -v restorecon >/dev/null 2>&1 \
      && restorecon -F "$TRACE_UNITS/phonesystem-trace.service" "$TRACE_UNITS/phonesystem-trace.path" 2>/dev/null || true
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  if [ "$TRACE_OK" -eq 1 ] && [ "$TRACE_NEW" -eq 1 ]; then
    if systemctl enable --now phonesystem-trace.path >/dev/null 2>&1; then
      say "A call can now be traced from the portal: Support queue, \"Trace a call\" (super administrators only)."
    else
      say "Tracing a call from the portal is not ready: its unit did not start. Until it does, the page gives a command to type:"
      say "  sudo systemctl enable --now phonesystem-trace.path"
    fi
    say ""
  fi
fi

# ---- being told when it breaks
#
# Nothing used to tell anybody when Asterisk stopped, the carrier trunk
# dropped, the disk filled or a certificate was about to run out: the doctor
# finds all of those, and is run by hand by somebody who already suspects
# something. So the timer that runs scripts/watchdog.mjs every five minutes
# is put in place here, where it cannot be a step somebody skipped
# (docs/deploy-centos10.md, "Being told when it breaks", has what it watches).
#
# The same rules as the backup's units below: the repository's files with
# where this checkout and node really are written into them, put back
# whenever they differ, and the timer switched on once, when it is first
# installed. Switched off since, it stays off: that is somebody's decision,
# and the doctor says so.
#
# Nothing is sent from here. Where alerts go is read from server/.env by each
# run, and the one thing an update cannot know is whether a message arrives,
# so the owner is told how to send a test -- once, when it is first installed.
#
# And none of it can fail the update. A server with no watchdog is where
# every server was yesterday.
WATCHDOG_UNITS=/etc/systemd/system
WATCHDOG_SRC="$APP/deploy/systemd"
if [ -d "$WATCHDOG_UNITS" ] && [ -f "$WATCHDOG_SRC/phonesystem-watchdog.service" ] && [ -f "$WATCHDOG_SRC/phonesystem-watchdog.timer" ] \
   && [ -f "$APP/scripts/watchdog.mjs" ] && systemctl list-unit-files phonesystem.service >/dev/null 2>&1; then
  # node, by the path the unit will run it by. Beside npm, when sudo's PATH
  # does not have it.
  WATCHDOG_NODE="$(command -v node || true)"
  if [ -z "$WATCHDOG_NODE" ] && [ -x "$(dirname "$NPM")/node" ]; then
    WATCHDOG_NODE="$(dirname "$NPM")/node"
  fi
  WATCHDOG_NEW=0
  WATCHDOG_CHANGED=0
  WATCHDOG_OK=1
  [ -f "$WATCHDOG_UNITS/phonesystem-watchdog.timer" ] || WATCHDOG_NEW=1
  # Both paths go into a unit file through sed, so they have to be paths and
  # nothing sed or systemd would read as more than that.
  if [ -n "$WATCHDOG_NODE" ] && ! printf '%s\n%s\n' "$APP" "$WATCHDOG_NODE" | grep -Evq '^/[A-Za-z0-9_./-]+$'; then
    for WATCHDOG_UNIT in phonesystem-watchdog.service phonesystem-watchdog.timer; do
      WATCHDOG_TMP="$(mktemp)"
      sed -e "s|/opt/phonesystem/app|$APP|g" -e "s|/usr/bin/node|$WATCHDOG_NODE|g" "$WATCHDOG_SRC/$WATCHDOG_UNIT" > "$WATCHDOG_TMP" || WATCHDOG_OK=0
      if [ "$WATCHDOG_OK" -eq 1 ] && ! cmp -s "$WATCHDOG_TMP" "$WATCHDOG_UNITS/$WATCHDOG_UNIT"; then
        if install -m 0644 -o root -g root "$WATCHDOG_TMP" "$WATCHDOG_UNITS/$WATCHDOG_UNIT" 2>/dev/null; then
          WATCHDOG_CHANGED=1
        else
          WATCHDOG_OK=0
        fi
      fi
      rm -f "$WATCHDOG_TMP"
    done
  else
    WATCHDOG_OK=0
  fi
  if [ "$WATCHDOG_OK" -eq 1 ] && [ "$WATCHDOG_CHANGED" -eq 1 ]; then
    command -v restorecon >/dev/null 2>&1 \
      && restorecon -F "$WATCHDOG_UNITS/phonesystem-watchdog.service" "$WATCHDOG_UNITS/phonesystem-watchdog.timer" 2>/dev/null || true
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  if [ "$WATCHDOG_OK" -eq 0 ]; then
    say "The watchdog's timer could NOT be installed, so nothing will tell you when the service breaks."
    say "  $APP/deploy/systemd/phonesystem-watchdog.service says how to install it by hand."
    say ""
  elif [ "$WATCHDOG_NEW" -eq 1 ]; then
    if systemctl enable --now phonesystem-watchdog.timer >/dev/null 2>&1; then
      say "Installed a watchdog (phonesystem-watchdog.timer). Every five minutes it checks that the portal,"
      say "Asterisk, the carrier trunk, the phones, the disk, the certificates, the sync and the backups are"
      say "working, and emails you when one is not. It emails ALERT_EMAIL from server/.env, or the address the"
      say "portal sends from when that is not set. Send yourself a test now, to see that it arrives:"
      say "  sudo node $APP/scripts/watchdog.mjs --test-alert"
      say "It cannot tell you when this whole server is gone. What can, and every setting, is in"
      say "  $APP/docs/deploy-centos10.md  (\"Being told when it breaks\")"
    else
      say "Installed the watchdog's units, but the timer did not start. Nothing will tell you when the service breaks until it does:"
      say "  sudo systemctl enable --now phonesystem-watchdog.timer"
    fi
    say ""
  fi
fi

# ---- a backup every night
#
# Nothing used to take a copy of the database: losing this one server lost
# every customer's configuration, voicemail and billing history. So the timer
# that runs scripts/backup.mjs each night is put in place here, where it
# cannot be a step somebody skipped (docs/backup-restore.md has what it
# keeps and how to get it back).
#
# The units are the repository's, with where this checkout and node really
# are written into them, and are put back whenever they differ -- a setting
# of your own belongs in a drop-in (systemctl edit phonesystem-backup), which
# this never touches. The timer is switched on once, when it is first
# installed. Switched off since, it stays off: that is somebody's decision,
# and the doctor says so.
#
# No backup is taken now. The first is the timer's, tonight: an update is not
# the moment to find out how long a first backup takes.
#
# And none of it can fail the update. A server with no backup timer is where
# every server was yesterday; an update that stopped here would leave the
# switch without the configuration the next step pushes.
BACKUP_UNITS=/etc/systemd/system
BACKUP_SRC="$APP/deploy/systemd"
if [ -d "$BACKUP_UNITS" ] && [ -f "$BACKUP_SRC/phonesystem-backup.service" ] && [ -f "$BACKUP_SRC/phonesystem-backup.timer" ] \
   && [ -f "$APP/scripts/backup.mjs" ] && systemctl list-unit-files phonesystem.service >/dev/null 2>&1; then
  # node, by the path the unit will run it by. Beside npm, when sudo's PATH
  # does not have it.
  BACKUP_NODE="$(command -v node || true)"
  if [ -z "$BACKUP_NODE" ] && [ -x "$(dirname "$NPM")/node" ]; then
    BACKUP_NODE="$(dirname "$NPM")/node"
  fi
  BACKUP_NEW=0
  BACKUP_CHANGED=0
  BACKUP_OK=1
  [ -f "$BACKUP_UNITS/phonesystem-backup.timer" ] || BACKUP_NEW=1
  # Both paths go into a unit file through sed, so they have to be paths and
  # nothing sed or systemd would read as more than that.
  if [ -n "$BACKUP_NODE" ] && ! printf '%s\n%s\n' "$APP" "$BACKUP_NODE" | grep -Evq '^/[A-Za-z0-9_./-]+$'; then
    for BACKUP_UNIT in phonesystem-backup.service phonesystem-backup.timer; do
      BACKUP_TMP="$(mktemp)"
      sed -e "s|/opt/phonesystem/app|$APP|g" -e "s|/usr/bin/node|$BACKUP_NODE|g" "$BACKUP_SRC/$BACKUP_UNIT" > "$BACKUP_TMP" || BACKUP_OK=0
      if [ "$BACKUP_OK" -eq 1 ] && ! cmp -s "$BACKUP_TMP" "$BACKUP_UNITS/$BACKUP_UNIT"; then
        if install -m 0644 -o root -g root "$BACKUP_TMP" "$BACKUP_UNITS/$BACKUP_UNIT" 2>/dev/null; then
          BACKUP_CHANGED=1
        else
          BACKUP_OK=0
        fi
      fi
      rm -f "$BACKUP_TMP"
    done
  else
    BACKUP_OK=0
  fi
  if [ "$BACKUP_OK" -eq 1 ] && [ "$BACKUP_CHANGED" -eq 1 ]; then
    command -v restorecon >/dev/null 2>&1 \
      && restorecon -F "$BACKUP_UNITS/phonesystem-backup.service" "$BACKUP_UNITS/phonesystem-backup.timer" 2>/dev/null || true
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  if [ "$BACKUP_OK" -eq 0 ]; then
    say "The nightly backup timer could NOT be installed, so nothing is backing this server up."
    say "  $APP/deploy/systemd/phonesystem-backup.service says how to install it by hand."
    say ""
  elif [ "$BACKUP_NEW" -eq 1 ]; then
    if systemctl enable --now phonesystem-backup.timer >/dev/null 2>&1; then
      say "Installed a nightly backup (phonesystem-backup.timer). The first one is taken tonight; to take one now:"
      say "  sudo systemctl start phonesystem-backup"
      say "It keeps its copies on this server until you name somewhere else for them, and does not copy"
      say "recordings or voicemail until you say where to. Both, and how to restore, are in:"
      say "  $APP/docs/backup-restore.md"
    else
      say "Installed the nightly backup's units, but the timer did not start. Nothing is backing this server up until it does:"
      say "  sudo systemctl enable --now phonesystem-backup.timer"
    fi
    say ""
  fi
fi

# ---- who will notice
#
# An account's international and premium switches stopped nothing until the
# configuration pushed below. A customer who has been ringing Canada with
# international off finds out by a call that fails, unless whoever runs this
# is told first. It is the last thing said before the push, it asks nothing,
# and an update never waits on it or fails because of it.
if [ -z "${ROLLBACK:-}" ] && [ -n "${NODE:-}" ] && [ -f "$APP/scripts/newly-refused.mjs" ]; then
  REFUSED="$(timeout 60 "$NODE" "$APP/scripts/newly-refused.mjs" --if-any 2>/dev/null || true)"
  if [ -n "$REFUSED" ]; then
    say "$REFUSED"
    say "The same list, at any time: sudo node $APP/scripts/newly-refused.mjs"
    say ""
  fi
fi

# ---- push to the switch
#
# The last step, and the one that makes any of the above visible on a phone.
if systemctl list-unit-files phonesystem-sync.service >/dev/null 2>&1; then
  say "Pushing configuration to Asterisk..."
  systemctl start phonesystem-sync || true
  INVOCATION="$(systemctl show phonesystem-sync.service -p InvocationID --value 2>/dev/null || true)"
  if [ -n "$INVOCATION" ]; then
    journalctl _SYSTEMD_INVOCATION_ID="$INVOCATION" --no-pager -o cat 2>/dev/null | sed 's/^/  /'
  fi
else
  say "No sync timer installed, so nothing has been pushed to Asterisk."
  say "  sudo $APP/scripts/install-sync.sh"
fi

# The ten minutes the phones have to come back in start here.
if [ -n "${NODE:-}" ] && [ -f "$APP/scripts/phones-back.mjs" ]; then
  PHONES="$(timeout 30 "$NODE" "$APP/scripts/phones-back.mjs" --finished 2>/dev/null || true)"
  if [ -n "$PHONES" ]; then
    say ""
    say "$PHONES"
  fi
fi

say ""
say "Now at $AFTER. Check the switch:"
say "  sudo node $APP/scripts/asterisk-doctor.mjs"
if [ -n "$ROLLBACK_UNFINISHED" ]; then
  say ""
  say "The code went back to $AFTER, but the database did NOT: it is the one from before the rollback, and"
  say "what stopped it is said above. Once that is put right, the same command puts it back:"
  say "  sudo $APP/scripts/update.sh --rollback --with-database"
  exit 1
elif [ -n "$ROLLBACK" ]; then
  say "This was a rollback: the next update, run as usual, brings the newest code back."
elif [ -n "$RECORDED" ] && [ "$BEFORE" != "$AFTER" ] && [ "$BEFORE" != unknown ]; then
  if checkout_knows_rollback; then
    say "To go back to $BEFORE: sudo $APP/scripts/update.sh --rollback"
  else
    say_old_copy
  fi
fi
