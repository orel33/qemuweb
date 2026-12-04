#!/bin/sh
# Last step of the debian13-cloud build, run once in the build VM after cloud-init has finished (it cannot
# purge cloud-init while cloud-init runs it): disable the optional services and timers, remove what a lab
# host does not need, check the result, clean the caches and give the free blocks back to the image.
# Prints QEMUNET_IMAGE_PREPARED on success, QEMUNET_IMAGE_SETUP_FAILED on any failure
# (scripts/prepare/lib/common.sh watches the serial console for both).
set -eu

CONSOLE_DEV=/dev/ttyS0
[ -c /dev/ttyAMA0 ] && CONSOLE_DEV=/dev/ttyAMA0

report_failure() {
  status=$?
  [ "$status" -eq 0 ] || echo QEMUNET_IMAGE_SETUP_FAILED >"$CONSOLE_DEV"
}
trap report_failure EXIT

export DEBIAN_FRONTEND=noninteractive
echo QEMUNET_IMAGE_CLEANUP >"$CONSOLE_DEV"

# Installed but not started at boot: each one can still be started by hand (systemctl start <unit>).
# systemd-networkd-wait-online would make a service started by hand wait 2 minutes for an address.
services='ssh.service dnsmasq.service isc-dhcp-server.service inetutils-inetd.service openvpn.service
  apache2.service apache-htcacheclean.service named.service rsyslog.service cron.service
  systemd-timesyncd.service systemd-networkd-wait-online.service e2scrub_reap.service'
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

# An explicit list, never 'apt-get autoremove': the packages asked for, then the dependencies that only
# they needed. Nothing else may be removed, so the removal is simulated first.
removals='cloud-init cloud-initramfs-growroot cloud-utils cloud-image-utils qemu-utils unattended-upgrades
  locales libc-l10n
  dhcpcd-base eject genisoimage libaio1t64 python3-attr python3-blinker python3-configobj python3-dbus
  python3-distro-info python3-jinja2 python3-json-pointer python3-jsonpatch python3-jsonschema
  python3-jsonschema-specifications python3-jwt python3-markupsafe python3-oauthlib python3-referencing
  python3-rpds-py
  apparmor netplan.io netplan-generator python3-netplan libnetplan1 python3-yaml
  cloud-guest-utils ssh-import-id python3-distro apt-listchanges reportbug python3-reportbug
  python3-debianbts python3-requests python3-urllib3 python3-idna python3-charset-normalizer
  python3-chardet python3-certifi python3-apt python-apt-common python3-debian python3-debconf lsb-release
  distro-info-data'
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
    *) echo "The purge would also remove $package: update the list in debian-cloud-finalize.sh."; exit 1 ;;
  esac
done
apt-get -y -o DPkg::Lock::Timeout=300 purge $installed

# What cloud-init generated at run time and no package owns. QemuWeb writes its own versions of the two
# settings to keep (no Recommends for apt, SSH password login).
rm -rf /etc/cloud /var/lib/cloud /var/log/cloud-init.log /var/log/cloud-init-output.log
rm -f /etc/netplan/50-cloud-init.yaml /etc/apt/apt.conf.d/94cloud-init-config \
  /etc/ssh/sshd_config.d/50-cloud-init.conf
# The build proxy must not stay in the image, which is used on other networks.
rm -f /etc/apt/apt.conf.d/90cloud-init-aptproxy
rm -rf /var/log/unattended-upgrades
cat > /etc/hosts <<'HOSTS'
127.0.0.1 localhost
127.0.1.1 qemuweb

# The following lines are desirable for IPv6 capable hosts
::1 localhost ip6-localhost ip6-loopback
ff02::1 ip6-allnodes
ff02::2 ip6-allrouters
HOSTS
# Policy of the build only: see debian-common.sh.
rm -f /usr/sbin/policy-rc.d
# At boot, systemd-tmpfiles makes /etc/default/locale a link to /etc/locale.conf.
printf 'LANG=C.UTF-8\n' >/etc/locale.conf
ln -sfn ../locale.conf /etc/default/locale

