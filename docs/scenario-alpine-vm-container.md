# Scenario: Interconnecting an Alpine ARM64 VM and an Alpine OCI Container on macOS

This walkthrough demonstrates running a native ARM64 virtual machine (**Alpine Linux 3.24**) and an OCI container (**Alpine 3.20** via Boot2container) side by side on an Apple Silicon Mac using QEMU with **HVF** hardware acceleration, interconnected through a VDE virtual switch.

## 1. Prerequisites and Image Preparation

```bash
brew install bash node qemu vde cdrtools
npm ci
bash scripts/prepare.sh --system alpine-arm64
bash scripts/prepare.sh --system container
```

## 2. Start QemuWeb

```bash
./scripts/user.sh add alice   # create an account if needed
./start.sh
```

Open <http://127.0.0.1:3002> in your browser and log in. The header engine indicator shows **QEMU - HVF**.

## 3. Create the Virtual Switch

1. Click **Add a new switch** (creates `s1`) and start it.

## 4. Create the Alpine ARM64 VM

1. Click **Add a new host** and select **Alpine Linux 3.24 (ARM64)**.
2. Verify that **Engine** displays `QEMU · HVF` (and **Hardware → Acceleration** shows `hvf`).
3. In **Network**, connect **Ethernet 0** (`eth0`) to switch `s1`.
4. Click **OK** to create and start the VM.
5. In the console, log in as `root` (no password) and configure `eth0`:
   ```sh
   ifconfig eth0 192.168.0.1/24 up
   ```

## 5. Create the Alpine OCI Container (Boot2container)

1. Click **Add a new host** and select **OCI Container (b2c)** (`docker.io/library/alpine:3.20`).
2. In **Network**:
   - Keep **Ethernet 0** (`eth0`) on **Internet (NAT)** so Boot2container can pull the OCI image layers via transparent DHCP/SLIRP.
   - Click **+ Interface** and connect **Ethernet 1** (`eth1`) to switch `s1`.
3. Click **OK** to start the container.
4. Once the interactive shell appears, configure `eth1`:
   ```sh
   ip addr add 192.168.0.2/24 dev eth1 && ip link set eth1 up
   ```

## 6. Test Connectivity and Session Archiving

- From the container console: `ping -c 3 192.168.0.1`
- From the Alpine VM console: `ping -c 3 192.168.0.2`
- Click **Save Session** (with or without working disks): the container stops cleanly via `SIGTERM`, and the saved ZIP archive can be reloaded directly via **Load Session** with both NAT and VDE interfaces preserved.
