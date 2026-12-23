# D9: Dispatcher host

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

Where does the dispatcher run?

## Context

The dispatcher holds the most sensitive credentials in the system (Proxmox, tracker, forge). It needs to be always on and backed up, but not share a container with anything else.

## Decision

A Debian LXC container of its own on a node of the cluster (2 cores, 4 GB RAM, 20 GB disk), because it holds the Proxmox, tracker and forge credentials; in the cluster's daily backup job on a Proxmox Backup Server.

## Consequences

- Its own LXC, so a compromise of another service does not expose its credentials.
- A daily backup with the cluster's other containers.
- Copies of the state alone go to the same backup server every five minutes since 2026-12-12 (P5.16, runbook `state-copies.md`): a nightly backup could cost a day of work. The account there can add and read copies and delete none.

See docs/architecture.md section 2.
