#!/bin/sh
# End-to-end tests: doorman in the real Claude Code, with the real sudo and PAM, in one
# container per distro. No account: api.py stands in for the Messages API, and the
# containers have no network.
#
#   sh tests/e2e/run.sh [distro...]         ubuntu, fedora and arch by default
#   SCENARIOS='zsh last_try' sh tests/e2e/run.sh arch      only some of drive.py's
#
# Needs Docker, and the network the first time, to build an image per distro (up to 1 GB
# each). They stay for the next run, with the Claude Code they were built with; for the
# newest, remove them: docker rmi $(docker images -q --filter label=doorman-e2e)
set -u

here=$(cd "$(dirname "$0")" && pwd)
root=$here/../..
# Holds what the password's way to sudo could mangle.
right='Dm7Canary "q'\'' \n %s $x é'
wrong='Dm7Canary-wrong'

image() {
  case $1 in
    ubuntu) echo ubuntu:rolling ;; # sudo-rs
    fedora) echo fedora:latest ;;
    arch) echo archlinux:latest ;; # pam_faillock out of the box
    *) return 1 ;;
  esac
}

run_distro() {
  base=$(image "$1") || { echo "FAIL unknown distro"; return; }
  tag=doorman-e2e-$1
  docker build -q --build-arg "BASE=$base" -t "$tag" "$here" >/dev/null || { echo 'FAIL image build'; return; }
  # Gone after 30 min at most, even when this script is interrupted.
  box=$(docker run -d --rm --init --network none --hostname localhost --label doorman-e2e "$tag" sleep 1800)
  # Without .git, and as tester's own files.
  tar -C "$root" -c .claude-plugin bin hooks types tests/shell --exclude=run.sh tests/e2e --owner=tester --group=tester |
    docker exec -i --user root "$box" tar -x -C /home/tester/doorman
  docker exec --user root -e "DOORMAN_TEST_PASSWORD=$right" -e "DOORMAN_TEST_WRONG=$wrong" "$box" python3 /home/tester/doorman/tests/e2e/drive.py ${SCENARIOS:-} ||
    echo 'FAIL drive.py stopped early'
  # Neither password may be in any file. The planted file shows that the search works.
  docker exec --user root "$box" sh -c '
    echo Dm7Canary >/tmp/planted
    found=$(grep -rlaF Dm7Canary / --exclude-dir=proc --exclude-dir=sys 2>/dev/null)
    [ "$found" = /tmp/planted ] && echo "pass no password in any file" || echo "FAIL password in: $found"'
  docker rm -f "$box" >/dev/null
}

[ $# -gt 0 ] || set -- ubuntu fedora arch
logs=$(mktemp -d)
for distro do
  run_distro "$distro" 2>&1 | sed -u "s/^/$distro: /" | tee "$logs/$distro" &
done
wait
passed=$(cat "$logs"/* | grep -c ': pass ')
failed=$(cat "$logs"/* | grep -c ': FAIL ')
rm -rf "$logs"
echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