# A small initramfs, quicker to load: the modules of the build machine (q35, virtio disk), plus the disk
# drivers named here, AHCI for the VirtualBox SATA controller among them.
echo 'MODULES=dep' >/etc/initramfs-tools/conf.d/qemuweb-modules
printf '%s\n' virtio_pci virtio_blk virtio_scsi ahci ata_piix sd_mod >>/etc/initramfs-tools/modules
# systemd would try SSH over vsock, which these hosts do not have, and print an error at every boot.
mkdir -p /etc/systemd/system-generators
ln -sf /dev/null /etc/systemd/system-generators/systemd-ssh-generator

update-initramfs -u -k all
update-grub

# Checks of the finished system.
grep -q 'ro console=tty0 console=ttyS0,115200 consoleblank=0 net.ifnames=0 quiet systemd.show_status=true' /boot/grub/grub.cfg
if grep -q earlyprintk /boot/grub/grub.cfg; then echo 'earlyprintk is still on the kernel command line.'; exit 1; fi
grep -qx 'terminal_output console serial' /boot/grub/grub.cfg
grep -q 'set timeout_style=menu' /boot/grub/grub.cfg
# Every disk driver and the root filesystem: in the initramfs, or built into the kernel.
for kernel in /lib/modules/*; do
  version=${kernel##*/}
  modules=$(lsinitramfs "/boot/initrd.img-$version"; cat "$kernel/modules.builtin")
  for module in virtio_pci virtio_blk ahci sd_mod ext4; do
    echo "$modules" | grep -qE "/$module\.ko" || { echo "Missing driver at boot: $module"; exit 1; }
  done
done
grep -qx 'LANG=C.UTF-8' /etc/default/locale
test -x /usr/sbin/ifconfig
for command in ip ifconfig bridge brctl ping traceroute tcpdump nano vim man nmap scapy openvpn nc socat ethtool \
    nft telnet ftp dig nslookup dhclient dhcpd dnsmasq apache2ctl named sshd ssh curl wget lynx sudo expect unzip \
    bzip2 lsof killall screen sponge crontab rsyslogd; do
  command -v "$command" >/dev/null || { echo "Missing command in the image: $command"; exit 1; }
done
dpkg -s qemu-guest-agent netcat-openbsd isc-dhcp-client ca-certificates >/dev/null
for package in cloud-init qemu-utils unattended-upgrades locales libc-l10n apparmor netplan.io cloud-guest-utils \
    apt-listchanges reportbug; do
  if dpkg-query -W -f='${db:Status-Status}\n' "$package" 2>/dev/null | grep -qx installed; then
    echo "Package still installed: $package"; exit 1
  fi
done
for unit in $services $timers; do
  # 'enabled-runtime' is accepted: netplan (purged above) had enabled systemd-networkd-wait-online in /run, for
  # the configuration of cloud-init; /run is gone at the next boot.
  state=$(systemctl is-enabled "$unit" 2>/dev/null || true)
  if [ "$state" = enabled ]; then echo "Unit still enabled: $unit"; exit 1; fi
done
systemctl is-enabled --quiet systemd-networkd.service qemuweb-start.service
test -s /etc/qemu/qemu-ga.conf
grep -qx 'kernel.printk = 3 4 1 3' /etc/sysctl.d/10-console.conf
ls /etc/ssh/ssh_host_*_key >/dev/null

# APT caches and package lists: 'apt update' creates them again.
apt-get clean
rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin
mkdir -p /var/lib/apt/lists/partial
rm -rf /var/log/journal/*

# The image is a template: no fixed machine ID.
: > /etc/machine-id
mkdir -p /var/lib/dbus
rm -f /var/lib/dbus/machine-id
ln -s /etc/machine-id /var/lib/dbus/machine-id
test ! -s /etc/machine-id
test "$(readlink /var/lib/dbus/machine-id)" = /etc/machine-id

# Discard the free blocks: the build disk passes them on (discard=unmap), so the RAW image has holes there.
# fstrim alone is not enough: the build disk is a qcow2 overlay with 64 KiB clusters, and a free block that
# shares its cluster with used ones keeps the deleted data, the build proxy (with its password, if any) among
# it. So the free space is first overwritten with zeros (detect-zeroes=unmap: the build disk does not grow).
rm -f /usr/local/sbin/qemuweb-image-finalize
dd if=/dev/zero of=/zero-fill bs=1M status=none 2>/dev/null || true
sync
rm -f /zero-fill
sync
fstrim -av

echo QEMUNET_IMAGE_PREPARED >"$CONSOLE_DEV"
