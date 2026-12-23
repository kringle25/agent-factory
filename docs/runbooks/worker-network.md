# Worker network

The isolated network every worker VM sits on (D4, architecture section 15): an SDN Simple zone with SNAT and DHCP on each worker node, a security group on each worker VM, and host rules on each worker node. All values come from `workers` in `config/factory.yaml`.

## Check and repair

From the operator's machine, with root SSH to the worker nodes:

```bash
bun run network:check   # prints PROBLEM lines and "worker network problems: N"; exits 1 if N > 0
bun run network:apply   # repairs what it owns (below), waits for the firewall to compile, then runs check
```

`check` reads and never writes. It reports:

- the zone, VNet or subnet missing or different from config (type, DHCP, IPAM, nodes, gateway, SNAT, DHCP DNS server, DHCP range), and any of them with changes not yet applied;
- the datacenter firewall off, the security group missing, or any rule in it missing, extra, out of order, disabled or with the wrong comment (every rule in the group counts, managed or not);
- on each node: the nftables backend on (see below), the host firewall off, `pve-firewall` not running, `dnsmasq@<zone>` not active, the stock `dnsmasq` enabled or running, the managed host rules wrong or not the first rules of the file, and the host drop missing from the compiled IPv4 or IPv6 rules.

An SSH failure, a `pvesh` error other than "could not find", or an unreadable file stops the run with the error; none of them reads as a clean result.

`apply` installs `dnsmasq` and turns its stock service off, turns nftables off, creates a missing zone, VNet or subnet, applies SDN when it created one or when changes are pending (this reloads networking on every node), and rewrites the security group and each node's managed host rules when they differ. It creates the new rules before removing the old ones, so a failure part way leaves rules duplicated, never missing; re-run `apply` to finish.

`apply` does not change an existing zone, VNet or subnet that differs from config, and does not turn a node or datacenter firewall back on: `check` reports these, and the change is made by hand after reading what else depends on it.

A rule this code manages has a comment starting `agent-factory: `. In a node's host rules, other rules are kept, below the managed ones. In the security group, every rule is the plan's: a hand-added rule there is drift, and `apply` removes it.

## Changing the allowlist or the worker nodes

1. Edit `workers` in `config/factory.yaml`. The config is validated before anything runs, naming the field: an allowlist address that no blocked range covers or that sits in the worker subnet, a subnet no blocked range covers, a DNS server that is blocked with no udp 53 entry, or a zone or VNet id Proxmox would refuse (a letter, then letters and digits, 8 at most).
2. `bun run network:apply`. During a group rewrite the new drops go in first, so running workers briefly lose allowlisted access, never gain LAN access; apply while no run is active anyway (pause dispatch first once P3.8 exists).
3. Prove it: `bun infra/proxmox/workers.ts prove` on the dispatcher, or by hand as below.

What only the template build needs goes into `build_allowlist`. Those rules are on the build's VM alone, so they need no `network:apply`.

What only a worker checking merged work on a staging site needs goes into `recheck_allowlist` (for example the address on tcp 443 where a reverse proxy serves staging). The dispatcher adds those rules to that worker's VM after it has started, and only once its own tests of the merged work have passed, so the worker starts as every other does and `vmFirewallProblems` holds. The firewall compiles a posted rule on its own cycle, so the worker then waits, about a minute at most, until the app answers its health path (`staging.site.health`) with a 2xx before any site test runs; no answer means the check is tried again. The worker is destroyed when the check ends. Every tcp entry must also be in `proof.closed`, so the nightly proof shows that no other worker reaches it.

Changing an existing zone's nodes or the subnet's DHCP range is by hand: `pvesh set /cluster/sdn/zones/<zone> --nodes <a,b,c>` or `pvesh set /cluster/sdn/vnets/<vnet>/subnets/<id> --dhcp-range start-address=<a>,end-address=<b>`, then `pvesh set /cluster/sdn`, then `bun run network:check`. A new node also needs `dnsmasq`, which `apply` installs.

