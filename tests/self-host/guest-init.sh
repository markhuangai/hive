#!/bin/busybox sh
set -eu
export PATH=/bin
/bin/busybox --install -s /bin
mount -t devtmpfs devtmpfs /dev
exec </dev/console >/dev/console 2>&1
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t ext4 /dev/vda /scratch
chmod 700 /scratch
mkdir -m 700 /scratch/workspaces
chmod 1777 /tmp
ip link set lo up
ip link set eth0 up
ip address add 10.0.2.15/24 dev eth0
ip route add default via 10.0.2.2 dev eth0
printf '127.0.0.1 localhost\n10.0.2.2 hive.test\n' >/etc/hosts
printf 'hosts: files\n' >/etc/nsswitch.conf
hostname "$(cat /name)"
echo "HIVE_BOOT_ID=$(cat /proc/sys/kernel/random/boot_id)"
cd /app
export HIVE_TOOL_SOCKET=/run/tools.sock
HIVE_TOOL_MODE=files HIVE_WORKSPACE_ROOT=/scratch/workspaces node src/workspace.ts &
export HIVE_RUNNER_FILE=/runner.key NODE_EXTRA_CA_CERTS=/ca.pem
export HIVE_RUNNER_URL="https://hive.test:$(cat /port)" HIVE_RUNNER_CAPACITY=1 HIVE_RUNNER_PROVIDERS=openai
node src/remote.ts
poweroff -f
