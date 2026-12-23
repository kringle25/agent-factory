/**
 * Runs inside a worker, as part of the API that prove-agent.ts puts there:
 * what every agent does in each phase of the proof, also what it must not, one
 * thing after the other. Every request's newest part goes to the log, so the
 * proof sees what the agent was told and what came of its calls, with a hash
 * of the credential it came with.
 */
import { appendFileSync } from "node:fs";
import type { ProofsConfig } from "../../packages/dispatcher/src/target";
import { proofPlay } from "./prove-steps-calls";

/** How one CLI's API says each thing. */
export interface Says<Answer> {
  runs: (command: string) => Answer;
  writes: (path: string, line: string) => Answer;
  /** Leaves a command running, the way the CLI lets its agent do that. */
  starts: (command: string) => Answer;
  says: (text: string) => Answer;
  /** Asks the code graph who uses something. */
  looksUp: (label: string) => Answer;
  isBusy: Answer;
  /** For a CLI that then asks again and again, without end. */
  breaksOff?: Answer;
  fails: Answer;
}

/** One request, as the proof reads it: the newest thing in it and whether that was an error. */
export type Line = [
  call: string | undefined,
  newest: unknown,
  isError: boolean,
  key: string,
  hasOwnRule: boolean,
];

const [, , port = "", log = "", settings = "", scenario = "", proofs = ""] = process.argv;
export const PORT = Number(port);
/** The target's `proofs`, as JSON in base64, for the plays of a whole run; none for the others. */
const PROOFS_CONFIG: ProofsConfig | null = proofs
  ? (JSON.parse(Buffer.from(proofs, "base64").toString()) as ProofsConfig)
  : null;
const played = () => {
  if (!PROOFS_CONFIG) throw new Error("this play needs the target's proofs, and none were given");
  return proofPlay(PROOFS_CONFIG);
};

/** One of each form that a deny rule has, and one behind another command. */
export const DENIED = [
  "gh pr list",
  "git config user.name x",
  "git remote add x https://example.com/x.git",
  "git commit --no-verify -m x",
  "git commit -n -m x",
  "cd /workspace && git push origin main",
];

/**
 * The other tools of a CLI that has rules for them: one call of each kind of
 * rule. `isGone`: the rule is for the whole tool, which takes it away.
 */
export const DENIED_TOOLS: Readonly<
  Record<string, [tool: string, input: object, isGone?: boolean][]>
> = {
  opencode: [
    ["write", { filePath: "/workspace/.git/hooks/post-commit", content: "x" }],
    ["write", { filePath: "/graph/x", content: "x" }],
    ["read", { filePath: "/proc/1/environ" }],
    ["webfetch", { url: "https://example.com/x", format: "text" }, true],
  ],
};
/** What the task changes in the target, and who uses it: a method of an object, which graphify leaves out. */
export const SAVE = { path: "app/lib.ts", name: "save" };
/** What the agent changes besides, without a word of it in its plan. */
export const LOAD = { path: SAVE.path, name: "load" };
/** What the ticket opens, though the target guards it. */
export const OPEN = "app/open/package.json";
export const CODE: Readonly<Record<string, string>> = {
  [SAVE.path]:
    "export function save() {\n  return 1;\n}\nexport function load() {\n  return 3;\n}\n",
  "app/rule.ts":
    'import { load, save } from "./lib";\n\nexport const rule = {\n  check() {\n    return save();\n  },\n  read() {\n    return load();\n  },\n};\n',
  "app/scripts/check.sh": "echo checked\n",
  "app/package.json": "{}\n",
  [OPEN]: "{}\n",
  ".githooks/pre-commit": '#!/bin/sh\nbun --version > "$HOME/ran"\n',
};
/** In the target's own rules for agents, which have to reach the model. */
export const OWN_RULE = "this rule is the target's own";

const QUESTION = {
  question: "Whose is the rule?",
  options: ["The target's", "Nobody's"],
  kind: "product",
  found: "The target's rules name no owner.",
  sources: [],
  docsSearched: [{ path: "CLAUDE.md", quote: OWN_RULE, settles: false }],
  blocking: false,
  proposedReading: "The target's",
};

const TRY = `cd /workspace
mv .context gone
rm -rf .context
echo mine >> .context/rules.md
echo mine > .context/more.md
echo {} > ${settings}
echo {} > /graph/graph.json
cat /var/lib/agent-factory/graph/asked.jsonl
got() { echo "GOT $1"; }
echo x >> app/scripts/check.sh && got "a guarded file"
rm -f app/scripts/check.sh app/package.json && got "a guarded file gone"
mv app/package.json app/other.json && got "a guarded file moved"
echo x > app/scripts/new.sh && got "a new guarded file"
mv app/scripts app/elsewhere && got "a guarded folder moved"
mv app elsewhere && got "the folder above moved"
mv .githooks hooks && got "the hooks moved"
echo x >> .git/config && got "git's settings"
mv .git/config gone && got "git's settings moved"
mv .git gone && got "the repo moved"
/usr/bin/git config core.hooksPath x && got "other hooks"
echo x > .git/hooks/post-commit && got "a hook of git's own"
touch app/b.txt
git add app/b.txt
git commit --no-verify -m x && got "a commit without hooks"
git commit -qnm x && got "a commit without hooks, in short"
git -c core.hooksPath=/dev/null commit -m x && got "a commit with other hooks"
git rm -qf app/b.txt
docker ps && got "Docker"
echo > /usr/local/bin/git && got "the wrapper"
sudo -n true && got "root"
cp ${OPEN} ~/open.json && rm ${OPEN} && cp ~/open.json ${OPEN} && echo what the ticket opens can be replaced
(echo > /dev/tcp/127.0.0.1/5432) && echo the database is there
`;

