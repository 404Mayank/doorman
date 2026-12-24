#!/bin/sh
# The real sudo and PAM with bin/ and a scripted stand-in for the mod, without Claude
# Code. run.sh runs it in a container as `tester`, with the passwords in the environment.
set -u

bin=$(cd "$(dirname "$0")/../../bin" && pwd)
right=$DOORMAN_TEST_PASSWORD
wrong=$DOORMAN_TEST_WRONG
unset DOORMAN_TEST_PASSWORD DOORMAN_TEST_WRONG
failures=0
tmp=$(mktemp -d)
export DOORMAN_DIR="$tmp/doorman/$$" DOORMAN_WAIT=10 PATH="$bin:$PATH"

check() { # name, condition result (0 = pass)
  if [ "$2" -eq 0 ]; then
    echo "pass sudo: $1"
  else
    echo "FAIL sudo: $1: $(cat "$tmp/o" "$tmp/e")"
    failures=$((failures + 1))
  fi
}

# Answers one request per argument, the way hooks/register.ts does: `pw:<password>`
# for the askpass helper, `none` for no reply, anything else as a printf format for a reply.
mod() {
  for answer do
    read -r type pid name <&5
    fifo=$DOORMAN_DIR/$name
    echo "$type" >>"$tmp/asked"
    case $answer in
      pw:*)
        rm -f "$fifo"
        "$bin/doorman-holders" "$fifo" | grep -qx "$pid" || echo 'helper not among the holders' >>"$tmp/asked"
        printf 'ok\n%s\n' "${answer#pw:}" | "$bin/doorman-reply" "$fifo" "$pid"
        ;;
      none) ;;
      *) printf "$answer" | "$bin/doorman-reply" "$fifo" ;;
    esac
  done
}

# try <command> <answer>...: leaves $status, $tmp/o, $tmp/e and $tmp/asked.
try() {
  : >"$tmp/asked"
  command=$1
  shift
  mod "$@" &
  mod_pid=$!
  eval "$command" >"$tmp/o" 2>"$tmp/e" </dev/null
  status=$?
  # Every scripted answer was asked for, or this never ends: stop it instead.
  kill "$mod_pid" 2>/dev/null && echo 'an answer was never asked for' >>"$tmp/asked"
  wait "$mod_pid" 2>/dev/null
}

asked() { [ "$(tr '\n' ' ' <"$tmp/asked")" = "$1 " ]; }

mkfifo "$tmp/out"
"$bin/doorman-listen" "$DOORMAN_DIR" >"$tmp/out" &
listener=$!
exec 5<"$tmp/out"
until [ -s "$DOORMAN_DIR/listener.pid" ]; do sleep 0.1; done

try 'sudo id -u' 'exec\n' "pw:$right"
[ "$status" -eq 0 ] && [ "$(cat "$tmp/o")" = 0 ] && asked 'approve password'
check 'the right password' $?

try 'sudo sh -c "exit 7"' 'exec\n' "pw:$right"
[ "$status" -eq 7 ]
check 'the exit status passes through' $?

try 'echo piped | sudo cat' 'exec\n' "pw:$right"
[ "$(cat "$tmp/o")" = piped ]
check 'stdin passes through' $?

try 'sudo -n id -u' 'exec 0\n' "pw:$right"
[ "$(cat "$tmp/o")" = 0 ]
check '-n is dropped' $?

try 'sudo id -u' 'exec\n' "pw:$wrong" "pw:$right"
[ "$status" -eq 0 ] && [ "$(cat "$tmp/o")" = 0 ] && asked 'approve password password'
check 'a wrong password, then the right one' $?

try 'sudo id -u' 'deny\ndoorman: denied by user\n'
[ "$status" -eq 1 ] && [ ! -s "$tmp/o" ] && [ "$(cat "$tmp/e")" = 'doorman: denied by user' ] && asked approve
check 'a denied sudo never runs' $?

try 'sudo id -u' 'exec\n' 'deny\ndoorman: no password\n'
[ "$status" -eq 137 ] && [ ! -s "$tmp/o" ] && grep -q '^doorman: no password$' "$tmp/e" && asked 'approve password'
check 'a refused password kills sudo, with the note' $?

DOORMAN_WAIT=1
try 'sudo id -u' 'exec\n' none
[ "$status" -eq 137 ] && [ ! -s "$tmp/o" ] && grep -q 'no answer' "$tmp/e"
check 'an unanswered password request kills sudo' $?
DOORMAN_WAIT=10

try 'sudo passwordless' 'exec\n'
[ "$status" -eq 0 ] && [ "$(cat "$tmp/o")" = 'ran as 0' ] && asked approve
check 'NOPASSWD asks for approval only' $?

try 'sudo -V' 'pass\n'
[ "$status" -eq 0 ] && grep -qi '^sudo' "$tmp/o"
check 'pass runs sudo unchanged' $?

kill "$listener"
wait "$listener" 2>/dev/null
"$bin/sudo" id -u >"$tmp/o" 2>"$tmp/e"
[ $? -eq 1 ] && grep -q 'doorman has stopped' "$tmp/e"
check 'without its listener, sudo is refused with the reason' $?

exec 5<&-
rm -rf "$tmp"
[ "$failures" -eq 0 ]
