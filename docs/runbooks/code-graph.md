# Code graph

Every run builds a graph of the target's code in its own worker, at its base commit, and the agent asks it who uses what (D14, architecture section 4, step 6a). Nothing of it stays when the worker goes.

## Measure it

When the pin of graphify or of `oxc_parser` in `config/factory.yaml` has moved, or `packages/code-graph` has changed. On the dispatcher host, from the release that has the change, with a template built from it (`vm-template.md`):

```bash
cd /opt/agent-factory
runuser -u dispatcher -- bun run graph:prove
```

It starts one worker, builds the graph of the commit the template was made of, and prints how long that took, what the servers need and how many of the calls that the repo's text shows are in the graph. It also asks for the function with the most callers, whose answer graphify cuts short, and reads in the log that this counted as a lookup. It ends with code 0 when at least 95 % of the calls are in the graph and that lookup counted. On 2026-12-12, for the target with its 10,245 files: built and served in 372 s and in 491 s, 33,284 calls added to what graphify found, 99.04 % of 40,004 calls in it, 0.8 GB of memory for the server.

`oxc_parser` and the version in `packages/code-graph/package.json` are the same; the test "a worker has the parser that it is tested with" says so when they are not.

That each CLI reaches the server is part of `agent:prove` (`agent-recordings.md`).

## A run failed while its graph was built

| Error                                                            | Cause and fix                                                                                                                                                                                                  |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Cannot find package 'oxc-parser'`                               | The template is older than the pin. Rebuild it (`vm-template.md`).                                                                                                                                             |
| `the code graph lacks too much of the repo`                      | It is empty, or more than a tenth of the scripts are missing or cut short. What graphify printed and the names follow in the same error.                                                                       |
| `the graph's server does not answer`                             | The last lines of both units follow. Out of memory is the likely cause in a repo much larger than the target: the server keeps the whole graph (`workers.run` in `config/factory.yaml` has the worker's size). |
| `the code graph did not answer when an agent asked for <symbol>` | The server failed or took more than a minute during the agent's lookup, and the agent did not get its answer later. `journalctl -u af-graph-log` in the worker has each failure. The plan is not at fault.     |
| A time limit of 20 minutes                                       | The same, or a node that is busy. A build of the target takes six to eight.                                                                                                                                    |

A file that is no valid code does not fail the run: `buildGraph` gives back its name in `unread`, and calls in it can be missing. The same goes for the second `package.json` with one name: what is imported by that name is left out. A function that another calls as a member of something (`x.run()`) has that caller only when graphify knows what `x` is.
