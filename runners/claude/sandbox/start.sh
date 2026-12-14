#!/bin/sh
set -eu
# nsjail 3.6 predates --oom_score_adj. Set it before forking the jailed process.
echo 750 > /proc/self/oom_score_adj
read -r score < /proc/self/oom_score_adj
test "$score" = 750
jail=$1
shift
exec /usr/local/bin/nsjail --mode o --quiet --skip_setsid \
  --disable_clone_newnet --disable_clone_newuser --disable_clone_newns \
  --disable_clone_newpid --disable_clone_newipc --disable_clone_newuts \
  --disable_clone_newcgroup --disable_proc \
  --user 18001 --group 18001 --cwd /work --chroot "$jail" --env PATH=/bin \
  --time_limit 12 --rlimit_cpu 8 --rlimit_as 64 --rlimit_nproc 16 \
  --rlimit_nofile 32 --rlimit_fsize 8 --seccomp_policy /opt/hive/sandbox/shell.kafel \
  -- "$@"
