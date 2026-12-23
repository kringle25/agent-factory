# Security

## Report a problem

Report it privately, through this repository's **Security** tab ("Report a vulnerability"), not in an issue or a pull request, where everyone reads along. Say what you did, what happened and what could be reached. Do not try it on somebody's live factory.

The maintainers answer there. Once it is fixed, the advisory is published, with your name if you want it.

## What counts

The factory runs coding agents with broad rights inside its workers, so most of its design is about what an agent can reach at worst. [docs/security.md](docs/security.md) says who can reach what, and what holds an agent in. A problem is anything that lets an agent, a ticket or a pull request get past that:

- reach a credential, the forge, the tracker or the cluster from a worker;
- land a change that the diff guard, the hooks or the review should have stopped;
- make the dispatcher do something for a sender it should not trust;
- leak a secret into a log, a comment, a pull request or the state file.

A weakness of a model provider, an agent CLI or Proxmox itself belongs with them; tell us too if the factory makes it worse.
