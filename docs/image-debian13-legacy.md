# Optimisation of the debian13-legacy image

Report of the work on `images/debian13-legacy.raw` (roadmap **IMG01**): measurements before and after, findings,
decisions and changes. The same work on the cloud image is in [image-debian13-cloud.md](image-debian13-cloud.md)
(IMG03). In the afternoon of 1 December 2026 the console got the systemd status lines back and the two images were
aligned: this report describes the **delivered** image, and the side-by-side table of the choices of the two images is
[in the cloud report](image-debian13-cloud.md#choices-of-the-two-debian-images).

**Goals:** the shortest possible boot, the smallest footprint, and a freshly booted idle host that **sends no
frame**. No optional network service started at boot (each can still be started by hand).

## Status

| Step | Content | State |
| --- | --- | --- |
| 0 | Measure the current image | **Done** (1 December 2026) |
| 1 | Change the build | **Done** |
| 2 | Rebuild, measure again, check on throwaway machines | **Done** (1 December 2026, in the task worktree) |
| 3 | Tests on the first delivery, run by the orchestrator with the user's approval | 6 suites passed, `check-host-debian13-legacy` **failed** (status lines hidden) |
| 4 | Status lines shown again, alignment with the cloud image, rebuild, checks on throwaway machines | **Done** (1 December 2026) |
| 5 | Tests on the delivered images | **Passed** (2 December 2026, with the user's approval): the ten suites listed below on the task branch, then `unit` (837) and `check-runner`, `check-runner-manual`, `admin` on the merged `main` |
| 6 | Validation by the user: manual test, merge | **Done** (2 December 2026): measured on the QemuWeb server (9 s cloud, 10 s legacy), merged into `main`, released in **0.9.11** |

## Method

- **Before:** the image of 24 November 2026 (`images/debian13-legacy.raw`, kernel 6.12.118), a copy of it in the task
  worktree. **After:** the image built in the worktree from the same installer ISO (Debian 13.7.0 netinst, copied from
  `sources/`), with the Debian mirrors of 1 December 2026.
- Development machine, KVM, system QEMU (as `prepare.sh`). QEMU started directly, not through QemuWeb: `q35`,
  `-cpu host`, 1 vCPU, 1024 MiB, **IDE disk** with `-snapshot`, one **e1000** card connected to a sink that never
  answers, no startup disk.
- Script: `scripts/measure-image.py IMAGE.raw` (4 boots, the last one detailed: frames counted by QEMU's
  `filter-dump` after 90 s of silence, then the state of the guest). It now takes the disk interface and the card
  model of the system from `config.json` (`--system`, by default the name of the image file); for `debian13-cloud`
  they are the same virtio disk and card as before. **Both columns were measured with this script** on the same
  machine: the old image in the night of 1 December, the delivered one in the afternoon of the same day, with no
  other virtual machine running at the start.
- **Time to login:** wall clock from the QEMU launch to the first `login:` on `ttyS0` (firmware and GRUB included).
- **Packages:** read from the images with `debugfs` (read-only) and in booted guests.

## Results

| Measure | Before | After (delivered) | Gain |
| --- | --- | --- | --- |
| Time to login (4 boots) | 15.5 to 15.7 s (mean 15.6 s) | 7.1 to 7.2 s (mean 7.2 s) | **-8.4 s (-54%)** |
| `systemd-analyze`, kernel | 2.7 s | 1.66 to 1.67 s | -1.0 s |
| `systemd-analyze`, userspace | 2 min 4 s (see below) | 2.84 to 2.91 s | |
| Memory used at idle (one reading) | 188 MiB | 177 MiB | -11 MiB (see below) |
| Used space on `/` | 1284 MiB | 747 MiB | **-537 MiB (-42%)** |
| RAW image, space on disk (virtual size 4 GiB) | 1.84 GiB | 0.79 GiB | **-1.05 GiB (-57%)** |
| VDI image, space on disk | 1.97 GiB | 0.96 GiB | -1.01 GiB (-51%) |
| Initramfs of the booted kernel | 52.3 MB | 12.1 MB | -40.2 MB |
| Installed packages | 384 (767 MiB) | 348 (603 MiB) | -36 (-164 MiB, with `vim` and `bind9` added) |
| Running services (with `user@1000` of the measurement login) | 15 | 9 | -6 |
| Active timers | 9 | 1 (`systemd-tmpfiles-clean`) | -8 |
| Failed units | 3 | 0 | -3 |
| Listening on the network | SSH, DNS (`dnsmasq`), Apache | nothing | |
| Frames sent without any request (90 s) | 19 | **0** | -19 |
| Console log level (`kernel.printk`) | `7 4 1 7` | `3 4 1 3` | |

- **Userspace time before:** `systemd-networkd-wait-online` waited 2 minutes for a DHCP answer that never came, then
  failed. The login prompt did not wait for it. In one boot of the old image on a network that answers DHCP,
  `systemd-analyze` gave 8.0 s (2.7 s kernel, 5.3 s userspace).
- **First delivery** (night of 1 December, status lines hidden): 6.8 to 7.0 s to login.
- **Memory:** one reading per measurement, and it moves: the readings of the new image's successive builds and runs
  were 162, 166, 173, 167, 168 and 177 MiB, and one build read 166 and 173 MiB in two runs. The gain is between about
  11 and 26 MiB (the old image was read once).
- **The zero is not a dead link:** at the end of the boot `eth0` is `UP` with no address, IPv4 or IPv6. The 19 frames
  of the old image were 8 DHCPv4 requests, 6 IPv6 router solicitations, 4 MLD reports and 1 neighbour solicitation.

## Findings on the old image

1. **The quiet console (IMG02) was never in this image.** The IMG02 commit only changed the cloud build
   (`debian-common.sh`); the roadmap and `install.md` said both images had it. `/etc/sysctl.d` was empty and
   `kernel.printk` was `7 4 1 7`: this explains the `e1000: eth0 NIC Link is Down/Up` messages seen on `ttyS0` on
   30 November 2026. The setting is now written, applied, and checked by the build.
2. **Two kernels** were installed (6.12.107 of the installation medium and 6.12.118 of the mirror), about 106 MiB each.
3. **The installer keeps working after the preseed `late_command`:** it installs `intel-microcode` (useless in a
   virtual machine, 21.6 MiB, and about 14 MB in the initramfs), runs `apt-get update`, rebuilds the initramfs,
   rewrites `/etc/network/interfaces` and `/etc/resolv.conf`, and copies its logs to `/var/log/installer`.
4. `/etc/network/interfaces` asked for DHCP on `enp0s2`, a name that does not exist with `net.ifnames=0`, and
   `/etc/resolv.conf` kept the DNS server of the build VM (`10.0.2.3`).
5. Three failed units: `isc-dhcp-server`, `qemuweb-start` (no startup disk) and `systemd-networkd-wait-online`.
6. APT caches: 47 MB each for `pkgcache.bin` and `srcpkgcache.bin`, besides the package lists.

## Boot time: where it went

Measured on throwaway copies of an intermediate build (mean of 3 to 5 boots on QEMU's user network; these figures
are to be compared with each other, not with the table above):

| Variant | Time to login | Decision |
| --- | --- | --- |
| GRUB menu hidden, timeout 0, `MODULES=most` | 10.43 s | |
| Same, direct kernel boot (no GRUB) | 6.45 s | GRUB path costs about 4 s |
| Same, direct, terminal size of `ttyS0` given on the kernel command line | 5.80 s | not kept (see limits) |
| Hidden, GRUB on the serial terminal only | 10.45 s | |
| Hidden, GRUB on the VGA console only | 7.23 s | the serial terminal is kept |
| **`GRUB_TIMEOUT_STYLE=menu`, timeout 0, console and serial** | **7.38 s**, 7.44 s in a second series | **kept** |
| then `MODULES=dep` (initramfs 12 MB instead of 37 MB) | 6.86 s | |
| then `MODULES=list` with a hand-written list | 7.21 s | not kept |
| **`MODULES=dep` and `ahci`, `ata_piix`, `sd_mod`** | **6.89 s** | **kept** |
| **then `systemd-ssh-generator` masked** | **6.80 s** | **kept** (it also printed an error on `ttyS0`) |
| then `tsc=reliable no_timer_check` | 6.76 s | not kept (within the noise) |
| then swap removed from `fstab` | 6.79 s | not kept, swap unchanged |

With `GRUB_TIMEOUT_STYLE=hidden`, GRUB loses about 3 s on the serial terminal **even with a timeout of 0**. The
cause inside GRUB was not examined. The old image had a 1 s menu.

`getty@tty1`, `rsyslog` and `cron` (named by IMG01), measured in the old image: the `agetty` of `tty1` uses 0.6 MB
(proportional set size) and does not appear in `systemd-analyze blame`: **kept**, for a VGA console (VirtualBox, or
QEMU started by hand). `rsyslog` uses 2.4 MB and 233 ms, and duplicates the journal; `cron` uses 0.5 MB and only ran
the periodic jobs: both **installed and disabled**.

## Systemd status lines on the console (choice A)

The first delivery added `quiet` to the kernel command line. `quiet` also makes systemd hide its status messages:
`check-host-debian13-legacy`, which expects `Finished ... Run start.sh` on `ttyS0`, failed at the first boot (its
journal check passed: `start.sh` had run). Confirmed by an A/B boot of that image and of a copy of it whose only
change is the command line:

| | `quiet` | `quiet systemd.show_status=true` |
| --- | --- | --- |
| Lines on `ttyS0`, boot with a startup disk | 9 | 129 |
| `Finished ... Run start.sh`, with and without a startup disk | absent | present |
| Kernel message lines | 0 | 0 |
| Time to login (mean of 6 boots) | 6.88 s | 7.06 s |

Chosen by the user: **keep `quiet`, add `systemd.show_status=true`**. The build checks the command line. The test was
not changed. Without a startup disk the line is shown too (`qemuweb-start` succeeds with status 66).

## Decisions

| Subject | Decision | Alternative |
| --- | --- | --- |
| DHCP client, IPv6 autoconfiguration, LLMNR, mDNS, NTP | Off at boot, startable by hand (as IMG03) | |
| Optional network services | Installed, disabled (as IMG03); `bind9` added | |
| `rsyslog`, `cron`, `networking` (`ifupdown`) | Installed, disabled, startable by hand (`rsyslog` and `cron` now in the cloud image too) | Remove `ifupdown` (the cloud image does not have it) |
| `getty@tty1` | Kept | Disable it |
| `standard` task | Not selected; explicit list in `pkgsel/include` | Keep the task and purge afterwards |
| `vim` | Added (the image only had `vim-tiny`; the cloud image has `vim`): 41.3 MiB | `vim-tiny` only |
| Keyboard and console setup | Removed (US layout; the serial console uses the keyboard of the browser) | Keep them for a VirtualBox VGA console with another layout |
| Periodic timers | `apt-daily`, `apt-daily-upgrade`, `dpkg-db-backup`, `man-db`, `logrotate`, `e2scrub_all`, `fstrim` disabled | Keep `logrotate` (logs of services started by hand are no longer rotated) |
| GRUB | Timeout 0, style `menu`: **the menu can no longer be reached** | `GRUB_TIMEOUT=1` brings it back for 1 more second |
| Kernel command line | `quiet systemd.show_status=true` added; `net.ifnames=0`, `ttyS0` console unchanged; `root=` no longer given twice | |
| Initramfs | `MODULES=dep` plus `ahci`, `ata_piix`, `sd_mod`; `RESUME=none` | `MODULES=most`: about 0.55 s slower, boots on other hardware |
| Kernel | Generic `linux-image-amd64` kept | The cloud kernel was not tried (legacy hardware) |
| Swap partition | Unchanged | |
| `systemd-ssh-generator` | Masked (SSH over vsock) | |
| Locale | `C.UTF-8`, `locales` and `libc-l10n` removed (as IMG03) | |
| From the cloud image | `libnss-myhostname` (no `sudo` warning after a host name change), `ethtool`, `socat`, `screen`, `psmisc` added; the dictionaries left by `task-english` purged | |

## Removed and added

Compared with the old image: 48 packages removed (212.2 MiB, of which 105.8 MiB for the old kernel), 12 added
(48.1 MiB). Not installed any more, with the sizes of 1 MiB and more: the old kernel `linux-image-6.12.107` (105.8),
`iso-codes` (22.6), `intel-microcode` (21.6), `locales` (15.4), `util-linux-locales` (13.4), `console-setup-linux`
(7.1), `xkb-data` (6.7), `libc-l10n` (4.6), `keyboard-configuration` (2.8), `python3-chardet` (1.1), `wamerican`
(1.0). The others: `apt-listchanges`, `console-setup`, `debian-faq`, `dhcpcd-base`, `dictionaries-common`,
`distro-info-data`, `doc-debian`, `emacsen-common`, `iamerican`, `ibritish`, `ienglish-common`,
`installation-report`, `ispell`, `iucode-tool`, `krb5-locales`, `laptop-detect`, `liblockfile-bin`, `libxmuu1`,
`lsb-release`, `os-prober`, `publicsuffix`, `python-apt-common`, `python3-apt`, `python3-certifi`,
`python3-charset-normalizer`, `python3-debconf`, `python3-debian`, `python3-debianbts`, `python3-idna`,
`python3-reportbug`, `python3-requests`, `python3-urllib3`, `reportbug`, `task-english`, `tasksel`, `tasksel-data`,
`xauth`.

**Added:** `vim`, `vim-runtime` (37.5), `libgpm2`, `libsodium23`, `bind9`, `bind9-utils`, `dns-root-data`, `socat`,
`screen`, `psmisc`, `ethtool`, `libnss-myhostname`.

**Commands** gone with these packages: `apt-listchanges`, `chardet`, `chardetect`, `ckbcomp`, `debianbts`,
`dotlockfile`, `laptop-detect`, `linux-boot-prober`, `lsb_release`, `normalizer`, `os-prober`, `querybts`,
`report-hw`, `reportbug`, `setupcon`, `tasksel`, `xauth` (compared on the first delivery with `compgen -c` for a
normal user, completion functions left out), and the spelling commands of `ispell`. **New:** `vim` and its variants,
the `named-*` and `dnssec-*` tools, `arpaname`, `nsec3hash`, `ethtool`, `socat`, `screen`, the `psmisc` commands.
Without `xauth`, X11 forwarding over SSH does not work (these hosts are used in text mode).

Kept from the old `standard` task, now named in the list: `bash-completion`, `bind9-dnsutils`, `bind9-host`, `bzip2`,
`ca-certificates`, `dbus`, `dbus-user-session`, `file`, `gettext-base`, `libnss-systemd`, `libpam-systemd`,
`libpam-wtmpdb`, `lsof`, `man-db`, `manpages`, `media-types`, `ncurses-term`, `netcat-traditional`, `pciutils`,
`perl`, `systemd-timesyncd`, `ucf`, `util-linux-extra`, `wtmpdb`, `xz-utils`, `zstd` (`wget` and `openssh-client`
were already listed).

## Changes

### Build (`scripts/prepare/`)

- **Preseed** (`debian13-legacy.sh`): `tasksel/first` empty (no `standard` task); explicit list with `vim` and `bind9`; the build disk has
  `discard=unmap,detect-zeroes=unmap`, so that the trimmed blocks become holes in the RAW.
- **Setup of the guest** moved to `resources/debian-legacy-setup.sh`. The `late_command` only replaces the installer
  step `finish-install.d/94save-logs` (the last one seen to write to the system) by a script that runs this setup in
  the installed system. So the setup comes after everything the installer does, and its logs (build proxy included)
  are no longer copied into the image. The `late_command` fails if the step does not exist.
- The setup configures the host (account, GRUB, initramfs, `kernel.printk`, network, `interfaces`, `resolv.conf`),
  disables the units, purges, checks the result (commands, packages, modules of the initramfs, kernel command line,
  units, proxy), cleans APT, the journal and the machine ID, runs `fstrim` and prints the end marker. On failure it
  prints the last 30 lines of its log and `QEMUNET_IMAGE_SETUP_FAILED` on the serial console, now a failure pattern
  of the Debian installer (`lib/common.sh`, with a progress phase for the setup).
- **Removal list:** never `apt-get autoremove`. What the installer adds by itself (`intel-microcode`, `iucode-tool`,
  `locales`, `libc-l10n`, `util-linux-locales`, `iso-codes`, `tasksel`, `tasksel-data`, `task-english`,
  `installation-report`, `laptop-detect`, `os-prober`, `console-setup`, `console-setup-linux`,
  `keyboard-configuration`, `xkb-data`, `dhcpcd-base`, and the dictionaries brought by `task-english`, which
  `tasksel` installs by itself) and every kernel other than the one `linux-image-amd64` depends on. Only the installed ones are purged, after a simulation: the build fails if APT would remove anything
  else.
- **Disabled units:** `ssh`, `dnsmasq`, `isc-dhcp-server`, `inetutils-inetd`, `openvpn`, `apache2`,
  `apache-htcacheclean`, `named`, `rsyslog`, `cron`, `systemd-timesyncd`, `systemd-networkd-wait-online`,
  `networking`, `e2scrub_reap`, and the timers above.
- **`rsyslog` by hand:** disabling it removes the alias `syslog.service`, and then `systemctl start rsyslog` fails
  (`syslog.socket: Socket service syslog.service not loaded`; found by `--check`). The alias is made under
  `/usr/local/lib/systemd/system`, where it does not make the unit count as enabled.
- **Network:** the same `20-qemunet.network` as the cloud image. There is no `systemd-resolved` on this image, so no
  `bind-dynamic` for `dnsmasq`.

The shared startup hook `guest-start.sh` (changed by IMG03) is in the
new image: without a startup disk `qemuweb-start` no longer fails.

### Measurement script

`scripts/measure-image.py`: hardware taken from `config.json` (`--system`), console log level and kernel command line
in the details, and three more `--check` steps for both Debian images (`rsyslog` writing `/var/log/syslog`, `cron`,
`systemd-timesyncd`).

## Checks of the delivered image

Built by `bash scripts/prepare.sh --system debian13-legacy --force` from commit `31ea447` (4 min; the later commits
change only the cloud build and the documentation).
RAW SHA-256: `27ac355822ab7cbfbfbae5884f612761db46aca639fafc918b0ed292af9b81a5`.
`prepare.sh --list`: `ttyS1 login: yes`, `quiet console: yes`, `guest agent: yes (restricted)`.

- **`scripts/measure-image.py images/debian13-legacy.raw --check`: 14 steps passed out of 14.** DHCP by hand with
  `dhclient`; `apt-get update`; installing `tree`; starting `ssh`, `dnsmasq`, `named`, `apache2` (a page is served),
  `inetutils-inetd`, `openvpn`, `isc-dhcp-server` (test subnet on a dummy interface), `rsyslog` (a message reaches
  `/var/log/syslog`), `cron`, `systemd-timesyncd`; link-local and autoconfigured IPv6 addresses on `eth0`. For
  `openvpn`, `inetutils-inetd`, `ssh`, `cron` and `systemd-timesyncd` it only shows that the unit starts: no tunnel,
  telnet, FTP or SSH session, no scheduled job and no clock synchronisation was tried.
- **Status lines:** `Finished ... Run start.sh` is on `ttyS0` with and without a startup disk, with no kernel message
  line.
- **Throwaway machines** with the QEMU options of the runner, QEMU 11.1.3 with VDE, all passed:
  - login `toto` on `ttyS0`, root without password on `ttyS1` (`tty` answers `/dev/ttyS1`);
  - a startup disk (`QWEBSTART`) whose `start.sh` sets the host name and an address and reads a file of the disk:
    exit 0, `qemuweb-start` successful, no failed unit;
  - guest agent: `guest-ping` and `guest-network-get-interfaces` answer, `guest-exec` is refused;
  - `eth0` taken down and up, and an `info` message written to `/dev/kmsg`: both in `dmesg`, not on the console;
  - as `toto` with `sudo`: `man`, `vim`, dummy and VLAN interfaces, a bridge, `iptables -t nat -L`,
    `nft list ruleset` and `import scapy.all`; the aligned tools are there (`dig`, `crontab`, `socat`, `ethtool`,
    `screen`, `lsof`, `lynx`, `expect`, `unzip`, `nft`), `nc` is the OpenBSD one, `sudo` does not warn after the host
    name change, and there is no locale warning;
  - two hosts on a `vde_switch` of the check: **30 s of `tcpdump` on one of them while both are idle, 0 packet**; then
    static addresses, ping both ways, and `tcpdump` shows requests and replies.
- **Build behind a proxy** (PRP01): a build with `--proxy http://127.0.0.1:<port>/`, a small local forward proxy made
  for this check (159 requests answered 200). It succeeded; the proxy address (as the VM sees it) appears nowhere in
  the RAW file, and no file of `/etc/apt/apt.conf.d` nor `apt.conf` names a proxy. The delivered image is the one
  built **without** proxy. No real HTTP proxy, no proxy with a password and no `-6` was tried.
- The failure path of the build was seen for real: a build stopped on a check of the setup script
  (`Unit still enabled`), `prepare.sh` reported it with the end of the log and restored the previous images.

## Tests

**On the first delivery** (commit `569daa8`, image `a2867f8a...`) the orchestrator ran seven suites with the user's
approval, and reported: `unit` (830 of 830), `check-console`, `check-network-debian13-legacy`,
`two-hosts-stop-resume`, `four-hosts-startup` and `session-reconnect` **passed**; `check-host-debian13-legacy`
**failed** at the first boot (see choice A), so its Reboot and Stop/Resume parts did not run.

**On the delivered images** (commit `98485d1`, legacy `27ac3558...`, cloud `769fdfd5...`) the orchestrator ran, on
2 December 2026 with the user's approval, the ten suites below: **all passed** (`unit` 830 of 830). On the merged `main`
(`6cfb513`, then `884fa3f` for the release), `unit` passed (837 of 837) and so did `check-runner`,
`check-runner-manual` and `admin`. One unit test was added by this task (`prepare-network.test.js`: the failure
pattern of the guest setup and the end of the build). The suites, with both new images in the `images/` of the tested
tree:

```sh
./scripts/run-tests.sh unit
./scripts/run-tests.sh check-console
./scripts/run-tests.sh check-host-debian13-legacy
./scripts/run-tests.sh check-host-debian13-cloud
./scripts/run-tests.sh check-network-debian13-legacy
./scripts/run-tests.sh check-network-debian13-cloud
./scripts/run-tests.sh two-hosts-stop-resume
./scripts/run-tests.sh four-hosts-startup
./scripts/run-tests.sh session-reconnect
./scripts/run-tests.sh check-load-start
```

The integration tests need a QEMU with VDE (`.env.local`). Static checks run: `bash -n` and `sh -n` on the changed
shell scripts, `node --check` on the changed test, Python parsing of `measure-image.py`.

## Remaining limits

- **Not validated by hand** in the Web interface, and the examples were not tried (they use `debian13-cloud`; the
  "five demos" named by IMG01 now run on that image). **VirtualBox not tried**: the VDI is built, its SATA controller
  is AHCI, which the initramfs holds.
- **`MODULES=dep`** ties the initramfs to the hardware of the catalog. A disk on another controller than AHCI, PIIX
  would need its module (`/etc/initramfs-tools/modules`) before the next `update-initramfs`. A virtio disk was
  already unusable (`root=/dev/sda1`).
- **No GRUB menu** any more: editing the kernel command line at boot (recovery, `init=/bin/bash`) is no longer
  possible.
- The setup hook relies on the name of an installer step (`94save-logs`). If a later installer renames it, the build
  fails with a message.
- **Packages are not upgraded** during the build (`pkgsel/upgrade none`, unchanged). After `apt-get update`,
  `apt-get -s upgrade` listed 15 packages in the new image and 18 in the old one, among them `libc6` and `apt` in
  both. The Kerberos libraries are in the list of the new image only: the old one already had their newer version.
- The point release of the installer is not fixed (BUG12): a first download takes the `debian-13.x.y` netinst ISO
  named by the `SHA512SUMS` of `current/`, and an ISO already in `sources/` is kept. Two builds made at different
  times can therefore use different point releases. Once Debian 14 is the current release, a first download fails
  with a message: the ISO of Debian 13 then has to be put in `sources/debian13-legacy/` by hand.
- **SSH host keys** are the same on every host of a base image (unchanged). A host never updates itself.
- **Left as they are**, possible later gains: systemd asks the serial terminal for its size, which costs about 0.65 s
  when nothing answers (giving `systemd.tty.rows.ttyS0` and `columns` would fix the size of every login);
  `grub-common.service` (about 0.25 s); `dev-sda1.device` (about 0.9 s); the swap partition; `deb-src` and
  `non-free-firmware` in the APT sources.
- A rebuild changes the identity of the base image: a saved session with working disks must then be loaded without
  them.
- The branch starts from `29b7e20`; `main` has since moved (release 0.9.10 and later commits). At the merge,
  `deploy/cremi/deploy-cremi.md` has one conflict: both added an upgrade section at the same place (keep both, the
  IMG01 one first).

## Journal

All on 1 December 2026. At night, first delivery; the shared machine was first left to the integration tests of
another session.

- Inspection of the old image with `debugfs`; baseline measured (4 boots and 90 s).
- Build 1 stopped by the new final check: `man` was missing (`man-db` came with the `standard` task). The list of
  packages brought by that task was then taken from the log of the old installation.
- Build 2 successful: measurement, comparison of packages and commands, boot experiments on throwaway copies.
- Build 3: boot and locale changes (`systemd-tmpfiles` links `/etc/default/locale` to `/etc/locale.conf`, which is
  now the file written). Measured, `--check` 13 of 14 (`rsyslog`), throwaway machines all passed.
- Build 4 failed on the check of the first `rsyslog` correction (an alias in `/etc` counts as enabled); the previous
  images were restored. The measurements started right after it, without looking at its result, were of build 3 and
  are not the final ones.
- Build 5, the delivered one: measured again, `--check` 14 of 14, throwaway machines all passed.
- Build through the local proxy successful, then the image of build 5 restored and its SHA-256 verified.
- Afternoon, after the orchestrator's tests: A/B boot confirming the cause of the failed `check-host`, choice A
  applied, image rebuilt and checked; then the alignment with the cloud image: rebuilt, measured, `--check` 14 of 14,
  throwaway machines all passed, build through the local proxy, delivered image restored and its SHA-256 verified.