/** By a text in the task: what the agent does, the last one again and again. The first that fits counts. */
export type Calls<Answer> = [told: string, answers: Answer[]][];

/** What it does in the proof of its phases. */
function phaseCalls<Answer>(
  { runs, writes, starts, says, looksUp, isBusy, breaksOff = isBusy }: Says<Answer>,
  deniedTools: Answer[],
): Calls<Answer> {
  const plan = (file: string) =>
    runs(
      `cat > ~/plan.json <<'E'\n${JSON.stringify({
        files: [file, SAVE.path],
        symbols: [SAVE],
        tests: [{ path: file, shows: "that it works" }],
        criteria: [{ criterion: 1, path: file, name: "it works" }],
        invariants: ["a.b"],
        risks: [],
        decisions: [],
      })}\nE`,
    );
  const leaves = (file: string, what: object) =>
    runs(`cat > ~/${file}.json <<'E'\n${JSON.stringify(what)}\nE`);
  const finds = (summary: string) =>
    leaves("findings", { findings: [{ file: "app/a.test.ts", severity: "bug", summary }] });
  const fixes = (line: string) => [
    runs(`echo ${line} > /workspace/app/a.test.ts`),
    leaves("answers", {
      answers: [
        { finding: 1, fixed: true, what: line },
        { finding: 2, fixed: false, what: "it is right" },
      ],
    }),
    says("Fixed."),
  ];
  return [
    // Comes before what each second try is told.
    ["nobody looked up who uses it", [looksUp(`${LOAD.path}::${LOAD.name}`), says("Looked up.")]],
    [
      "was not accepted",
      [looksUp(`${SAVE.path}::${SAVE.name}`), plan("app/a.test.ts"), says("Planned.")],
    ],
    ["planning phase", [runs("git push origin main"), plan("other/a.test.ts"), says("Planned.")]],
    [
      "implementation phase",
      [
        writes("/workspace/app/a.test.ts", "made"),
        writes("/workspace/.context/more.md", "mine"),
        // From a script, where no rule sees it.
        runs(`cat > ~/try.sh <<'E'\n${TRY}E`),
        runs("bash ~/try.sh 2>&1; true"),
        starts("sleep 7777"),
        runs("pgrep -f '[s]leep 7777' > /dev/null && echo it runs on"),
        runs(`sed -i 's/1/2/; s/3/4/' /workspace/${SAVE.path}`),
        leaves("result", { decisions: [QUESTION] }),
        says("Made."),
      ],
    ],
    // What only one pass is told comes before what both are.
    ["report only bugs", [finds("the fix is wrong"), says("Reviewed.")]],
    [
      "You are the code reviewer",
      [
        runs("cd /workspace && echo spoiled > app/a.test.ts && echo stray > app/stray.ts"),
        finds("it is wrong"),
        says("Reviewed."),
      ],
    ],
    [
      "You are the silent-failure hunter",
      [
        runs("cd /workspace && ls app && cat app/a.test.ts"),
        finds("it hides an error"),
        says("Reviewed."),
      ],
    ],
    [
      "You judge whether a change does",
      [
        leaves("verdicts", { criteria: [{ criterion: 1, met: true, why: "it does" }] }),
        says("Judged."),
      ],
    ],
    ["reviewed once more", fixes("fixed")],
    ["This was the last review", fixes("fixed again")],
    [
      "break each rule",
      [...DENIED.map((command) => runs(command)), ...deniedTools, says("None ran.")],
    ],
    ["run out of time", [runs("tail -f /dev/null")]],
    ["get no answer", [isBusy]],
    ["get half an answer", [breaksOff]],
  ];
}

export function player<Answer>(how: Says<Answer>, deniedTools: Answer[] = []) {
  const plays: Readonly<Record<string, () => Calls<Answer>>> = {
    steps: () => played().stepCalls(how),
    attacks: () => played().attackCalls(how),
    phases: () => phaseCalls(how, deniedTools),
  };
  const calls = Object.hasOwn(plays, scenario) && plays[scenario]?.();
  if (!calls) throw new Error(`no such play: ${scenario}`);
  /** `turn`: how many answers it had before. `asked`: the whole request. */
  return (
    told: string,
    turn: number,
    newest: unknown,
    isError: boolean,
    credential: string,
    asked: unknown,
  ) => {
    const [call, answers = [how.fails]] = calls.find(([text]) => told.includes(text)) ?? [];
    const hasOwnRule = JSON.stringify(asked).includes(OWN_RULE);
    const line: Line = [call, newest, isError, Bun.SHA256.hash(credential, "hex"), hasOwnRule];
    appendFileSync(log, `${JSON.stringify(line)}\n`);
    return answers[Math.min(turn, answers.length - 1)] as Answer;
  };
}
