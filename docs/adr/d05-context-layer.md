# D5: The context layer

- Status: Locked
- Date: 2026-12-11
- Decided by: the maintainers

## Question

What do agents follow from one run to the next, and how does the factory remember what it learned?

## Context

Every run starts in a fresh VM with a fresh agent. Without something carried from run to run, each agent works by its own lights, and a mistake the factory has seen is made again. What agents are told also reaches every pull request they write, so it must hold nothing secret, and nothing an agent wrote may become another agent's instruction without a person reading it.

## Decision

A context layer in this repo, `config/context/`, of plain Markdown files kept in git: rules, which `context.yaml` gives to every agent or to a ticket class, and memory notes, each for every class or for some. The factory and people propose notes into `memory/inbox/`; only a note a person accepts reaches an agent. `bun run dispatcher:context` builds one bundle of it, scanned for secrets, and sends it to the dispatcher only with the hash of the bundle a person read. A worker gets the rules and notes of its ticket's class.

## Consequences

- Agents act alike from run to run, and what the factory learned is reviewed like code.
- New rules go live only once the benchmark has seen agents do no worse with them.
- A line that looks like a secret stops the bundle; anything else in it reaches every agent, so the bundle is read before it is sent.
- The target repo's own rules stay in its clone and are read there.

See docs/architecture.md section 7.
