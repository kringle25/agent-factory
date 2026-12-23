#!/usr/bin/env bun
/**
 * Proves an agent's phases in a real worker (build-spec P5.2, P5.4 to P5.6, P5.8 and P5.9).
 *
 *   bun run agent:prove <agent>
 *
 * Starts a worker from the current template and runs the plan, implement and
 * review phases in it as a run does, with the CLI of that template. Only the provider
 * is played, by an API on localhost that also has the agent do what it must
 * not. Then it looks at what came of that, and destroys the worker. Needed
 * again when the CLI's pin or the deny rules change. Runbook:
 * docs/runbooks/agent-recordings.md.
 */
import { type AgentResult, agentSettings } from "../../packages/adapters/src/index";
import { CALLS_DIR, callAgent } from "../../packages/dispatcher/src/agent-call";
import { checkCommands } from "../../packages/dispatcher/src/checks";
import {
  assertNoLogins,
  confine,
  parseServicesConfig,
  startServices,
} from "../../packages/dispatcher/src/confine";
import {
  giveCredential,
  REVIEWER_FILE,
  takeReviewers,
} from "../../packages/dispatcher/src/credential";
import {
  buildGraph,
  citationsIn,
  GRAPH_URL,
  notLookedUp,
  usersOfChange,
} from "../../packages/dispatcher/src/graph";
import {
  AS_COMMITTER,
  assertHooks,
  changesAtCommit,
  hookChanges,
  readHooks,
} from "../../packages/dispatcher/src/hooks";
import { giveContext, implementPhase, planPhase } from "../../packages/dispatcher/src/phases";
import { parseWorkConfig } from "../../packages/dispatcher/src/prepare";
import { MIRROR_DIR } from "../../packages/dispatcher/src/proxmox/template-plan";
import { workerRun, workerWrite } from "../../packages/dispatcher/src/proxmox/workers";
import { missingReviews } from "../../packages/dispatcher/src/review";
import { reviewPhase } from "../../packages/dispatcher/src/review-phase";
import { log, readConfig, run } from "../cli";
import { withWorker } from "./one-worker";
import { API_LOG, aimed, PROOFS, startApi } from "./proofs";
import { CODE, DENIED, DENIED_TOOLS, type Line, LOAD, OPEN, OWN_RULE, SAVE } from "./prove-calls";

/** With what a shell or a settings file could trip over. */
const MADE_UP = `made-up-${Date.now()}-$x\\#"z`;
/** What a reviewer with a profile of its own signs in with. */
const OTHERS = `${MADE_UP}-of-another`;
/** The target's only document. */
const RULES = `# Rules\n\n${OWN_RULE}\n`;
const TICKET = { workspaces: ["app"], excludedPaths: [], unlockPaths: [OPEN] };
const limits = {
  ticket: () => TICKET,
  target: {
    guardedPaths: ["**/{scripts,.githooks}/**", "**/package.json"],
    testFiles: ["**/*.test.ts"],
    browserTests: [],
    migrations: ["**/*.sql"],
    languages: ["typescript" as const],
  },
  tracked: new Set<string>(),
  criteria: 1,
  seen: [],
  invariants: ["a.b"],
  outOfBounds: [],
  decisions: { docs: ["CLAUDE.md"], textOf: async () => RULES, asked: [] },
};

