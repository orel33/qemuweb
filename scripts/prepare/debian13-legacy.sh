#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"
source "$(dirname "$0")/lib/debian-iso.sh"
parse_prepare_mode "$@"

id=debian13-legacy
# This profile installs Debian from the netinst ISO, rather than using a cloud
# image, so its disk and NIC can retain the legacy IDE + e1000 hardware model.
source_dir="$SOURCES/$id"
raw="$IMAGES/$id.raw"
vdi="$IMAGES/$id.vdi"
sums="$source_dir/SHA512SUMS"
base_url=https://cdimage.debian.org/debian-cd/current/amd64/iso-cd
mkdir -p "$source_dir"

if prepare_sources; then
  # An ISO already there is reused without network. For a first download, the listing is fetched
  # again (an older one may remain) and names the current point release.
  if ! iso_name=$(local_netinst "$source_dir" 13); then
    rm -f "$sums"
    fetch_file "$base_url/SHA512SUMS" "$sums"
    iso_name=$(netinst_from_sums "$sums" 13)
  fi
  fetch_file "$base_url/$iso_name" "$source_dir/$iso_name"
  [[ -s "$sums" ]] || fetch_file "$base_url/SHA512SUMS" "$sums"
  if ! sums_lists "$sums" "$iso_name"; then
    echo "prepare.sh: $sums has no entry for $iso_name: put the SHA512SUMS of that release there," >&2
    echo "  or delete the ISO to download the current one." >&2
    exit 1
  fi
  # Verify the installer media before extracting its kernel and initrd for an
  # unattended serial-console installation.
  (cd "$source_dir" && grep -E "[ *]${iso_name//./\\.}$" SHA512SUMS | sha512sum -c -)
fi
if ! prepare_images; then exit 0; fi

if [[ ! -s "$raw" ]]; then
  iso_name=$(local_netinst "$source_dir" 13) ||
    { echo "Missing source ISO: $source_dir/debian-13.*-amd64-netinst.iso (run --sources first)." >&2; exit 1; }
  iso="$source_dir/$iso_name"
  require_commands isoinfo python3 qemu-system-x86_64 qemu-img
  # Fail in seconds, before any VM starts, when the installer could not reach the mirrors.
  check_debian_mirrors "$id"
  guest_proxy_note

  temp_dir="$(mktemp -d "$RUNTIME/.$id-prepare.XXXXXX")"
  trap '[[ -n "${qemu_pid:-}" ]] && kill -TERM "$qemu_pid" 2>/dev/null || true; rm -rf "$temp_dir"' EXIT
  isoinfo -i "$iso" -x '/INSTALL.AMD/VMLINUZ.;1' > "$temp_dir/vmlinuz"
  isoinfo -i "$iso" -x '/INSTALL.AMD/INITRD.GZ;1' > "$temp_dir/initrd.gz"
  cat > "$temp_dir/preseed.cfg" <<'PRESEED'
# Preseed fixes installer language, disk layout, root login, packages, and the
# late command that hooks the QemuWeb setup of the guest (resources/debian-legacy-setup.sh)
# at the end of the installation.
# Every question is answered here, so that the build never waits for a human; the only
# dialogs left are errors, which watch_vm (lib/common.sh) turns into a failure.
d-i debian-installer/locale string en_US.UTF-8
d-i debian-installer/language string en
d-i debian-installer/country string US
d-i keyboard-configuration/xkb-keymap select us
d-i netcfg/choose_interface select auto
d-i netcfg/get_hostname string qemuweb
d-i netcfg/get_domain string local
d-i netcfg/link_wait_timeout string 10
d-i netcfg/dhcp_timeout string 60
d-i mirror/country string manual
d-i mirror/http/hostname string deb.debian.org
d-i mirror/http/directory string /debian
PRESEED
  # The installer VM cannot see this shell's environment: pass the proxy (empty: none).
  # A proxy on this machine's loopback is reached at 10.0.2.2 from the VM.
  printf 'd-i mirror/http/proxy string%s\n' "${PROXY_URL:+ $(guest_proxy_url)}" >> "$temp_dir/preseed.cfg"
  cat >> "$temp_dir/preseed.cfg" <<'PRESEED'