## What the nightly proof says

`bun infra/proxmox/workers.ts prove` on the dispatcher, which the live proofs run, measures from inside a worker on each node what `workers.network` says (`packages/dispatcher/src/proxmox/reach.ts`). What it can say:

- **a worker does not reach** an address of `allowlist`: silence, so a rule is missing. "Refused" is fine: nothing listens there, as on the upload port while the loop is off, but the network let the question through.
- **a worker reaches ... which is closed**: an address of `proof.closed` answered or refused. Run `bun run network:check`, and stop the loop until it is closed.
- **`<proof.home>` is ... now, which `blocked_ranges` does not name**: the provider has given the home another public address. Put it in `blocked_ranges` in place of the old one, then `bun run network:apply`. When it is an address of the home network, its name servers now answer that name themselves: give `proof.home` another name that leads to the public one. When it is an error, the name has no address, or the dispatcher's name servers are down.
- **does not answer the dispatcher either**: it is down or has moved, so its silence shows nothing. Start it, or correct `proof.closed`.
- **a worker may reach another one**: neither the drop of the worker subnet in the group nor the input policy of the other VM holds. One of them alone would not be noticed here, but `network:check` and the start of each worker check the rules themselves. Measured between two workers on one node.
- **nothing shows whether a worker reaches ...**: the question was not put, so the proof itself is broken: `curl` in the template, or the guest agent.

A new service on the home network that matters belongs in `proof.closed`.

## Proving isolation by hand

Boot a throwaway VM on the VNet with the security group attached (the template build in P2.1 does this for every worker; for a one-off test, `qm set <vmid> --net0 virtio,bridge=<vnet>,firewall=1`, then on the VM's firewall: options `enable 1`, `policy_in DROP`, and a rule `--type group --action <security_group> --enable 1`). From inside it:

- every allowlist address and port connects, and `https://deb.debian.org` answers;
- the LAN's other hosts, every Proxmox node (LAN address and gateway), the operator's machine and the dispatcher's other ports time out;
- the node's IPv6 link-local address on the VNet bridge (`ip -6 addr show dev <vnet>` on the node) times out on 22 and 8006.

Then prove each layer alone: disable the VM's group rule and the LAN opens while the node (IPv4 and IPv6) stays blocked; disable the node's managed DROP as well and the node opens; re-enable only the group and everything is blocked again. Re-enable both and run `check`.

A connection test must tell "connected and idle" from "dropped": `curl telnet://` exits 28 for both. Read `%{time_connect}` (0 means the handshake never completed) or use a tool that reports the handshake.

## Known failure: nftables backend

With `nftables: 1` on a worker node, SDN DHCP stops: the request reaches the bridge and is dropped as invalid conntrack in the firewall's `before-bridge` chain, before any rule runs, so the VM never gets an address. `check` reports the setting and `apply` removes it. Measured on PVE 9.3.1 with proxmox-firewall 1.2.7.

## Known failure: IPv4-only host rules

A host rule matching the worker subnet's IPv4 source does not see IPv6: a worker reached its node's SSH and web UI over the VNet bridge's IPv6 link-local address. The host rules match the VNet interface instead, and the group drops all IPv6.

## Rule created but not enforced

The Proxmox API stores a rule created without `--enable 1` as disabled (a leading `|` in the `.fw` file). It shows in the GUI and the API but is not compiled. `apply` always passes `--enable 1`, and `check` reports a disabled rule. Proxmox also ignores `--pos` on create: a new rule always lands at the top.

## Security groups compile only where used

Proxmox compiles a security group's chain only on a node where a guest uses it, so `check` does not look for the group's compiled chain. A VM's own firewall is what `vmFirewallProblems` checks; the dispatcher runs it before starting each worker, and destroys a clone with any problem instead of starting it (`startWorker`, runbook `stuck-vm.md`).