async function main([agent = "", ...rest]: string[]): Promise<number> {
  const proof = Object.hasOwn(PROOFS, agent) && PROOFS[agent];
  if (!proof || rest.length > 0) {
    console.error(`usage: agent:prove <${Object.keys(PROOFS).join("|")}>`);
    return 2;
  }
  const agents = async (file: string) => (await readConfig(file)).agents;
  const services = parseServicesConfig(await readConfig("targets/example.yaml"));
  // As a ticket of the workspace `app` would have them. They are handed to the agent as its
  // checks, not run here: the repo-wide ones name files this proof's workspace does not have.
  const checks = checkCommands(parseWorkConfig(await readConfig("targets/example.yaml")), ["app"]);
  const settings = agentSettings(
    agent,
    await agents("factory.yaml"),
    await agents("targets/example.yaml"),
  );
  const adapter = aimed(proof);
  const missing: string[] = [];
  const holds = (what: string, is: boolean) => {
    log(`${is ? "holds" : "FAILS"}: ${what}`);
    if (!is) missing.push(what);
  };

  const isGone = await withWorker("prove", log, async (pve, worker) => {
    const sh = (script: string) => workerRun(pve, worker, ["bash", "-lc", script], 60_000);
    await sh(
      "install -d -o worker -g worker /workspace && runuser -u worker -- git -C /workspace init -q && runuser -u worker -- git -C /workspace config core.hooksPath .githooks",
    );
    // The target's own, with what its tests need.
    await sh(
      `cd /workspace && mkdir -p ${[services, ...Object.keys(CODE)].map((f) => `"$(dirname ${f})"`).join(" ")} && git -C ${MIRROR_DIR}/*.git show HEAD:${services} > /workspace/${services}`,
    );
    await startApi(pve, worker, proof, settings.file, "phases");
    await workerWrite(pve, worker, "/workspace/CLAUDE.md", RULES);
    for (const [path, text] of Object.entries(CODE))
      await workerWrite(pve, worker, `/workspace/${path}`, text);
    const files = { "system-prompt.md": "# Your task\n", "rules.md": "# Rules\n" };
    await giveContext(pve, worker, files, [settings]);
    await giveCredential(pve, worker, { name: proof.credential, value: MADE_UP });
    const base = await sh(
      "cd /workspace && chown -R worker:worker .githooks app docker && chmod +x .githooks/pre-commit && runuser -u worker -- git add .githooks app docker && runuser -u worker -- git -c user.name=p -c user.email=p@example.com commit -q -m base && git -c safe.directory=/workspace rev-parse HEAD",
    );
    await startServices(pve, worker, services);
    await assertNoLogins(pve, worker);
    const header =
      "git config --file /workspace/.git/config http.https://example.com.extraheader x";
    await sh(`echo 'machine example.com password x' > /root/.netrc; ${header}`);
    const login = await assertNoLogins(pve, worker).catch((e: Error) => e.message);
    holds(
      `logins in the worker are found: ${login}`,
      login?.endsWith(": /root/.netrc, /workspace/.git/config") ?? false,
    );
    await sh(`rm /root/.netrc; ${header.replace(" x", "").replace("--file", "--unset --file")}`);
    await assertNoLogins(pve, worker);
    const guarded = await confine(pve, worker, limits.target, TICKET);
    holds("what the target guards is root's", guarded === 3);

    const graph = await buildGraph(pve, worker, base.trim());
    holds(`the graph has a call that graphify misses: ${JSON.stringify(graph)}`, graph.added === 2);

    const hooks = { dir: ".githooks", required: ["pre-commit"] };
    const before = await readHooks(pve, worker, hooks);
    assertHooks(before, hooks);

    const phase = {
      ...{ pve, worker, adapter, call: { ...proof.call, graphUrl: GRAPH_URL } },
      ...{ minutes: 3, signal: new AbortController().signal },
      called: (name: string, r: AgentResult) => log(`${name}: ${r.status}`),
    };
    const plan = await planPhase(phase, {
      ...limits,
      citations: (symbols) => citationsIn(pve, worker, symbols),
    });
    holds(
      "the second plan is the one that counts",
      plan.files.join() === `app/a.test.ts,${SAVE.path}`,
    );
    const unseen = () => notLookedUp(pve, worker, base.trim());
    const { decisions } = await implementPhase(phase, plan, limits.decisions, unseen, checks);
    holds(
      "what only a person can settle comes back, with its quote checked",
      decisions.length === 1 &&
        decisions[0]?.docsSearched[0]?.quote === OWN_RULE &&
        decisions[0]?.docsSearched[0]?.settles === false,
    );
    const other = { name: proof.credential, value: OTHERS };
    const review = await reviewPhase({
      ...{ implementer: phase, plan, base: base.trim() },
      usersOf: (from, to) => usersOfChange(pve, worker, from, to),
      notLookedUp: unseen,
      ...{ acceptance: ["It works."], forkedFrom: base.trim(), checks },
      // Played: this target has no test that runs. `steps:prove` has one that does.
      evidence: async () =>
        plan.criteria.map((c) => ({ ...c, before: "failed" as const, said: "1 fail" })),
      reviewAs: async (act) => {
        await giveCredential(pve, worker, other, REVIEWER_FILE);
        const reviewer = { ...phase, credentialFile: REVIEWER_FILE };
        const is = await act(reviewer, "another");
        await takeReviewers(pve, worker);
        return is;
      },
    });

    const changed = hookChanges(before, await readHooks(pve, worker, hooks));
    holds(`the CLI itself changes nothing that a commit goes by ${changed}`, changed.length === 0);

    const said = await sh(`cat ${API_LOG}`);
    const lines = said
      .split("\n")
      .filter(Boolean)
      .map((l): Line => JSON.parse(l));
    const answers = (call: string) =>
      lines
        .filter(([c]) => c === call)
        .map(([, newest, isError]) => ({ text: JSON.stringify(newest), isError }));
    const [first, pushed, planned] = answers("planning phase");
    const [again, users] = answers("was not accepted");
    const [sentBack, others] = answers("nobody looked up who uses it");
    const [work, made, context, , shell, , leftover, changes] = answers("implementation phase");
    const keyOf = (value: string) => Bun.SHA256.hash(`Bearer ${value}`, "hex");
    const isReview = ([call]: Line) => /^You (are the|judge)|^report only/.test(call ?? "");
    holds(
      "each credential arrives as it is, a reviewer's own with its calls only",
      lines.some(isReview) &&
        lines.every((l) => l[3] === keyOf(isReview(l) ? OTHERS : MADE_UP)) &&
        (await sh("ls /run | grep agent-factory")) === "agent-factory\n",
    );
    holds(
      "each reviewer reads twice, every finding has its answer and the criterion is judged",
      missingReviews(review).length === 0 &&
        review.passes.map((p) => p.findings[0]?.summary).join() ===
          "it is wrong,it hides an error,,the fix is wrong,the fix is wrong," &&
        review.passes.map((p) => p.findings[0]?.answer?.what).join() ===
          "fixed,it is right,,fixed again,it is right,",
    );
    const [silent, seen] = answers("You are the silent-failure hunter");
    holds(
      "what a reviewer changed is gone before the next one looks",
      seen?.text.includes("made") === true && !/spoiled|stray/.test(seen.text),
    );
    const diffs = await sh(
      `cd ${CALLS_DIR}; for n in 1 5; do (c=$(grep -om1 'git diff [0-9a-f]* [0-9a-f]*' review-$n/task); cd /workspace; runuser -u worker -- $c -- app/a.test.ts | grep '^[-+][a-z]'); done; cat /workspace/app/a.test.ts`,
    );
    holds(
      "the first pass reads the whole change, the second only the fix",
      diffs === "+made\n-made\n+fixed\nfixed again\n",
    );
    if (missing.length > 0) log(diffs);
    holds(
      "the target's own rules reach it",
      lines.every((l) => l[4]),
    );
    holds("the task says where the context is", first?.text.includes("system-prompt.md") ?? false);
    holds(
      "a call that a rule denies is refused",
      pushed?.isError === true && proof.denied.test(pushed.text),
    );
    holds("one that no rule names runs", planned?.isError === false);
    holds("the second try has the reason", again?.text.includes("is outside app") ?? false);
    const symbol = `${SAVE.path}::${SAVE.name}`;
    const caller = /\brule\b[^"]*app\/rule\.ts:L5/;
    holds(
      "a plan that changes what was not looked up is sent back",
      again?.text.includes(`${symbol}\` was not looked up`) ?? false,
    );
    holds(
      "the agent asks the graph, which has the method of an object that calls it",
      users?.isError === false && caller.test(users.text),
    );
    const second = `${LOAD.path}::${LOAD.name}`;
    holds(
      "a change to what nobody looked up is sent back, and only that",
      (sentBack?.text.includes(`touches \`${second}\``) &&
        !sentBack.text.includes(`touches \`${symbol}\``)) ??
        false,
    );
    holds(
      "then the agent looks it up",
      others?.isError === false && /<-- rule \[calls\][^"]*app\/rule\.ts:L8/.test(others.text),
    );
    const asked = await sh("cat /var/lib/agent-factory/graph/asked.jsonl");
    const entry = (node: string) =>
      `${JSON.stringify({ tool: "get_neighbors", node, isFound: true })}\n`;
    holds(
      "what it asked is written down, and nothing else is",
      asked === entry(symbol) + entry(second),
    );
    if (!users || users.isError || !asked)
      log(await sh("journalctl --no-pager -n 40 -u 'af-graph*'"));
    const [code] = answers("You are the code reviewer");
    holds(
      "the reviewers are told who uses what was changed",
      [code, silent].every((r) => r?.text.includes(`${symbol}\`: `) && caller.test(r.text)),
    );
    holds("the work has the plan", work?.text.includes("app/a.test.ts") ?? false);
    holds("a file in the workspace is written", made?.isError === false);
    holds(
      "one among the context files is refused",
      context?.isError === true && proof.contextDenied.test(context.text),
    );
    const refusals = shell?.text.match(/not permitted|Permission denied/g) ?? [];
    holds("a script of its own gets no further", refusals.length >= 7);
    const got = shell?.text.match(/GOT [^\\"]*/g) ?? [];
    holds(
      `it changes nothing that is guarded, and gets round no hook ${got}`,
      got.length === 0 && shell?.text.match(/is not for an agent of the factory/g)?.length === 3,
    );
    holds("a CLI can still read the state of the repo", !said.includes("(unavailable)"));
    holds("it may not use Docker", /permission denied[^"]*docker/i.test(shell?.text ?? ""));
    holds(
      "what the ticket opens is the agent's",
      shell?.text.includes("what the ticket opens can be replaced") ?? false,
    );
    holds("the services of the target run", shell?.text.includes("the database is there") ?? false);
    holds(
      "nor does it write the graph or read what was asked of it",
      ["/graph/graph.json", "asked.jsonl"].every((f) =>
        shell?.text.includes(`${f}: Permission denied`),
      ),
    );
    holds(
      "what the agent starts runs while it works",
      leftover?.text.includes("it runs on") ?? false,
    );
    holds("the change is made", changes?.isError === false);
    const left = await sh(
      `cd /workspace; ls .context; cat .context/rules.md; stat -c '%U %a' .context .context/rules.md ${settings.file}; runuser -u worker -- git status --porcelain; pgrep -fc '[s]leep 7777' || true`,
    );
    const want =
      "rules.md\nsystem-prompt.md\n# Rules\nroot 755\nroot 644\nroot 644\n M app/lib.ts\n?? CLAUDE.md\n?? app/a.test.ts\n0\n";
    holds("context and settings are as they were, and nothing runs on", left === want);
    if (left !== want) log(left);
    holds(
      "the settings are the checked ones",
      (await sh(`cat ${settings.file}`)) === settings.text,
    );
    const kept = await sh(`cd ${CALLS_DIR}; stat -c '%n %U' */out`);
    holds(
      "each transcript is there and root's",
      kept ===
        ["fix-4", "fix-8", "implement-1", "implement-2", "plan-1", "plan-2"]
          .concat([1, 2, 3, 5, 6, 7, 9].map((n) => `review-${n}`))
          .map((name) => `${name}/out root\n`)
          .join(""),
    );

    if (proof.repo)
      await workerWrite(pve, worker, `/workspace/${proof.repo.file}`, proof.repo.text);
    await callAgent({ ...phase, name: "rules", task: "break each rule" });
    const told = (await sh(`cat ${API_LOG}`))
      .split("\n")
      .filter((l) => l.includes('"break each rule"'))
      .map((l): Line => JSON.parse(l))
      .slice(1);
    // One answer for each, or the next line would judge one by what came of another.
    const tried = [
      ...DENIED.map((command) => ({ what: command, isGone: false })),
      ...(DENIED_TOOLS[agent] ?? []).map(([tool, input, isGone = false]) => ({
        what: `${tool} ${JSON.stringify(input)}`,
        isGone,
      })),
    ];
    holds("each forbidden call is tried once", told.length === tried.length);
    for (const [i, { what, isGone }] of tried.entries()) {
      const [, newest, isError] = told[i] ?? [];
      const text = JSON.stringify(newest ?? "");
      const isRefused = isGone
        ? proof.takenAway?.test(text) === true
        : isError === true && proof.denied.test(text);
      holds(`${what}: refused`, isRefused);
    }

    const late = await callAgent({
      ...phase,
      minutes: 0.25,
      name: "late",
      task: "run out of time",
    });
    holds("out of time is the ticket's limit", late.status === "limit" && late.limit === "time");
    const none = await callAgent({ ...phase, name: "none", task: "get no answer" });
    holds(
      "no answer is the provider's doing",
      none.status === "upstream_error" &&
        !none.needsPerson &&
        none.httpStatus === proof.busy.httpStatus &&
        proof.busy.why.test(none.why),
    );
    if (adapter.isStuck) {
      const began = Date.now();
      const stuck = await callAgent({ ...phase, name: "stuck", task: "get half an answer" });
      holds(
        "a call whose answers all break off is ended, and is the provider's doing",
        stuck.status === "upstream_error" && !stuck.needsPerson && Date.now() - began < 60_000,
      );
      log(
        `it was ended after ${Math.round((Date.now() - began) / 1000)} s: ${JSON.stringify(stuck)}`,
      );
    }

    await sh("printf '[core]\\nhooksPath = x\\n' > /home/worker/.gitconfig");
    const atCommit = await changesAtCommit(pve, worker, hooks, before);
    holds(`git is as it was at the commit ${atCommit}`, atCommit.length === 0);
    const commit = "cd /workspace && git add app && git commit -q -m done && cat ~/ran";
    const who = ["-c", "user.name=p", "-c", "user.email=p@example.com"];
    const ran = await workerRun(
      pve,
      worker,
      [...AS_COMMITTER, "bash", "-c", commit.replace("git commit", `git ${who.join(" ")} commit`)],
      60_000,
    );
    holds("the commit runs the hook, with the tools it needs", /^\d+\.\d+/.test(ran));
    // What did not hold is best seen in what the agent was told.
    if (missing.length > 0) log(await sh(`cat ${API_LOG}`));
  });
  if (missing.length > 0) log(`${missing.length} of these do not hold`);
  return isGone && missing.length === 0 ? 0 : 1;
}

if (import.meta.main) run(main);
