# Shared by bin/sudo and bin/doorman-askpass, which source it. Sends one request to
# the doorman mod and reads the reply into DOORMAN_STATUS (first line) and
# DOORMAN_NOTE (second line). See docs/spec.md § Request protocol.

doorman_ask() {
  DOORMAN_STATUS=deny
  DOORMAN_NOTE=
  # The mod sets DOORMAN_DIR before its listener is up, and a reload replaces the listener: a sudo
  # that comes then waits for the new one. None follows once Claude Code, whose pid names the
  # directory, has gone.
  doorman_tries=100
  until doorman_listens; do
    if [ "$doorman_tries" -eq 0 ] || ! kill -0 "${DOORMAN_DIR##*/}" 2>/dev/null; then
      DOORMAN_NOTE="doorman has stopped, so sudo was not run. Ask the user to restart Claude Code; don't call sudo another way."
      return 0
    fi
    sleep 0.1
    doorman_tries=$((doorman_tries - 1))
  done
  doorman_id="$$.$(od -An -N4 -tu4 /dev/urandom | tr -d ' ')"
  doorman_fifo="$DOORMAN_DIR/r.$doorman_id"
  if ! mkfifo -m 600 "$doorman_fifo"; then
    DOORMAN_NOTE="doorman: it couldn't set up its request, so sudo was not run. Tell the user."
    return 0
  fi
  # Held open on fd 4 for the whole wait: the mod checks this process holds it.
  exec 4<>"$doorman_fifo"
  # The watchdog keeps none of the caller's stdio: an orphaned sleep holding the
  # Bash tool's output pipe would keep the Bash call from ending.
  ( sleep "${DOORMAN_WAIT:-105}" 4>&-; printf 'deny\ndoorman: no answer came in time, so sudo was not run. Ask the user before running it again.\n' >&4 ) </dev/null >/dev/null 2>&1 &
  doorman_watchdog=$!
  # Opened read-write so the write never blocks, even with no listener reading.
  printf '%s %s %s\n' "$1" "$$" "r.$doorman_id" 1<>"$DOORMAN_DIR/req"
  IFS= read -r DOORMAN_STATUS <&4
  case $DOORMAN_STATUS in
    deny | ok) IFS= read -r DOORMAN_NOTE <&4 ;;
  esac
  doorman_done
}

doorman_listens() {
  [ -p "$DOORMAN_DIR/req" ] && [ -s "$DOORMAN_DIR/listener.pid" ] && kill -0 "$(cat "$DOORMAN_DIR/listener.pid")" 2>/dev/null
}

doorman_done() {
  kill "$doorman_watchdog" 2>/dev/null
  exec 4<&-
  rm -f "$doorman_fifo"
}
