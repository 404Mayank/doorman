#!/bin/sh
# Prepares a distro image for run.sh: packages and a throwaway user.
set -eu

if command -v apt-get; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y sudo zsh tmux python3 curl ca-certificates
elif command -v dnf; then
  dnf install -y sudo zsh tmux python3 curl
else
  pacman -Syu --noconfirm sudo zsh tmux python
fi

useradd -m -U -s /bin/bash tester
mkdir /home/tester/doorman
chown tester:tester /home/tester/doorman