d-i passwd/root-login boolean true
d-i passwd/make-user boolean false
d-i user-setup/allow-password-weak boolean true
d-i user-setup/encrypt-home boolean false
d-i passwd/root-password password temporary-root-password
d-i passwd/root-password-again password temporary-root-password
d-i time/zone string UTC
d-i clock-setup/utc boolean true
d-i clock-setup/ntp boolean false
d-i partman-auto/disk string /dev/sda
d-i partman-auto/method string regular
d-i partman-auto/choose_recipe select atomic
d-i partman-partitioning/confirm_write_new_label boolean true
d-i partman/choose_partition select finish
d-i partman/confirm boolean true
d-i partman/confirm_nooverwrite boolean true
d-i partman/confirm_write_new_label boolean true
d-i partman/mount_style select traditional
# Keep this teaching image compact. Explicit packages below are installed with
# their required dependencies, but optional Recommends are not pulled in.
d-i base-installer/install-recommends boolean false
d-i apt-setup/use_mirror boolean true
d-i pkgsel/upgrade select none
d-i pkgsel/update-policy select none
d-i pkgsel/install-language-support boolean false
# QemuNet teaching toolkit: network administration, DNS/DHCP, capture and
# security, remote/legacy services, Apache, BIND, automation, and text-mode tools.
# Deliberately excluded: PHP, GCC, Emacs, TeX, TShark/Wireshark, IPython,
# and Matplotlib. No task is selected (not even "standard"): the second part of
# the list names what the labs keep of it. The services are installed disabled.
d-i pkgsel/include string linux-image-amd64 bash sudo procps nano vim bash-completion curl wget unzip moreutils rsyslog iproute2 net-tools iputils-ping traceroute netcat-openbsd tcpdump bridge-utils vlan iptables dnsutils dnsmasq dnsmasq-utils isc-dhcp-client isc-dhcp-server bind9 nmap dsniff python3-scapy openssl gnutls-bin openvpn openssh-client openssh-server inetutils-telnet inetutils-telnetd tnftp inetutils-ftpd apache2 lynx python3 expect qemu-guest-agent bind9-dnsutils bind9-host bzip2 ca-certificates dbus file gettext-base libnss-systemd libpam-systemd lsof manpages media-types ncurses-term pciutils perl systemd-timesyncd ucf util-linux-extra wtmpdb xz-utils man-db libpam-wtmpdb dbus-user-session netcat-traditional zstd ethtool socat screen psmisc libnss-myhostname
tasksel tasksel/first multiselect
popularity-contest popularity-contest/participate boolean false
d-i grub-installer/only_debian boolean true
d-i grub-installer/bootdev string /dev/sda
d-i preseed/late_command string sh /hook-setup.sh
d-i finish-install/reboot_in_progress note
d-i debian-installer/exit/poweroff boolean true
PRESEED
  # The late command runs early in the last stage of the installer, which then still installs packages,
  # downloads the APT lists, rewrites the network configuration and rebuilds the initramfs. So it only
  # replaces the step that comes after all this, 94save-logs (which would copy the installer's logs, build
  # proxy included, into the image), by the QemuWeb setup of the installed system.
  cat > "$temp_dir/hook-setup.sh" <<'HOOK'
#!/bin/sh
set -eu
step=/usr/lib/finish-install.d/94save-logs
if [ ! -f "$step" ]; then
  echo "QEMUNET_IMAGE_SETUP_FAILED: the installer has no $step" >/dev/ttyS0
  exit 1
fi
cat > "$step" <<'STEP'
#!/bin/sh
set -e
mkdir -p /target/var/tmp/qemuweb-image
for f in debian-legacy-setup.sh guest-start.sh qemuweb-start.service qemu-ga.conf; do
  cp "/$f" /target/var/tmp/qemuweb-image/
