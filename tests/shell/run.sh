#!/bin/sh
# Plumbing tests for bin/: the listener, the shim, the askpass helper and the reply
# writer, with a scripted stand-in for the mod and a fake real sudo. No real sudo runs.
# Run from the repo root: sh tests/shell/run.sh  (each case runs under every sh installed:
# bash --posix, bash and dash).
set -u

root=$(cd "$(dirname "$0")/../.." && pwd)
bin=$root/bin
failures=0
cases=0

check() { # name, condition result (0 = pass)
  cases=$((cases + 1))
  if [ "$2" -eq 0 ]; then
    printf 'ok   %s [%s]\n' "$1" "$SH"
  else
    printf 'FAIL %s [%s]\n' "$1" "$SH"
    failures=$((failures + 1))
  fi
}

setup() {
  tmp=$(mktemp -d)
  mkdir -p "$tmp/real"
  # The fake real sudo prints each argument in brackets.
  cat >"$tmp/real/sudo" <<'FAKE'
#!/bin/sh
printf 'REAL'
for arg do printf ' [%s]' "$arg"; done
[ -n "${SUDO_ASKPASS:-}" ] && printf ' askpass=%s' "${SUDO_ASKPASS##*/}"
printf '\n'
FAKE
  chmod +x "$tmp/real/sudo"
  # Named after a process that runs on, as the mod names it after Claude Code.
  export DOORMAN_DIR="$tmp/doorman/$$"
  export PATH="$bin:$tmp/real:/usr/bin:/bin"
  mkfifo "$tmp/out"
  $SH "$bin/doorman-listen" "$DOORMAN_DIR" >"$tmp/out" &
  listener=$!
  exec 5<"$tmp/out"
  # Wait for the listener's pidfile.
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$DOORMAN_DIR/listener.pid" ] && break; sleep 0.1; done
}

teardown() {
  exec 5<&-
  kill "$listener" 2>/dev/null
  wait "$listener" 2>/dev/null
  rm -rf "$tmp"
}

# Reads one request line from the listener and answers it with $1 (printf format).
respond() {
  IFS= read -r request <&5
  set -- "$1" $request
  printf "$1" | $SH "$bin/doorman-reply" "$DOORMAN_DIR/$4"
  last_type=$2
  last_pid=$3
  last_fifo=$4
}

