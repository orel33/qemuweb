#!/bin/sh
# Last step of the debian13-legacy build, run once in the installed system (in-target) by the hook that
# replaces the installer step finish-install.d/94save-logs (scripts/prepare/debian13-legacy.sh). It must come
# after finish-install: that stage still installs packages (intel-microcode), downloads the APT lists and
# rewrites the network configuration. It configures the lab host, disables the optional services and timers,
# removes what a lab host does not need, checks the result, cleans the caches and gives the free blocks back to
# the image. Prints QEMUNET_IMAGE_PREPARED on success, QEMUNET_IMAGE_SETUP_FAILED on any failure, after the
# end of its own log (scripts/prepare/lib/common.sh watches the serial console for both).
set -eu

files=/var/tmp/qemuweb-image
log="$files/setup.log"
exec >"$log" 2>&1

report_failure() {
  status=$?
  [ "$status" -eq 0 ] && return 0
  { tail -n 30 "$log"; echo QEMUNET_IMAGE_SETUP_FAILED; } >/dev/ttyS0
}
trap report_failure EXIT

export DEBIAN_FRONTEND=noninteractive
echo QEMUNET_IMAGE_CLEANUP >/dev/ttyS0

# Keep the image convenient for console-based lab use; these credentials are intended for this disposable
# teaching image, not a production VM.
passwd -d root
id toto >/dev/null 2>&1 || useradd -m -s /bin/bash -G sudo toto
printf 'toto:toto\n' | chpasswd
printf 'qemuweb\n' >/etc/hostname

install -m 755 "$files/guest-start.sh" /usr/local/sbin/qemuweb-guest-start
install -m 644 "$files/qemuweb-start.service" /etc/systemd/system/qemuweb-start.service
# The QEMU guest agent (started by its udev rule when QemuWeb adds the channel) may only answer read-only
# network queries.
install -D -m 644 "$files/qemu-ga.conf" /etc/qemu/qemu-ga.conf

