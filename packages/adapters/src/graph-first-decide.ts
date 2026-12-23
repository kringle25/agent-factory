/**
 * The rule of the graph-first hook (graph-first.ts), alone in its file: the hook
 * is this file's source, transpiled, so it may use nothing from outside itself,
 * and its text is the same in every process (a function's toString is not: a
 * coverage run instruments it).
 */
/** The hook's answer: null lets the call through, else why it was refused. */
export function decide(tool: string, input: Record<string, unknown>, asked: string): string | null {
  const NAME = /^[A-Za-z_$][\w$]{3,}$/;
  // A name in the code, not a word: camelCase or PascalCase, or a CONSTANT_LIKE_THIS. Not
  // TODO or JSON, nor a column like user_id, which the graph does not hold.
  const isName = (s: string) =>
    NAME.test(s) &&
    ((/[a-z]/.test(s) && /.[A-Z]/.test(s)) || /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(s));
  const OPEN =
    /\.(json|md|mdx|log|txt|ya?ml|css|html|snap|lock|sql)$|(^|\/)(locales|docs|tmp)(\/|$)/;
  const inSource = (path: string) => {
    if (path.startsWith("/") && !path.startsWith("/workspace")) return false;
    const p = path
      .replace(/^\/workspace\/?/, "")
      .split("/")
      .reduce<string[]>((at, part) => {
        if (part === "..") at.pop();
        else if (part !== "." && part !== "") at.push(part);
        return at;
      }, [])
      .join("/");
    if (OPEN.test(p)) return false;
    return p === "" || /^(apps|packages)(\/|$)/.test(p);
  };
  const namesIn = (pattern: string) =>
    pattern
      .split(/\\\||\|/)
      .map((alt) => alt.replace(/^\^|\$$|\\b|\\<|\\>/g, ""))
      .filter(isName);
  const isOpenGlob = (glob: string) =>
    OPEN.test(glob.replace(/[*?]+/g, "x").replace(/\{[^}]*\}/, "x"));

  const searches: { patterns: string[]; paths: string[] }[] = [];
  if (tool === "Grep") {
    const pattern = typeof input.pattern === "string" ? input.pattern : "";
    const glob = typeof input.glob === "string" ? input.glob : "";
    const path = typeof input.path === "string" ? input.path : ".";
    if (!glob || !isOpenGlob(glob)) searches.push({ patterns: [pattern], paths: [path] });
  }
  if (tool === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    // The words of each command as the shell reads them, quotes kept together: a bar in quotes
    // is part of a pattern, not a pipe. Each knows whether it reads a pipe.
    const commands: { words: string[]; piped: boolean }[] = [];
    let current: string[] = [];
    let word: string | null = null;
    let quote = "";
    let piped = false;
    const end = (next: boolean) => {
      if (word !== null) current.push(word);
      if (current.length > 0) commands.push({ words: current, piped });
      word = null;
      current = [];
      piped = next;
    };
    for (let i = 0; i < command.length; i++) {
      const c = command[i] as string;
      if (quote === "'") {
        if (c === "'") quote = "";
        else word += c;
      } else if (quote === '"') {
        if (c === '"') quote = "";
        else if (c === "\\" && /["\\$`]/.test(command[i + 1] ?? ""))
          word = (word ?? "") + (command[++i] ?? "");
        else word += c;
      } else if (c === "'" || c === '"') {
        quote = c;
        word ??= "";
      } else if (c === "\\") word = (word ?? "") + (command[++i] ?? "");
      else if (c === "|" && command[i + 1] !== "|") end(true);
      else if (c === ";" || c === "\n" || c === "&" || c === "|" || c === "(" || c === ")") {
        if (command[i + 1] === c) i++;
        end(false);
      } else if (/\s/.test(c)) {
        if (word !== null) current.push(word);
        word = null;
      } else word = (word ?? "") + c;
    }
    end(false);
    let cwd = "/workspace";
    const at = (p: string) => (p.startsWith("/") ? p : `${cwd}/${p}`);
    for (const { words: all, piped } of commands) {
      const words = [...all];
      if (words[0] === "cd") {
        cwd = words[1] ? at(words[1]) : "/workspace";
        continue;
      }
      // What only runs the command after it: env and its settings, a time limit, xargs.
      for (;;) {
        const w = words[0] ?? "";
        if (/^\w+=/.test(w) || ["env", "command", "nice", "nohup", "xargs"].includes(w))
          words.shift();
        else if (w === "timeout") words.splice(0, 2);
        else if (
          /^-/.test(w) &&
          words.length > 1 &&
          ["xargs", "timeout", "nice"].includes(all[0] ?? "")
        )
          words.shift();
        else break;
      }
      const [head = "", ...rest] = words;
      if (head === "git" && rest[0] === "-C") rest.splice(0, 2);
      const isGitGrep = head === "git" && rest[0] === "grep";
      const name = head.split("/").at(-1) ?? "";
      if (!isGitGrep && !["grep", "egrep", "rg"].includes(name)) continue;
      const args = isGitGrep ? rest.slice(1) : rest;
      const patterns: string[] = [];
      const paths: string[] = [];
      const globs: string[] = [];
      let recursive = isGitGrep;
      const VALUE =
        name === "rg"
          ? /^-[ABCmgtTfjMrE]$|^--(glob|iglob|type|type-not|max-count|context|file|max-depth|sort|sortr|replace|max-filesize|ignore-file|encoding|threads)$/
          : /^-[ABCmf]$|^--(max-count|context|file|exclude-dir)$/;
      for (let i = 0; i < args.length; i++) {
        const a = args[i] ?? "";
        if (a === "-e" || a === "--regexp") patterns.push(args[++i] ?? "");
        else if (a.startsWith("--regexp=")) patterns.push(a.slice(9));
        else if (a === "-g" || a === "--glob" || a === "--iglob") globs.push(args[++i] ?? "");
        else if (/^--(include|glob|iglob)=/.test(a)) globs.push(a.slice(a.indexOf("=") + 1));
        else if (VALUE.test(a)) i++;
        else if (a.startsWith("-")) recursive ||= /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive";
        else if (patterns.length === 0) patterns.push(a);
        else paths.push(a);
      }
      // With no file, grep and a piped rg read what another command printed.
      if (paths.length === 0 && (name === "rg" ? piped : !recursive)) continue;
      // Kept to files the graph does not hold.
      if (globs.length > 0 && globs.every(isOpenGlob)) continue;
      searches.push({ patterns, paths: (paths.length > 0 ? paths : ["."]).map(at) });
    }
  }
  const missing = new Set<string>();
  const wasAsked = (n: string) =>
    new RegExp(`(^|[^\\w$])${n.replace(/\$/g, "\\$")}($|[^\\w$])`).test(asked);
  for (const { patterns, paths } of searches)
    if (paths.some(inSource))
      for (const n of patterns.flatMap(namesIn)) if (!wasAsked(n)) missing.add(n);
  if (missing.size === 0) return null;
  const names = [...missing].join(", ");
  return `Find code by the graph first: ask the MCP server \`graph\` about ${names} (\`get_neighbors\` with a label such as \`apps/web/src/a.ts::${[...missing][0]}\` for who uses it, or \`query_graph\` with a question that names it). A search for a name it has been asked about is let through. Text, words, logs, locale files and docs are open to grep as they are.`;
}