run_cases() {
  setup
  # exec: -n dropped, -A -k added.
  $SH "$bin/sudo" -n -u root true >"$tmp/o" 2>&1 &
  respond 'exec 0\n'
  wait $!
  [ "$(cat "$tmp/o")" = 'REAL [-A] [-k] [-u] [root] [true] askpass=doorman-askpass' ]
  check 'exec drops the listed words and adds -A -k' $?
  [ "$last_type" = approve ]
  check 'the request names its type' $?

  # The requester holds its reply FIFO while it waits, and its argv is in /proc.
  $SH "$bin/sudo" 'a b' >"$tmp/o" 2>&1 &
  shim=$!
  IFS= read -r request <&5
  set -- $request
  held=1
  for fd in /proc/"$2"/fd/*; do [ "$(readlink "$fd")" = "$DOORMAN_DIR/$3" ] && held=0; done
  check 'the requester holds its FIFO' $held
  tr '\0' '\n' <"/proc/$2/cmdline" | tail -n 1 | grep -qx 'a b'
  check 'the argv is readable from /proc' $?
  printf 'exec\n' | $SH "$bin/doorman-reply" "$DOORMAN_DIR/$3"
  wait $shim
  [ "$(cat "$tmp/o")" = 'REAL [-A] [-k] [a b] askpass=doorman-askpass' ]
  check 'exec with no drops keeps words with spaces' $?

  # Arguments with newlines survive the rebuild.
  $SH "$bin/sudo" -n "$(printf 'x\ny')" >"$tmp/o" 2>&1 &
  respond 'exec 0\n'
  wait $!
  [ "$(cat "$tmp/o")" = "$(printf 'REAL [-A] [-k] [x\ny] askpass=doorman-askpass')" ]
  check 'arguments with newlines survive' $?

  # Nothing the shim leaves behind holds its output open: a reader of the pipe
  # (like Claude's Bash tool) sees EOF as soon as sudo is done.
  ( sleep 0.3; respond 'exec\n' ) &
  responder=$!
  start=$(date +%s)
  piped=$(DOORMAN_WAIT=5 $SH "$bin/sudo" true)
  wait $responder
  [ "$piped" = 'REAL [-A] [-k] [true] askpass=doorman-askpass' ] && [ $(($(date +%s) - start)) -le 2 ]
  check 'the output pipe closes when sudo is done' $?

  # pass runs the real sudo unchanged.
  $SH "$bin/sudo" -V >"$tmp/o" 2>&1 &
  respond 'pass\n'
  wait $!
  [ "$(cat "$tmp/o")" = 'REAL [-V]' ]
  check 'pass runs the real sudo unchanged' $?

  # deny prints the note and never runs sudo.
  $SH "$bin/sudo" true >"$tmp/o" 2>"$tmp/e" &
  respond 'deny\ndoorman: denied by user: not now\n'
  wait $!
  status=$?
  [ $status -eq 1 ] && [ ! -s "$tmp/o" ] && [ "$(cat "$tmp/e")" = 'doorman: denied by user: not now' ]
  check 'deny prints the note, exits 1 and runs nothing' $?

  # Concurrent requests each get their own answer.
  jobs=
  for n in 1 2 3; do
    $SH "$bin/sudo" "job$n" >"$tmp/o$n" 2>&1 &
    jobs="$jobs $!"
  done
  respond 'exec\n'
  respond 'exec\n'
  respond 'exec\n'
  wait $jobs
  [ "$(cat "$tmp/o1" "$tmp/o2" "$tmp/o3" | sort)" = "$(printf 'REAL [-A] [-k] [job1] askpass=doorman-askpass\nREAL [-A] [-k] [job2] askpass=doorman-askpass\nREAL [-A] [-k] [job3] askpass=doorman-askpass')" ]
  check 'concurrent requests each get their own answer' $?

  # The askpass helper prints the password on ok, and fails on deny.
  $SH "$bin/doorman-askpass" '[sudo] password for x: ' >"$tmp/o" 2>&1 &
  respond 'ok\nsecret\n'
  wait $!
  [ "$(cat "$tmp/o")" = secret ] && [ "$last_type" = password ]
  check 'the helper prints the password on ok' $?
  $SH "$bin/doorman-askpass" 'prompt' >"$tmp/o" 2>"$tmp/e" &
  respond 'deny\ndoorman: no\n'
  wait $!
  status=$?
  [ $status -eq 1 ] && [ ! -s "$tmp/o" ] && [ "$(cat "$tmp/e")" = 'doorman: no' ]
  check 'the helper fails on deny' $?
  # Interrupted by Claude Code, it gives up at once.
  $SH "$bin/doorman-askpass" 'prompt' >"$tmp/o" 2>"$tmp/e" &
  helper=$!
  IFS= read -r request <&5
  start=$(date +%s)
  kill -TERM "$helper"
  wait "$helper"
  status=$?
  [ $status -eq 1 ] && grep -q 'the Bash command ended' "$tmp/e" && [ $(($(date +%s) - start)) -le 1 ]
  check 'the helper gives up on TERM' $?
  # A parent named sudo that isn't root is left alone: only a real sudo is killed.
  mkdir -p "$tmp/named"
  printf '#!/bin/sh\n"$@"\necho survived\n' >"$tmp/named/sudo"
  chmod +x "$tmp/named/sudo"
  "$tmp/named/sudo" $SH "$bin/doorman-askpass" 'prompt' >"$tmp/o" 2>"$tmp/e" &
  respond 'deny\ndoorman: no\n'
  wait $!
  [ "$(cat "$tmp/o")" = survived ] && [ "$(cat "$tmp/e")" = 'doorman: no' ]
  check 'a deny kills no parent but a real sudo' $?

  # A password goes through the helper's fd 4 once the FIFO's path is removed, and
  # the holder scan names the helper and its watchdog only.
  $SH "$bin/doorman-askpass" 'prompt' >"$tmp/o" 2>&1 &
  helper=$!
  IFS= read -r request <&5
  set -- $request
  fifo=$DOORMAN_DIR/$3
  rm -f "$fifo"
  holders=$($SH "$bin/doorman-holders" "$fifo")
  [ -n "$holders" ] && for pid in $holders; do
    [ "$pid" = "$helper" ] || [ "$(awk '/^PPid:/ { print $2 }' "/proc/$pid/status")" = "$helper" ] || false
  done
  check 'the holder scan finds only the helper and its watchdog' $?
  printf 'ok\nsecret\n' | $SH "$bin/doorman-reply" "$fifo" "$helper"
  wait "$helper"
  [ "$(cat "$tmp/o")" = secret ]
  check 'a reply through the helper'"'"'s fd reaches it after the path is removed' $?
  ( exec 4<>/dev/null; sleep 2 ) &
  other=$!
  printf 'ok\nsecret\n' | $SH "$bin/doorman-reply" "$fifo" "$other"
  status=$?
  kill "$other" 2>/dev/null
  [ $status -ne 0 ]
  check 'a reply refuses a pid whose fd 4 is not that FIFO' $?

  # The watchdog answers when nothing does.
  start=$(date +%s)
  DOORMAN_WAIT=1 $SH "$bin/sudo" true >"$tmp/o" 2>"$tmp/e"
  status=$?
  IFS= read -r request <&5
  [ $status -eq 1 ] && grep -q 'no answer' "$tmp/e" && [ $(($(date +%s) - start)) -le 3 ]
  check 'the watchdog gives up after DOORMAN_WAIT' $?
  sleep 0.2
  [ -z "$(find "$DOORMAN_DIR" -name 'r.*')" ]
  check 'requesters remove their FIFOs' $?

  # Replying to a requester that has gone returns at once and creates nothing.
  start=$(date +%s)
  printf 'exec\n' | $SH "$bin/doorman-reply" "$DOORMAN_DIR/r.gone"
  status=$?
  [ $status -ne 0 ] && [ ! -e "$DOORMAN_DIR/r.gone" ] && [ $(($(date +%s) - start)) -le 1 ]
  check 'a reply to a gone requester fails fast and creates no file' $?
  mkfifo "$DOORMAN_DIR/r.unread"
  printf 'exec\n' | timeout 2 $SH "$bin/doorman-reply" "$DOORMAN_DIR/r.unread"
  check 'a reply to a FIFO nobody reads does not block' $?

  # Without DOORMAN_DIR the shim is plain sudo.
  ( unset DOORMAN_DIR; $SH "$bin/sudo" -k true ) >"$tmp/o" 2>&1
  [ "$(cat "$tmp/o")" = 'REAL [-k] [true]' ]
  check 'without DOORMAN_DIR the shim runs the real sudo unchanged' $?

  # Another doorman version's shim on PATH, behind a symlink too, is not the real sudo.
  mkdir -p "$tmp/other" "$tmp/linked"
  cp "$bin/sudo" "$bin/doorman-askpass" "$tmp/other"
  ln -s "$tmp/other/sudo" "$tmp/linked/sudo"
  # (Each taking the other for it would exec back and forth for good.)
  PATH="$bin:$tmp/linked:$tmp/other:$tmp/real:/usr/bin:/bin" DOORMAN_DIR='' timeout 5 $SH "$bin/sudo" true >"$tmp/o" 2>&1
  [ "$(cat "$tmp/o")" = 'REAL [true]' ]
  check 'the shim skips another doorman shim' $?

  # A sudo typed right after the start: the mod has set DOORMAN_DIR, and its listener comes up later.
  mkfifo "$tmp/out2"
  (
    export DOORMAN_DIR="$tmp/late/$$"
    ( sleep 0.5; exec $SH "$bin/doorman-listen" "$DOORMAN_DIR" >"$tmp/out2" ) &
    listener=$!
    $SH "$bin/sudo" id >"$tmp/o" 2>"$tmp/e" &
    exec 5<"$tmp/out2"
    respond 'exec\n'
    wait $!
    kill "$listener"
  ) 2>/dev/null
  grep -q '^REAL \[-A\] \[-k\] \[id\]' "$tmp/o"
  check 'a sudo that comes before the listener waits for it' $?

  # A reload: the new listener refuses the sudos and the helpers the old one leaves waiting, and
  # their FIFOs in another session's directory are not touched.
  other=$tmp/other-session
  mkdir "$other"
  mkfifo "$other/r.1.1"
  exec 6<>"$other/r.1.1"
  $SH "$bin/sudo" true >"$tmp/o" 2>"$tmp/e" &
  shim=$!
  IFS= read -r request <&5
  $SH "$bin/doorman-askpass" 'prompt' >"$tmp/o2" 2>"$tmp/e2" &
  helper=$!
  IFS= read -r request <&5
  kill "$listener"
  wait "$listener" 2>/dev/null
  # One that comes before the new listener is up is not refused: it waits, and is asked.
  $SH "$bin/sudo" id >"$tmp/o3" 2>&1 &
  early=$!
  sleep 0.5
  mkfifo "$tmp/out3"
  start=$(date +%s)
  $SH "$bin/doorman-listen" "$DOORMAN_DIR" >"$tmp/out3" &
  listener=$!
  exec 5<"$tmp/out3"
  wait $shim
  status=$?
  [ $status -eq 1 ] && [ ! -s "$tmp/o" ] && grep -q '^doorman: this sudo was not run, because doorman reloaded' "$tmp/e" && [ $(($(date +%s) - start)) -le 2 ]
  check 'a reload refuses a waiting sudo at once' $?
  wait $helper
  status=$?
  [ $status -eq 1 ] && [ ! -s "$tmp/o2" ] && grep -q '^doorman: this sudo was not run, because doorman reloaded' "$tmp/e2" && [ $(($(date +%s) - start)) -le 2 ]
  check 'a reload refuses a waiting askpass helper at once' $?
  respond 'exec\n'
  wait $early
  [ "$(cat "$tmp/o3")" = 'REAL [-A] [-k] [id] askpass=doorman-askpass' ]
  check 'a sudo that comes during a reload is asked by the new listener' $?
  printf 'untouched\n' >&6
  IFS= read -r line <&6
  exec 6<&-
  [ "$line" = untouched ]
  check "a reload leaves another session's requests alone" $?

  # A dead listener that no other follows means a deny, never a fall-through.
  kill "$listener"
  wait "$listener" 2>/dev/null
  start=$(date +%s)
  $SH "$bin/sudo" true >"$tmp/o" 2>"$tmp/e"
  status=$?
  [ $status -eq 1 ] && [ ! -s "$tmp/o" ] && grep -q "doorman has stopped, so sudo was not run" "$tmp/e" && [ $(($(date +%s) - start)) -le 15 ]
  check 'a dead listener denies once no other has come' $?
  start=$(date +%s)
  DOORMAN_DIR="$tmp/doorman/$($SH -c 'echo $$')" $SH "$bin/sudo" true >"$tmp/o" 2>"$tmp/e"
  status=$?
  [ $status -eq 1 ] && [ ! -s "$tmp/o" ] && grep -q "doorman has stopped, so sudo was not run" "$tmp/e" && [ $(($(date +%s) - start)) -le 2 ]
  check 'and at once when Claude Code has gone' $?

  # The listener lists the waiting requests before it writes its pid. That write blocks here until
  # the pidfile is read, and a request made meanwhile isn't on the list.
  order=$tmp/order
  mkdir "$order"
  mkfifo "$order/listener.pid" "$order/r.1.1"
  exec 6<>"$order/r.1.1"
  $SH "$bin/doorman-listen" "$order" >/dev/null &
  listener=$!
  until [ -p "$order/req" ]; do sleep 0.1; done
  sleep 0.5
  mkfifo "$order/r.2.2"
  exec 7<>"$order/r.2.2"
  read -r _ <"$order/listener.pid"
  IFS= read -r first <&6
  sleep 0.3
  printf 'untouched\n' >&7
  IFS= read -r second <&7
  exec 6<&- 7<&-
  [ "$first" = deny ] && [ "$second" = untouched ]
  check 'a request made once the listener has listed them is not refused' $?

  # session.start's own script, from hooks/register.ts: the directory it goes on in after a reload.
  start_script=$(sed -n 's/^ *const setup = `\(.*\)`$/\1/p' "$root/hooks/register.ts" | sed 's/\\\$/$/g')
  mkdir -p "$tmp/xdg" "$tmp/kept/doorman/$$" "$tmp/kept/doorman/1$$" "$tmp/kept/doorman/1"
  runtime() { XDG_RUNTIME_DIR="$tmp/xdg" $SH -c "$start_script" sh "$root" "$1" >"$tmp/o"; sed -n 3p "$tmp/o"; }
  runtime "$tmp/kept/doorman/$$" >"$tmp/own"
  [ "$(cat "$tmp/own")" = "$tmp/kept" ]
  check 'a reload keeps this session'"'"'s directory' $?
  for other in "$tmp/kept/doorman/1" "$tmp/kept/doorman/1$$" "$tmp/gone/doorman/$$" ''; do runtime "$other"; done >"$tmp/others"
  [ "$(sort -u "$tmp/others")" = "$tmp/xdg" ] && [ "$(wc -l <"$tmp/others")" -eq 4 ]
  check "it takes no other session's directory, and none that is missing" $?
  teardown
}

for SH in 'bash --posix' bash dash; do
  command -v "${SH%% *}" >/dev/null && run_cases
done

printf '%s cases, %s failed\n' "$cases" "$failures"
[ "$failures" -eq 0 ]
