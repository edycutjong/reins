#!/bin/bash
# drive.sh <cwd> <cmdfile>: a clean shell on a machine with no Reins config (HOME isolated). For each line: show the prompt,
# type the command (automated typing), then run it for real with bash in this PTY. Nothing is simulated except the keystrokes.
export GIT_PAGER=cat PAGER=cat HOME=/tmp/reins-tv/home TERM=xterm-256color FORCE_COLOR=1 LANG=en_US.UTF-8
cd "$1" || exit 1
prompt() { printf '\033[38;5;245m%s\033[0m $ ' "$(basename "$PWD")"; }
while IFS= read -r c <&3; do
  prompt; sleep 0.9
  for ((i=0; i<${#c}; i++)); do printf '%s' "${c:i:1}"; sleep 0.0$((3 + RANDOM % 4)); done
  sleep 0.45; printf '\r\n'
  eval "$c"
done 3< "$2"
prompt; sleep 2.5; printf '\r\n'