# The installer records its build proxy in the target's apt configuration: the image must not keep it, since it
# is used on other networks.
for f in /etc/apt/apt.conf /etc/apt/apt.conf.d/*; do
  if [ -f "$f" ] && grep -qiE 'Acquire::https?::Proxy' "$f"; then
    sed -i -E '/Acquire::https?::Proxy/Id' "$f"
    if [ ! -s "$f" ]; then rm -f "$f"; fi
  fi
done
cat >/etc/apt/apt.conf.d/90qemuweb-no-recommends <<'EOF'
APT::Install-Recommends "false";
EOF

# Keep both local and serial consoles available, and use the legacy IDE disk's first partition as root instead
# of relying on UUID discovery. No GRUB menu delay and a quiet kernel (its messages stay in dmesg), but the
# status lines of systemd, which "quiet" alone would hide: students see the services start, the startup script
# included. The timeout style must stay "menu": with "hidden", GRUB loses about 3 seconds on the serial terminal
# even with a timeout of 0.
mkdir -p /etc/default/grub.d
cat >/etc/default/grub.d/99-qemunet-legacy.cfg <<'GRUB'
GRUB_DEFAULT=0
GRUB_TIMEOUT=0
GRUB_TIMEOUT_STYLE=menu
GRUB_CMDLINE_LINUX_DEFAULT="quiet systemd.show_status=true console=tty0 console=ttyS0,115200"
GRUB_CMDLINE_LINUX="net.ifnames=0"
GRUB_DISABLE_LINUX_UUID=true
GRUB_TERMINAL="console serial"
GRUB_SERIAL_COMMAND="serial --speed=115200 --unit=0 --word=8 --parity=no --stop=1"
GRUB
# A small initramfs, quicker to load: the modules of the build machine (q35: the disk is on AHCI, as with the
# VirtualBox SATA controller), plus the disk drivers named here. No hibernation: no resume device to look for.
echo 'RESUME=none' >/etc/initramfs-tools/conf.d/resume
echo 'MODULES=dep' >/etc/initramfs-tools/conf.d/qemuweb-modules
printf '%s\n' ahci ata_piix sd_mod >>/etc/initramfs-tools/modules
# systemd would try SSH over vsock, which these hosts do not have, and print an error on the serial console.
mkdir -p /etc/systemd/system-generators
ln -sf /dev/null /etc/systemd/system-generators/systemd-ssh-generator

# Console log level 3 (errors and worse), applied by systemd-sysctl: kernel messages stay in dmesg and no
# longer scroll over the serial console. Fields: console level, default level, minimum level, boot-time level.
cat >/etc/sysctl.d/10-console.conf <<'EOF'
kernel.printk = 3 4 1 3
EOF

# An idle host sends no frame: systemd-networkd brings the links up without DHCP, IPv6 link-local address,
# router solicitation, LLMNR or mDNS. Addresses are set by the lab (docs/user-guide.md says how to turn DHCP or
# IPv6 autoconfiguration on by hand).
mkdir -p /etc/systemd/network
cat >/etc/systemd/network/20-qemunet.network <<'EOF'
[Match]
Name=eth*
[Link]
RequiredForOnline=no
[Network]
DHCP=no
LinkLocalAddressing=no
IPv6AcceptRA=no
LLMNR=no
MulticastDNS=no
EOF
# What the installer wrote for its own network (a DHCP interface, the DNS server of the build VM).
cat >/etc/network/interfaces <<'EOF'
# eth* are managed by systemd-networkd (/etc/systemd/network/20-qemunet.network). ifupdown stays installed:
# networking.service is disabled, ifup and ifdown work by hand for the interfaces described here.
source /etc/network/interfaces.d/*

auto lo
iface lo inet loopback
EOF
rm -f /etc/resolv.conf
cat >/etc/resolv.conf <<'EOF'
# No DNS server is configured: dhclient writes this file, or add a "nameserver" line.
EOF

for unit in serial-getty@ttyS0.service serial-getty@ttyS1.service getty@tty1.service systemd-networkd.service \
    qemuweb-start.service; do
  systemctl enable "$unit"
done

# Installed but not started at boot: each one can still be started by hand (systemctl start <unit>).
# networking.service (ifupdown) has nothing to configure; systemd-networkd-wait-online would wait 2 minutes
# for an address that never comes.
services='ssh.service dnsmasq.service isc-dhcp-server.service inetutils-inetd.service openvpn.service
  apache2.service apache-htcacheclean.service named.service rsyslog.service cron.service
  systemd-timesyncd.service systemd-networkd-wait-online.service networking.service e2scrub_reap.service'
timers='apt-daily.timer apt-daily-upgrade.timer dpkg-db-backup.timer man-db.timer logrotate.timer
  e2scrub_all.timer fstrim.timer'
for unit in $services $timers; do
  systemctl disable "$unit"
done
# 'disable' also removes the alias syslog.service, without which syslog.socket, that rsyslog requires, refuses
# a start by hand. Under /usr/local the alias starts nothing at boot and, unlike one in /etc, does not make
# rsyslog count as enabled.
mkdir -p /usr/local/lib/systemd/system
ln -sf /usr/lib/systemd/system/rsyslog.service /usr/local/lib/systemd/system/syslog.service

# An explicit list, never 'apt-get autoremove': what the installer adds by itself and a lab host does not need,
# and the kernels that linux-image-amd64 has replaced. Nothing else may be removed, so the removal is simulated
# first.
removals='intel-microcode iucode-tool locales libc-l10n util-linux-locales iso-codes
  tasksel tasksel-data task-english installation-report laptop-detect os-prober
  console-setup console-setup-linux keyboard-configuration xkb-data dhcpcd-base
  wamerican ispell iamerican ibritish ienglish-common dictionaries-common emacsen-common'
current_kernel=$(dpkg-query -W -f='${Depends}\n' linux-image-amd64 | grep -oE 'linux-image-[0-9][^ ,]*' | head -n 1)
[ -n "$current_kernel" ] || { echo 'Cannot find the kernel of linux-image-amd64.'; exit 1; }
for package in $(dpkg-query -W -f='${Package}\n' 'linux-image-[0-9]*'); do
  [ "$package" = "$current_kernel" ] || removals="$removals $package"
done
installed=''
for package in $removals; do
  if dpkg-query -W -f='${db:Status-Status}\n' "$package" 2>/dev/null | grep -qx installed; then
    installed="$installed $package"
  fi
done
planned=$(apt-get -s purge $installed | awk '$1 == "Purg" || $1 == "Remv" { print $2 }')
for package in $planned; do
  case " $installed " in
    *" $package "*) ;;
    *) echo "The purge would also remove $package: update the list in debian-legacy-setup.sh."; exit 1 ;;
  esac
done
apt-get -y -o DPkg::Lock::Timeout=300 purge $installed
rm -f /etc/default/keyboard /etc/default/console-setup
# At boot, systemd-tmpfiles makes /etc/default/locale a link to /etc/locale.conf.
printf 'LANG=C.UTF-8\n' >/etc/locale.conf
ln -sfn ../locale.conf /etc/default/locale

# Refresh the boot files after the changes of GRUB, of the initramfs settings and of the packages.
update-initramfs -u -k all
update-grub

# Checks of the finished system.
initrd="/boot/initrd.img-${current_kernel#linux-image-}"
modules=$(lsinitramfs "$initrd")
for module in ahci ata_piix sd_mod ext4; do
  echo "$modules" | grep -qE "/$module\.ko" || { echo "Missing module in the initramfs: $module"; exit 1; }
done
grep -qx 'LANG=C.UTF-8' /etc/default/locale
grep -q 'root=/dev/sda1 ro net.ifnames=0 quiet systemd.show_status=true console=tty0 console=ttyS0,115200' /boot/grub/grub.cfg
test -x /usr/sbin/ifconfig
for command in ip ifconfig bridge brctl ping traceroute tcpdump nano vim man nmap scapy openvpn nc socat ethtool \
    nft telnet ftp dig nslookup dhclient dhcpd dnsmasq apache2ctl named sshd ssh curl wget lynx sudo expect unzip \
    bzip2 lsof killall screen sponge crontab rsyslogd; do
  command -v "$command" >/dev/null || { echo "Missing command in the image: $command"; exit 1; }
done
dpkg -s qemu-guest-agent netcat-openbsd isc-dhcp-client ca-certificates dbus libpam-systemd >/dev/null
for package in intel-microcode locales libc-l10n tasksel console-setup dhcpcd-base wamerican ispell; do
  if dpkg-query -W -f='${db:Status-Status}\n' "$package" 2>/dev/null | grep -qx installed; then
    echo "Package still installed: $package"; exit 1
  fi
done
for unit in $services $timers; do
  state=$(systemctl is-enabled "$unit" 2>/dev/null || true)
  if [ "$state" = enabled ]; then echo "Unit still enabled: $unit"; exit 1; fi
done
systemctl is-enabled --quiet systemd-networkd.service qemuweb-start.service serial-getty@ttyS0.service \
  serial-getty@ttyS1.service
test -s /etc/qemu/qemu-ga.conf
grep -qx 'kernel.printk = 3 4 1 3' /etc/sysctl.d/10-console.conf
ls /etc/ssh/ssh_host_*_key >/dev/null
if grep -rqiE 'Acquire::https?::Proxy' /etc/apt; then echo 'The build proxy is still in /etc/apt.'; exit 1; fi

# APT caches and package lists: 'apt update' creates them again.
apt-get clean
rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin
mkdir -p /var/lib/apt/lists/partial
rm -rf /var/log/journal/* /var/log/installer

# The installed image is a template: systemd must choose a new identity in each host's working disk, rather
# than cloning the installer's machine ID.
: >/etc/machine-id
mkdir -p /var/lib/dbus
rm -f /var/lib/dbus/machine-id
ln -s /etc/machine-id /var/lib/dbus/machine-id
test ! -s /etc/machine-id
test "$(readlink /var/lib/dbus/machine-id)" = /etc/machine-id

# Discard the free blocks: the build disk passes them on (discard=unmap), so the RAW image has holes there.
cd /
rm -rf "$files"
sync
fstrim -v /

echo QEMUNET_IMAGE_PREPARED >/dev/ttyS0