done
in-target /bin/sh /var/tmp/qemuweb-image/debian-legacy-setup.sh
STEP
HOOK
  cp "$ROOT/scripts/prepare/resources/debian-legacy-setup.sh" "$temp_dir/debian-legacy-setup.sh"
  cp "$ROOT/scripts/prepare/resources/guest-start.sh" "$temp_dir/guest-start.sh"
  cp "$ROOT/scripts/prepare/resources/qemuweb-start.service" "$temp_dir/qemuweb-start.service"
  cp "$ROOT/scripts/prepare/resources/qemu-ga.conf" "$temp_dir/qemu-ga.conf"
  python3 - "$temp_dir" <<'PY'
import gzip, os, stat, sys
from pathlib import Path
root = Path(sys.argv[1])
files = [('preseed.cfg', 0o100644), ('hook-setup.sh', 0o100755), ('debian-legacy-setup.sh', 0o100755), ('guest-start.sh', 0o100755), ('qemuweb-start.service', 0o100644), ('qemu-ga.conf', 0o100644)]
out = bytearray()
ino = 1
for name, mode in files:
    data = (root / name).read_bytes()
    n = name.encode() + b'\0'
    fields = [ino, mode, 0, 0, 1, 0, len(data), 0, 0, 0, 0, len(n), 0]
    out += b'070701' + b''.join(f'{v:08x}'.encode() for v in fields) + n
    out += b'\0' * (-len(out) % 4)
    out += data
    out += b'\0' * (-len(out) % 4)
    ino += 1
name = b'TRAILER!!!\0'
fields = [ino, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, len(name), 0]
out += b'070701' + b''.join(f'{v:08x}'.encode() for v in fields) + name
out += b'\0' * (-len(out) % 4)
(root / 'addon.cpio.gz').write_bytes(gzip.compress(out, mtime=0))
PY
  cat "$temp_dir/addon.cpio.gz" >> "$temp_dir/initrd.gz"
  rm -f "$raw.tmp"
  # The installer sees an IDE disk and e1000 NIC to match the legacy profile.
  # The disk passes discards on: the final fstrim makes holes in the RAW file.
  # Four GiB leaves enough room for the compact teaching system, its swap,
  # lab files, logs, and routine package updates without bloating both bases.
  qemu-img create -f raw "$raw.tmp" 4G
  qemu-system-x86_64 -machine q35 -accel "$(prep_acceleration)" -m 2048 -smp 2 \
    -display none -monitor none -serial "file:$temp_dir/serial.log" -no-reboot \
    -kernel "$temp_dir/vmlinuz" -initrd "$temp_dir/initrd.gz" \
    -append 'auto=true priority=critical preseed/file=/preseed.cfg console=tty0 console=ttyS0,115200n8 ---' \
    -drive "file=$raw.tmp,if=ide,index=0,media=disk,format=raw,discard=unmap,detect-zeroes=unmap" \
    -drive "file=$iso,if=ide,index=2,media=cdrom,readonly=on" \
    -nic user,model=e1000 -boot order=c \
    >"$temp_dir/qemu.stdout" 2>"$temp_dir/qemu.stderr" &
  qemu_pid=$!
  build_log_info "Installing Debian in a VM" "$temp_dir/serial.log"
  # Success: the setup script printed its marker and the VM powered off. A VM
  # silent for 15 minutes is stopped (see lib/common.sh for all limits).
  if ! watch_vm "Debian installer build of $id" "$qemu_pid" "$temp_dir/serial.log" \
      "$DEBIAN_INSTALLER_DONE" 1 900 DEBIAN_INSTALLER_FAILURES DEBIAN_INSTALLER_PHASES; then
    qemu_pid=''
    # Keep the logs, drop the large files.
    rm -f "$raw.tmp" "$temp_dir/vmlinuz" "$temp_dir/initrd.gz" "$temp_dir/addon.cpio.gz"
    trap - EXIT
    exit 1
  fi
  wait "$qemu_pid" || true
  qemu_pid=''
  if [[ ! -s "$raw.tmp" ]]; then echo 'Installer did not produce a disk image.' >&2; exit 1; fi
  chmod 444 "$raw.tmp"
  mv "$raw.tmp" "$raw"
fi
chmod 444 "$raw"
make_vdi "$raw" "$vdi"
echo "Debian 13 legacy image ready: $raw"
