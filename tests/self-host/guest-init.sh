#!/bin/busybox sh
set -eu
export PATH=/bin
/bin/busybox --install -s /bin
mount -t devtmpfs devtmpfs /dev
exec </dev/console >/dev/console 2>&1
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t ext4 /dev/vda /scratch
mkdir -m 711 /scratch/sessions
mount --bind /scratch/sessions /scratch
chmod 711 /scratch
touch /etc/resolv.conf /etc/passwd /etc/group
chmod 644 /etc/resolv.conf /etc/passwd /etc/group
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
export HIVE_RUNNER_FILE=/runner.key NODE_EXTRA_CA_CERTS=/ca.pem
export HIVE_RUNNER_URL="https://hive.test:$(cat /port)" HIVE_RUNNER_CAPACITY=1
export HIVE_HARNESS=codex HIVE_BUILD_REVISION=guest-test
setpriv --no-new-privs node src/remote.ts
poweroff -f
