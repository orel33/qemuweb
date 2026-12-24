# <img src="public/favicon.svg" alt="" width="32" height="32"> QemuWeb

QemuWeb is a web platform for **network labs**. Students create Linux machines (QEMU/KVM or VirtualBox), link
them with VDE switches and work on their serial consoles, all from a browser. Each student has one persistent
session; teachers observe it, take control to help, and clean up at the end of the lab.

![QemuWeb: the network graph and the serial console of a host in the lan example](docs/img/overview.png)

## What it does

- **Hosts and switches in the browser**: draw a topology, start and stop machines, open their consoles (up to
  four at once, two serial ports per Debian host), the QEMU monitor and the logs.
- **Sessions you keep**: one per user, there from the login and alive while the browser is closed; save or load a
  session as a ZIP archive, or a topology as a text file; **Reset session** empties it.
- **Startup scripts**: each host builds an ISO from its `start.sh` and configures itself at boot.
- **Teaching tools**: an admin page lists every session, observes a student read-only, takes control of a console
  with an exclusive lock, and deletes sessions in bulk; accounts are managed from the page or `scripts/user.sh`.
- **Local or remote runners**: machines run on the server or on other machines that dial in with a token.

## How it works

![The browser talks to the server; the local and remote runners run the machines of a session (hosts and a VDE switch)](docs/img/architecture.svg)

- The **server** (Node.js, Express, Socket.IO) serves the web interface, authenticates users, keeps one session
  per user and relays the consoles. It starts no machine.
- A **runner** runs the machines of the sessions placed on it (a session is placed at its first node, and released once empty): QEMU or VirtualBox, a `vde_switch` per switch,
  serial consoles over Unix sockets. Every runner opens an outbound WebSocket to the server and shows a token: the local
  one reads it from a file that the server writes (`--local-runner`), a remote one has its own and needs no inbound port.
- The **browser** (ES modules, xterm.js, a network graph) needs no plugin.

More in [docs/architecture.md](docs/architecture.md).

## Try the demo

On **Ubuntu 24.04, x86-64**, with KVM (your user in the `kvm` group):

```sh
# tcpdump: live view of captures (optional to run, checked at startup like the other tools)
sudo apt install bash build-essential coreutils findutils grep gzip curl git python3 qemu-system-x86 qemu-utils genisoimage vde2 tcpdump
# Node.js 24 is required (Ubuntu's package is too old). With nvm (install it first if `nvm` is not found, then open a new terminal):
#   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
#   nvm install           # in the cloned directory, reads .nvmrc; or: sudo n 24
git clone https://github.com/orel33/qemuweb.git && cd qemuweb
npm ci
bash scripts/prepare.sh --system debian13-cloud       # downloads and builds the guest image (the demo needs it)
./scripts/demo.sh
```

Open <http://127.0.0.1:3002> and log in as `toto` (password `toto`; `tutu` and `admin` also exist, with the
password equal to the login). The demo loads `examples/lan.zip` and starts it: a switch and four hosts on
`192.168.0.x`. Open their consoles and `ping` between them. `Ctrl+C` stops everything. In the interface, the
**Load Session** button also lists the files of `examples/` (LAN, DMZ and gateway topologies and sessions, all on the `debian13-cloud` image prepared above). The server listens on `127.0.0.1`; for a test on a trusted LAN, `./scripts/demo.sh --bind ADDRESS` listens on another address, in clear text ([docs/deployment.md](docs/deployment.md#listening-on-another-address-lan-test-no-proxy)).

**Users in the demo.** The demo uses a temporary users file, deleted when it stops, with three ready-made accounts (`admin`, `toto` and `tutu`). To add more while it runs, log in as `admin`, open **Admin**, tab **Accounts**, and create the account there (login, role, password): it disappears with the demo. Outside the demo, accounts live in `users.json` and are managed with `./scripts/user.sh add LOGIN [--role admin]` ([docs/user-guide.md](docs/user-guide.md#how-to-log-in)). Without an `admin` account in `users.json` nobody can open `/admin`, so create one first: `./scripts/user.sh add admin --role admin`, then start the server with `./scripts/start.sh`.

If `qemu-system-x86_64 -netdev help` does not list `vde`, see
[QEMU without VDE support](docs/install.md#qemu-without-vde-support). To install QemuWeb for your own use, see
[docs/install.md](docs/install.md).

## Where the sessions live

By default the sessions of a server live in a short private directory of `/tmp` for its local runner (`/tmp/qw-<login>/l-<port>`; the server keeps its own, `/tmp/qw-<login>/<port>`), so that Unix socket paths always fit. They do not survive a reboot of the machine: sessions are disposable, **Save Session** (ZIP) keeps work, and `--runtime DIR` on a persistent disk changes that (see [docs/reference.md](docs/reference.md#runtime-directory)).

## Documentation

| Document | Content |
| --- | --- |
| [docs/install.md](docs/install.md) | Installation, starting the server and a runner, images, troubleshooting |
| [docs/user-guide.md](docs/user-guide.md) | Sessions, accounts, administration, topologies, startup scripts |
| [docs/reference.md](docs/reference.md) | Configuration files, command-line options, maintenance scripts, remote runner commands |
| [docs/deployment.md](docs/deployment.md) | Opening QemuWeb to students: nginx, TLS, services, remote runners, logs |
| [docs/architecture.md](docs/architecture.md) | Data paths between the browser, the server, QEMU and VDE |
| [docs/json-files.md](docs/json-files.md) | Specification of the JSON files |
| [docs/development.md](docs/development.md) | Code layout, tests, building the documentation |
| [docs/guest-agent.md](docs/guest-agent.md) | Live addresses with the QEMU guest agent: measurements, safety, design |
| [docs/roadmap.md](docs/roadmap.md) | Roadmap to 1.0.0: milestones, tasks and open points |

PDF versions are in [docs/pdf/](docs/pdf/).

## Status

Version 0.9.13, beta. Until the hardening milestone (quotas, command restrictions, runner jail), give accounts
only to **trusted users**: any user can run any single-line QEMU monitor command on their own hosts.

## Demo

![Demo: load the lan.zip example, log in on its four hosts, ping, then capture the traffic into a PCAP file](docs/img/demo.gif)

The `lan.zip` example (one switch, four Debian 13 Cloud hosts), from **Load Session** to a saved capture: the four
serial consoles, a `ping`, the Graphic view with the live addresses, and the capture of the traffic of a host with its
live view and its PCAP file. The animation is made of screenshots taken at the key steps: waiting times are cut.

## License

[MIT](LICENSE). Designed by Aurelien Esnard, co-authored with Claude and Codex.
