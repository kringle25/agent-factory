# Endpoints

What the dispatcher answers over HTTP. Three servers, each on a port of its own, because each is open to somebody else. The one for the files of a run comes up with the loop that takes tickets (`dispatcher.loop.enabled`). A live proof starts one of its own, on another port. The ports are in `config/factory.yaml`.

A refusal tells the caller as little as it can. The dispatcher's log says why, in one line for each request ([what the lines mean](../runbooks/dispatcher-host.md)).

## Webhooks

`dispatcher.webhooks.port`, plain HTTP. Open to the local network, where the forge is. A hosted tracker sends from the internet, so put its path, and no other one, behind a reverse proxy that is open there. A body is at most 5 MB.

| Endpoint                 | For                                                                                                                    | Needs                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `POST /webhooks/forge`   | The forge says that a pull request or a CI run has changed                                                             | Its signature over the body                                                      |
| `POST /webhooks/tracker` | The tracker says that a ticket has changed. Not served before `dispatcher.webhooks.tracker` is configured              | Its signature over the body, and a time in it that is at most a minute from ours |
| `GET /health`            | Whoever watches: does the dispatcher work, and would a person be [told](../runbooks/alerts.md) if something is wrong?  | Nothing, and it holds no secret                                                  |
| `GET /proofs`            | Whoever watches: do the last [live proofs](../runbooks/live-proofs.md) hold?                                           | Nothing, and it holds no secret                                                  |
| `GET /release`           | Whoever watches: which release is live, and does this host [keep up with main](../runbooks/dispatcher-host.md#deploy)? | Nothing, and it holds no secret                                                  |

A webhook is only a hint. The dispatcher keeps what it is about and reads the ticket or the pull request itself before it does anything.

| Webhook answer         | When                                                          |
| ---------------------- | ------------------------------------------------------------- |
| 200 `received`         | Kept                                                          |
| 200 `already received` | The same delivery once more                                   |
| 200 `ignored`          | The factory's own change, or nothing it has a use for         |
| 400                    | Signed and not readable, or it broke off                      |
| 401                    | The signature or the time is wrong                            |
| 404, 405               | Nothing there, or a sender that is not configured; not a POST |
| 413                    | Over 5 MB                                                     |
| 500                    | Could not be kept. The sender may send it again               |

`GET /health` answers 200 with `{"problem": null}`, and 503 with what is wrong: the last alert did not get through, what was told cannot be saved, nothing has looked for troubles for 15 minutes, or the loop that works on tickets has not ended a turn for as long. Every other trouble is an alert and not told here, so this is 200 while one lasts.

`GET /proofs` answers 200 when they hold and 503 when they do not, with the same fields:

```json
{
  "holds": false,
  "problem": "these do not hold: steps codex",
  "release": "1797109707-342d71963aba",
  "ended": "2026-12-12T13:20:11.000Z",
  "going": null,
  "waiting": null
}
```

`going` is `{"release", "until"}` while proofs are running. The last ones count until then. `waiting` is the same while proofs wait for their turn, behind a play of the benchmark for example: until then the last ones count although they are of another release. It can stay for up to five minutes after they stopped waiting.

`GET /release` answers 503 when somebody has to do something, also when nothing has looked for a newer commit for 45 minutes. Otherwise it is 200, also while a newer commit waits:

```json
{
  "release": "1797109707-342d71963aba",
  "problem": null,
  "waiting": "runs: ENG-1 is being worked on",
  "commit": "d320a2c8cc13cb24f2262eeb6fbc52f3f43c3faa"
}
```

`commit` is the one that `waiting` or `problem` is about. It is `null` when the live one is the newest.

## Operator

`dispatcher.operator.port`, plain HTTP on `127.0.0.1` of the dispatcher's host and nowhere else. Every request needs `Authorization: Bearer <operator.token>`. Use the commands, not curl: `bun run dispatcher:status`, `dispatcher:pause` and `dispatcher:resume` ([runbook](../runbooks/pause-and-resume.md)).

| Endpoint             | Body                                                                                                  | Answer                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET /status`        | None                                                                                                  | What is going on: the fields are in the [runbook](../runbooks/pause-and-resume.md#status)                          |
| `POST /pause`        | `{"reason": "..."}`, up to 500 characters                                                             | `paused`: everything that holds back new work now                                                                  |
| `POST /resume`       | None, `{"profile": "<credential profile>"}`, `{"class": "<ticket class>"}` or `{"pause": "red-main"}` | `resumed`: whether there was such a pause; without a profile or class also `paused`, what still holds back         |
| `POST /deploy/begin` | None                                                                                                  | For what deploys on the host. No new run from now on; `going`: the tickets with a run that has not ended; `paused` |
| `POST /deploy/end`   | None                                                                                                  | Takes that back: `resumed`, `paused`                                                                               |

| Answer   | When                                                     |
| -------- | -------------------------------------------------------- |
| 400      | The body is not what the endpoint takes                  |
| 401      | The token is missing or wrong                            |
| 404, 405 | No such endpoint or credential profile; the wrong method |
| 500      | It failed; the body says with what                       |

## Files of a run

`dispatcher.upload.port`, HTTPS with a certificate that only the workers trust. The only thing that a worker can reach on the dispatcher. Each request needs `Authorization: Bearer <token>`, with a token for that one file of that one run. The first request that shows it for that file uses it up, also one that then fails.

| Endpoint                     | What                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| `GET /runs/<run>/source`     | The worker gets the commits of the target that its template lacks                           |
| `PUT /runs/<run>/bundle`     | The worker hands back its branch, as a git bundle                                           |
| `PUT /runs/<run>/transcript` | The worker hands back what its agents were told and printed                                 |
| `PUT /runs/<run>/recordings` | The worker hands back what its browsers recorded, one after the other                       |
| `PUT /runs/<run>/graph`      | The worker hands over the code graph it built, gzipped, kept for the next run at its commit |
| `GET /runs/<run>/graph-in`   | The worker gets the code graph kept from an earlier run at its commit                       |

| Answer        | When                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 200           | The source follows                                                                                                             |
| 201           | Kept, with its size and SHA-256                                                                                                |
| 400, 404, 405 | Not an address at all; not the address of a file of a run; the wrong method                                                    |
| 401           | The token is missing, wrong, used, too old or for another file, for which it stays good                                        |
| 409           | That file is there already, and the first one stays                                                                            |
| 413           | Larger than `dispatcher.upload.max_mb` allows; recordings, than 128 MiB                                                        |
| 500           | It broke off, took too long, was empty, or the disk is too full, and nothing of it is kept; or there is no source for that run |
