# D4: Network isolation

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

How are workers kept off the rest of the network without changing the physical network, while they still reach the internet?

## Context

Worker VMs run agents with broad permissions, so they must not reach the home network. Changing the physical network (VLANs, switch config) was ruled out, and agents still need the internet for packages and model APIs.

## Decision

Software-defined only: Proxmox SDN Simple zone, VNet `agents` 10.99.0.0/24 on each worker node, SNAT to the internet, SDN DHCP (dnsmasq), VNet firewall drops private ranges except forge (443, 2222), the package cache, internal DNS and the dispatcher upload port. Dispatcher drives VMs via guest-agent exec (no inbound path); VM hands back bundle and transcript by one-time HTTPS upload. Replaces the per-run SSH design.

## Consequences

- No inbound path to a VM exists, so the dispatcher drives it through the guest agent and receives results by a one-time upload.
- The per-run SSH design is dropped.
- Each worker node carries the VNet; the firewall allowlist is the only LAN reach.
- Enforcement (2026-12-12, build P2.3b): the allowlist is a cluster security group on each worker VM plus a host input rule on each worker node, on the iptables firewall, rather than the VNet firewall named above. The VNet firewall needs the nftables backend, which dropped SDN DHCP as invalid conntrack before any rule ran. The design is unchanged: software-defined, Proxmox only, same allowlist; the blocked set adds the carrier-grade NAT (100.64.0.0/10) and link-local ranges and all IPv6, and the host rule matches the VNet interface so IPv6 link-local cannot reach the node. Evidence: docs/architecture.md section 15.
- Narrower since 2026-12-13 (build P6.8): workers no longer reach the forge or its cache. They get the repo from the dispatcher. A forge's address is often a reverse proxy in front of other internal sites, so reaching it would reach those too. Only the VM that a template is built in still reaches it. The network's own public address is blocked as well, since a router may lead it back to that proxy.

See docs/architecture.md section 15.
