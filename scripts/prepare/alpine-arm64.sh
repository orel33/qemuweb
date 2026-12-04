#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"
source "$(dirname "$0")/lib/guest-scripts.sh"
parse_prepare_mode "$@"

source_dir="$SOURCES/alpine-arm64"
raw="$IMAGES/alpine-arm64.raw"
vdi="$IMAGES/alpine-arm64.vdi"
version=3.24.3
iso="alpine-virt-$version-aarch64.iso"
repo_url="https://dl-cdn.alpinelinux.org/alpine/v3.24"
url="$repo_url/releases/aarch64"
mkdir -p "$source_dir"
if prepare_sources; then
  fetch_file "$url/$iso" "$source_dir/$iso"
  fetch_file "$url/$iso.sha256" "$source_dir/$iso.sha256"
  (cd "$source_dir" && sha256_sum -c "$iso.sha256")
fi
if ! prepare_images; then exit 0; fi

if [[ ! -s "$raw" ]]; then
  [[ -s "$source_dir/$iso" ]] || { echo "Missing source ISO: $source_dir/$iso (run --sources first)." >&2; exit 1; }
  require_commands qemu-system-aarch64 qemu-img python3 base64
  check_build_urls alpine-arm64 'the Alpine servers' "https://mirrors.alpinelinux.org/mirrors.txt" \
    "$repo_url/main/aarch64/APKINDEX.tar.gz" "$repo_url/community/aarch64/APKINDEX.tar.gz"
  guest_proxy_note
  PREPARE_NETWORK_HOST='dl-cdn.alpinelinux.org or mirrors.alpinelinux.org'
  temp_dir="$(mktemp -d "$RUNTIME/.alpine-arm64-prepare.XXXXXX")"
  disk="$temp_dir/alpine-arm64.raw"
  serial_socket="$temp_dir/alpine-arm64-serial.sock"
  serial_log="$temp_dir/alpine-arm64-serial.log"
  guest_script="$temp_dir/alpine-arm64-prepare.sh"
  alpine_guest_script "$guest_script"
  payload="$(base64_encode_file "$guest_script")"
  accel="$(prep_acceleration aarch64)"
  cpu="$([[ "$accel" == hvf || "$accel" == kvm ]] && echo host || echo max)"
  edk2="$(find_edk2_firmware)"
  qemu_pid=''
  qemu-img create -f raw "$disk" 2G
  qemu-system-aarch64 -machine virt -accel "$accel" -cpu "$cpu" -bios "$edk2" -m 1024 -smp 1 \
    -display none -monitor none -serial "unix:$serial_socket,server=on,wait=off" -no-reboot \
    -drive "file=$disk,if=virtio,format=raw" \
    -cdrom "$source_dir/$iso" -boot order=d \
    -nic user,model=virtio-net-pci >"$temp_dir/qemu.stdout" 2>"$temp_dir/qemu.stderr" &
  qemu_pid=$!
  cleanup_alpine_prepare() {
    local status=$?
    if [[ -n "${driver_pid:-}" ]]; then kill -TERM "$driver_pid" 2>/dev/null || true; fi
    if [[ -n "${qemu_pid:-}" ]]; then
      kill -TERM "$qemu_pid" 2>/dev/null || true
      wait "$qemu_pid" 2>/dev/null || true
    fi
    rm -f "$disk"
    if (( status != 0 )); then echo "Alpine ARM64 preparation files preserved in $temp_dir" >&2
    else rm -rf "$temp_dir"; fi
  }
  trap cleanup_alpine_prepare EXIT
  python3 - "$serial_socket" "$serial_log" "$payload" <<'PY' &
import os, re, socket, sys, time
socket_path, log_path, payload = sys.argv[1:]
deadline = time.monotonic() + 900
while not os.path.exists(socket_path):
    if time.monotonic() >= deadline: raise RuntimeError('Alpine serial socket unavailable')
    time.sleep(.1)
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.connect(socket_path)
sock.settimeout(1)
buffer = b''
def wait_for(patterns):
    global buffer
    compiled = [re.compile(pattern) for pattern in patterns]
    with open(log_path, 'ab') as log:
        while time.monotonic() < deadline:
            try: chunk = sock.recv(4096)
            except TimeoutError: continue
            if not chunk: raise RuntimeError('Alpine serial console closed')
            if b'\x1b[6n' in chunk:
                sock.sendall(b'\x1b[1;1R')
            log.write(chunk); log.flush(); buffer = (buffer + chunk)[-65536:]
            clean = re.sub(rb'\x1b\[[0-9;]*[a-zA-Z]', b'', buffer)
            for index, pattern in enumerate(compiled):
                if pattern.search(clean): return index
    raise RuntimeError('Alpine preparation timed out')
wait_for([rb'login:\s*$'])
sock.sendall(b'root\r')
wait_for([rb':~#\s*$'])
def command_at_prompt(command):
    global buffer
    buffer = b''
    sock.sendall(command.encode() + b'\r')
    wait_for([rb':~#\s*$'])
command_at_prompt(': > /tmp/qemunet-prepare.b64')
for offset in range(0, len(payload), 400):
    command_at_prompt(f"printf '%s' '{payload[offset:offset + 400]}' >> /tmp/qemunet-prepare.b64")
command = 'base64 -d /tmp/qemunet-prepare.b64 >/tmp/qemunet-prepare.sh && sh /tmp/qemunet-prepare.sh; status=$?; echo QEMUNET_ALPINE_STATUS_$status'
buffer = b''
sock.sendall(command.encode() + b'\r')
if wait_for([rb'QEMUNET_ALPINE_STATUS_0', rb'QEMUNET_ALPINE_STATUS_[1-9][0-9]*']) != 0:
    raise RuntimeError('Alpine installation failed')
sock.close()
PY
  driver_pid=$!
  build_log_info "Installing Alpine ARM64 in a VM" "$serial_log"
  if ! watch_vm 'Alpine ARM64 build' "$driver_pid" "$serial_log" "$ALPINE_DONE" 1 300 ALPINE_FAILURES ALPINE_PHASES; then
    driver_pid=''
    exit 1
  fi
  wait "$driver_pid"
  driver_pid=''
  kill -TERM "$qemu_pid" 2>/dev/null || true
  wait "$qemu_pid" || true
  trap - EXIT
  chmod 444 "$disk"
  mv "$disk" "$raw"
  rm -rf "$temp_dir"
fi
chmod 444 "$raw"
make_vdi "$raw" "$vdi"
echo "Alpine ARM64 base ready: $raw"
