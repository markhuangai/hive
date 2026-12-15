#!/usr/bin/env bash
# Run an isolated Node worker in a fresh Linux VM on an Ubuntu 24.04 x86-64 test host.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
root=${HIVE_GUEST_ROOT:?choose a private temporary directory}
[[ $root == /* && -d $root && -O $root && ! -L $root ]]
system=$root/system
guest=$root/image
if [[ $1 == prepare ]]; then
    mkdir "$root/debs" "$system" "$guest"
    cd "$root/debs"
    # Use the signed archive indexes on the test host, without installing packages on it.
    kernel=$(apt-cache depends linux-image-virtual | awk '/Depends: linux-image-[0-9]/{print $2}')
    [[ $kernel =~ ^linux-image-[0-9.]+-[0-9]+-generic$ ]]
    packages=(qemu-system-x86 qemu-system-common qemu-system-data seabios busybox-static cpio "$kernel" "${kernel/image/modules}")
    apt-get --print-uris --yes --download-only --no-install-recommends install "${packages[@]}" |
        awk '/^\x27/ {split($2,parts,"_");print parts[1]}' > "$root/dependencies"
    mapfile -t dependencies < "$root/dependencies"
    apt-get download "${packages[@]}" "${dependencies[@]}" > "$root/archive.log"
    for package in *.deb; do dpkg-deb -x "$package" "$system"; done
    cd - >/dev/null
    for option in VIRTIO_PCI VIRTIO_NET VIRTIO_BLK EXT4_FS SECURITY_LANDLOCK; do
        grep -qx "CONFIG_$option=y" "$system"/boot/config-*
    done
    mkdir -p "$guest"/{bin,dev,etc,proc,sys,tmp,scratch,run,app,usr/bin}
    cp "$system/usr/bin/busybox" "$guest/bin/"
    [[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]]
    cp -L "$(command -v node)" "$guest/bin/node"
    cp -L /usr/bin/{bash,setpriv} "$guest/bin/"
    cp "${HIVE_SESSION_BINARY:-server/target/release/hive-session}" "$guest/bin/hive-session"
    cp runners/claude/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex "$guest/usr/bin/"
    ldd "$guest/bin/"{node,bash,setpriv,hive-session} | awk '/=> \// {print $3} $1 ~ /^\// && NF > 1 {print $1}' | sort -u |
        while read -r lib; do cp --parents -L "$lib" "$guest"; done
    chmod 755 "$guest"
    chmod -R a+rX "$guest/bin" "$guest/usr" "$guest/lib" "$guest/lib64" "$guest/etc"
    tar -C runners/claude --exclude='node_modules/@anthropic-ai' --exclude='node_modules/@openai' \
        --exclude='node_modules/typescript' --exclude='node_modules/openai' \
        -cf - package.json src node_modules | tar -C "$guest/app" -xf -
    cp tests/self-host/guest-init.sh "$guest/init"
    chmod 755 "$guest/init"
    # The common image contains no credentials. Append a private cpio archive per machine.
    (cd "$guest"; find . -print0 | "$system/usr/bin/cpio" --null --quiet --owner=0:0 -o -H newc) > "$root/base.cpio"
    exit 0
fi

dir=$1
port=$2
[[ $dir == /* && $port =~ ^[0-9]{1,5}$ && -O $dir && ! -L $dir ]]
mkdir "$dir/boot"
cp "$dir"/{ca.pem,runner.key,name} "$dir/boot"
printf '%s\n' "$port" > "$dir/boot/port"
cp --reflink=auto "$root/base.cpio" "$dir/guest.cpio"
(cd "$dir/boot"; printf '%s\n' ca.pem runner.key name port | "$system/usr/bin/cpio" --quiet --owner=0:0 -o -H newc) >> "$dir/guest.cpio"
truncate -s 96M "$dir/work.ext4"
mkfs.ext4 -q -m 0 "$dir/work.ext4"
export LD_LIBRARY_PATH="$system/usr/lib/x86_64-linux-gnu:$system/lib/x86_64-linux-gnu"
export QEMU_MODULE_DIR="$system/usr/lib/x86_64-linux-gnu/qemu"
exec "$system/usr/bin/qemu-system-x86_64" -machine pc -accel tcg -cpu max -m 2048 -smp 2 \
    -L "$system/usr/share/qemu" -bios "$system/usr/share/seabios/bios-256k.bin" -nodefaults \
    -display none -no-reboot -serial stdio -monitor none \
    -kernel "$system"/boot/vmlinuz-* -initrd "$dir/guest.cpio" \
    -append 'console=ttyS0 quiet panic=1 rdinit=/init' \
    -drive "file=$dir/work.ext4,format=raw,if=virtio" \
    -netdev user,id=net0 -device virtio-net-pci,netdev=net0,romfile=
