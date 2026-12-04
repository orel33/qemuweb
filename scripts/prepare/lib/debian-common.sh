#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

prepare_debian_image() {
  # The caller's ID keeps downloaded source, raw output, and VDI output isolated
  # for each Debian cloud profile.
  local id="$1"
  local deb_arch="amd64" target_arch="x86_64"
  if [[ "$id" == *-arm64* ]]; then
    deb_arch="arm64"
    target_arch="aarch64"
  fi
  local source_dir="$SOURCES/$id" raw="$IMAGES/$id.raw" vdi="$IMAGES/$id.vdi"
  local cloud_source sums url='https://cloud.debian.org/images/cloud/trixie/latest'
  # Not local: the EXIT trap below runs after this function has returned.
  temp_dir=''; qemu_pid=''; socket_dir=''
  mkdir -p "$source_dir"
  cloud_source="$source_dir/debian-13-genericcloud-$deb_arch.qcow2"
  sums="$source_dir/SHA512SUMS"
  if prepare_sources; then
    fetch_file "$url/debian-13-genericcloud-$deb_arch.qcow2" "$cloud_source"
    fetch_file "$url/SHA512SUMS" "$sums"
    # Verify the downloaded cloud image against Debian's published checksum list.
    (cd "$source_dir" && grep -E "[ *]debian-13-genericcloud-$deb_arch\\.qcow2\$" SHA512SUMS | sha512_check -)
  fi
  if ! prepare_images; then return 0; fi

  if [[ ! -s "$raw" ]]; then
    [[ -s "$cloud_source" ]] || { echo "Missing source image: $cloud_source (run --sources first)." >&2; return 1; }
    local qemu_bin="qemu-system-$target_arch"
    local iso_tool
    iso_tool="$(genisoimage_cmd)"
    require_commands "$qemu_bin" qemu-img python3 base64
    # Fail in seconds, before any VM starts, when apt in the VM could not reach the mirrors.
    check_debian_mirrors "$id"
    guest_proxy_note
    temp_dir="$(mktemp -d "$RUNTIME/.$id-prepare.XXXXXX")"
    chmod 700 "$temp_dir"
    # A UNIX socket path is limited to 107 bytes, which a deep project directory exceeds: private short directory.
    socket_dir="$(mktemp -d "/tmp/qw-prepare.XXXXXX")"
    trap '[[ -n "${qemu_pid:-}" ]] && kill -TERM "$qemu_pid" 2>/dev/null || true; [[ -n "${socket_dir:-}" ]] && rm -rf "$socket_dir"; [[ -n "${temp_dir:-}" ]] && rm -rf "$temp_dir"' EXIT
    local overlay="$temp_dir/debian-bootstrap.qcow2" seed="$temp_dir/debian-seed.iso"
    local serial_log="$temp_dir/debian-serial.log" qmp_socket="$socket_dir/qmp.sock"
    local user_data="$temp_dir/user-data" meta_data="$temp_dir/meta-data" network_config="$temp_dir/network-config"
    # Cloud-init creates the lab account, enables both consoles, and configures the
    # network of the finished image (no DHCP client: the labs set the addresses).
    local hook_b64 unit_b64 qga_conf_b64 finalize_b64
    hook_b64="$(base64_encode_file "$ROOT/scripts/prepare/resources/guest-start.sh")"
    unit_b64="$(base64_encode_file "$ROOT/scripts/prepare/resources/qemuweb-start.service")"
    qga_conf_b64="$(base64_encode_file "$ROOT/scripts/prepare/resources/qemu-ga.conf")"
    finalize_b64="$(base64_encode_file "$ROOT/scripts/prepare/resources/debian-cloud-finalize.sh")"
    # The VM cannot see this shell's environment: give cloud-init the proxy for apt
    # (empty: none). The file it writes is removed again by the finalize script.
    local apt_proxy_yaml='' guest_proxy
    if [[ -n "$PROXY_URL" ]]; then
      guest_proxy="$(guest_proxy_url)"
      apt_proxy_yaml="  http_proxy: \"$guest_proxy\""$'\n'"  https_proxy: \"$guest_proxy\""$'\n'
    fi
    cat > "$user_data" <<CLOUD_CONFIG
#cloud-config
hostname: qemuweb
manage_etc_hosts: true
ssh_pwauth: true
disable_root: false
package_update: true
# Match the Debian Legacy networking toolkit without pulling optional graphical
# and plotting packages recommended by tools such as Scapy.
apt:
${apt_proxy_yaml}  conf: |
    APT::Install-Recommends "false";
packages:
  # Console and download tools.
  - sudo
  - procps
  - nano
  - vim
  - bash-completion
  - curl
  - wget
  - unzip
  - bzip2
  - moreutils
  - expect
  - screen
  - lsof
  - psmisc
  - ncurses-term
  # System log files and scheduled jobs: installed and disabled, like the network services.
  - rsyslog
  - logrotate
  - cron
  # Network administration and diagnostics.
  - iproute2
  - net-tools
  - iputils-ping
  - traceroute
  - netcat-openbsd
  - netcat-traditional
  - socat
  - ethtool
  - lynx
  - tcpdump
  - bridge-utils
  - vlan
  - iptables
  - nftables
  # DNS and DHCP clients and servers.
  # dig, nslookup, nsupdate (the transitional name 'dnsutils' installed nothing here).
  - bind9-dnsutils
  - dnsmasq
  - dnsmasq-utils
  - isc-dhcp-client
  - isc-dhcp-server
  # Capture, scanning, security, and VPN.
  - nmap
  - dsniff
  - python3-scapy
  - openssl
  - gnutls-bin
  - openvpn
  # Remote and legacy network services.
  - openssh-client
  - openssh-server
  - inetutils-telnet
  - inetutils-telnetd
  - tnftp
  - inetutils-ftpd
  # Web and DNS servers, installed for the labs and disabled like every other server.
  - apache2
  - bind9
  # QemuWeb reads the addresses of a running host from the guest agent (docs/guest-agent.md).
  - qemu-guest-agent
users:
  - name: toto
    groups: [sudo]
    shell: /bin/bash
    lock_passwd: false
chpasswd:
  expire: false
  users:
    - {name: toto, password: toto, type: text}
write_files:
  # No service is started while the image is built: a package whose service cannot start without a
  # configuration (isc-dhcp-server, dnsmasq) would make dpkg, apt and cloud-init fail. The file is
  # removed again by the finalize script, so the image keeps the normal behaviour.
  - path: /usr/sbin/policy-rc.d
    permissions: '0755'
    content: |
      #!/bin/sh
      exit 101
  - path: /usr/local/sbin/qemuweb-guest-start
    permissions: '0755'
    encoding: b64
    content: $hook_b64
  - path: /etc/qemu/qemu-ga.conf
    permissions: '0644'
    encoding: b64
    content: $qga_conf_b64
  - path: /etc/systemd/system/qemuweb-start.service
    permissions: '0644'
    encoding: b64
    content: $unit_b64
  - path: /etc/default/grub.d/99-qemuweb-ifnames.cfg
    permissions: '0644'
    content: |
      GRUB_CMDLINE_LINUX="\${GRUB_CMDLINE_LINUX:+\$GRUB_CMDLINE_LINUX }net.ifnames=0"
  # No GRUB menu delay (the cloud image has it already), a quiet kernel (its messages stay in dmesg) with the
  # status lines of systemd, which "quiet" alone would hide, and the serial terminal of GRUB without the
  # graphical one. The command line of the cloud image is written out without its earlyprintk, which prints the
  # first kernel messages on the serial console despite "quiet" (the ifnames file below, read next, appends).
  - path: /etc/default/grub.d/99-qemuweb-boot.cfg
    permissions: '0644'
    content: |
      GRUB_CMDLINE_LINUX="console=tty0 console=ttyS0,115200 consoleblank=0"
      GRUB_CMDLINE_LINUX_DEFAULT="quiet systemd.show_status=true"
      GRUB_TERMINAL="console serial"
  # Console log level 3 (errors and worse), applied by systemd-sysctl: kernel messages stay in dmesg and no
  # longer scroll over the serial console. Fields: console level, default level, minimum level, boot-time level.
  - path: /etc/sysctl.d/10-console.conf
    permissions: '0644'
    content: |
      kernel.printk = 3 4 1 3
  # An idle host sends no frame: the links come up without DHCP, IPv6 link-local address, router
  # solicitation, LLMNR or mDNS. Addresses are set by the lab (docs/user-guide.md says how to turn DHCP
  # or IPv6 autoconfiguration on by hand).
  - path: /etc/systemd/network/20-qemunet.network
    permissions: '0644'
    content: |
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
  - path: /etc/systemd/resolved.conf.d/10-qemuweb.conf
    permissions: '0644'
    content: |
      [Resolve]
      LLMNR=no
      MulticastDNS=no
  # dnsmasq started by hand must not collide with the stub of systemd-resolved (127.0.0.53:53): it
  # binds the addresses one by one instead of the wildcard address.
  - path: /etc/dnsmasq.d/qemuweb.conf
    permissions: '0644'
    content: |
      bind-dynamic
  - path: /etc/apt/apt.conf.d/90qemuweb-no-recommends
    permissions: '0644'
    content: |
      APT::Install-Recommends "false";
  - path: /etc/ssh/sshd_config.d/10-qemuweb.conf
    permissions: '0644'
    content: |
      PasswordAuthentication yes
  - path: /usr/local/sbin/qemuweb-image-finalize
    permissions: '0755'
    encoding: b64
    content: $finalize_b64
runcmd:
  - [passwd, -d, root]
  - [systemctl, enable, serial-getty@ttyS0.service]
  - [systemctl, enable, serial-getty@ttyS1.service]
  - [systemctl, enable, serial-getty@ttyAMA0.service]
  - [systemctl, enable, getty@tty1.service]
  - [systemctl, enable, systemd-networkd.service]
  - [systemctl, enable, qemuweb-start.service]
  # Cleanup, checks and the final marker: after cloud-final, so that cloud-init can be purged.
  - [systemd-run, --no-block, --unit=qemuweb-image-finalize, --property=After=cloud-final.service, --property=StandardOutput=journal+console, --property=StandardError=journal+console, /usr/local/sbin/qemuweb-image-finalize]
CLOUD_CONFIG
    cat > "$meta_data" <<EOF_META
instance-id: qemuweb-$id-$(date +%s)
local-hostname: qemuweb
EOF_META
    cat > "$network_config" <<'NETWORK_CONFIG'
# The first preparation boot still uses predictable en* names. After GRUB is
# updated, subsequent boots use eth* and the persistent networkd file above.
version: 2
ethernets:
  all-interfaces:
    match:
      name: "en*"
    dhcp4: true
NETWORK_CONFIG
    qemu-img create -f qcow2 -F qcow2 -b "$cloud_source" "$overlay"
    # Boot a temporary overlay so the downloaded base cloud image remains pristine.
    "$iso_tool" -quiet -output "$seed" -volid cidata -joliet -rock "$user_data" "$meta_data" "$network_config"
    local accel machine_args=() seed_args=()
    accel="$(prep_acceleration "$target_arch")"
    if [[ "$target_arch" == aarch64 ]]; then
      local cpu edk2
      cpu="$([[ "$accel" == hvf || "$accel" == kvm ]] && echo host || echo max)"
      edk2="$(find_edk2_firmware)"
      machine_args=(-machine virt -accel "$accel" -cpu "$cpu" -bios "$edk2")
      seed_args=(-cdrom "$seed")
    else
      machine_args=(-machine q35 -accel "$accel")
      seed_args=(-drive "file=$seed,media=cdrom,readonly=on" -boot order=c)
    fi
    "$qemu_bin" "${machine_args[@]}" -m 1024 -smp 1 \
      -display none -monitor none -qmp "unix:$qmp_socket,server=on,wait=off" -serial "file:$serial_log" \
      -no-reboot -drive "file=$overlay,if=virtio,format=qcow2,discard=unmap,detect-zeroes=unmap" \
      "${seed_args[@]}" -nic user,model=virtio-net-pci \
      >"$temp_dir/qemu.stdout" 2>"$temp_dir/qemu.stderr" &
    qemu_pid=$!
    build_log_info "Building the image in a VM" "$serial_log"
    # Success: the marker of the finalize script is in the log. Cloud-init
    # prints nothing while it installs packages, so a silent VM is only reported
    # (no stall limit); the total limit in lib/common.sh still applies.
    if ! watch_vm "Debian cloud image build of $id" "$qemu_pid" "$serial_log" \
        "$CLOUD_INIT_DONE" 0 0 CLOUD_INIT_FAILURES CLOUD_INIT_PHASES; then
      qemu_pid=''
      rm -f "$overlay"
      rm -rf "$socket_dir"
      trap - EXIT
      echo "Preparation files preserved in $temp_dir" >&2
      exit 1
    fi
    # Ask the guest to shut down cleanly before the conversion.
    python3 - "$qmp_socket" <<'PY'
import json
import socket
import sys

sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.settimeout(15)
sock.connect(sys.argv[1])
stream = sock.makefile('rwb', buffering=0)
json.loads(stream.readline())
stream.write(b'{"execute":"qmp_capabilities","id":1}\r\n')
while json.loads(stream.readline()).get('id') != 1: pass
stream.write(b'{"execute":"system_powerdown","id":2}\r\n')
while json.loads(stream.readline()).get('id') != 2: pass
stream.close()
PY
    wait "$qemu_pid"
    qemu_pid=''
    # Flatten the temporary qcow2 overlay into the RAW runtime image format.
    qemu-img convert -p -f qcow2 -O raw "$overlay" "$raw.tmp"
    chmod 444 "$raw.tmp"
    mv "$raw.tmp" "$raw"
    rm -rf "$temp_dir" "$socket_dir"
    temp_dir=''; socket_dir=''
    trap - EXIT
  fi
  chmod 444 "$raw"
  make_vdi "$raw" "$vdi"
  echo "Debian base ready: $raw"
}
