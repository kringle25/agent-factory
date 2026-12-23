/**
 * Which statements of a new migration are safe on a database that the old and
 * the new code both use (architecture section 8.1): expand, never contract.
 *
 * The statements are read by Postgres's own parser. The list says what is
 * allowed, so a kind of statement that nobody thought of is refused.
 */
import { loadModule, parseSync } from "libpg-query";

type Tree = Record<string, unknown>;
interface Relation {
  schemaname?: string;
  relname?: string;
  relpersistence?: string;
}

/** A statement that is not allowed: where it starts and why. */
export interface Unsafe {
  line: number;
  what: string;
}
/** What this change makes itself, so that no running code can use it yet. */
interface Own {
  tables: Set<string>;
  types: Set<string>;
}

const nameOf = (r: Relation | undefined): string =>
  `${r?.schemaname ?? "public"}.${r?.relname ?? ""}`;
const textOf = (name: unknown): string =>
  ((name ?? []) as { String: { sval: string } }[]).map((part) => part.String.sval).join(".");

/** Settings that only bound how long a migration waits, as long as they do bound it. */
const TIMEOUTS = /^(?:lock_timeout|statement_timeout|idle_in_transaction_session_timeout)$/;
function refuseSetting(s: Tree): string | null {
  const [arg] = (s.args ?? []) as { A_Const?: Tree }[];
  const { ival, sval } = (arg?.A_Const ?? {}) as { ival?: { ival?: number }; sval?: Tree };
  const bounds = (ival?.ival ?? 0) > 0 || /^[1-9]\d*\s*(?:ms|s|min)?$/.test(String(sval?.sval));
  return TIMEOUTS.test(String(s.name)) && bounds ? null : `sets ${s.name}`;
}

/** Why a statement is not allowed, or null. */
function refuse(kind: string, s: Tree, own: Own): string | null {
  const isOwn = own.tables.has(nameOf(s.relation as Relation));
  switch (kind) {
    case "CommentStmt":
    case "CreateEnumStmt":
      return null;
    case "CreateStmt":
      return s.inhRelations ? "makes a table that is part of another one" : null;
    case "IndexStmt":
      if (isOwn) return null;
      // Rows that the running code writes may break it, or may already have.
      if (s.unique) return `makes values unique in a table that is in use (${s.idxname ?? ""})`;
      return (s.indexParams as { IndexElem: Tree }[]).some((p) => p.IndexElem.expr) ||
        (s.whereClause && !isPlain(s.whereClause))
        ? `works out a value for every row of a table that is in use (${s.idxname ?? ""})`
        : null;
    case "VariableSetStmt":
      return refuseSetting(s);
    case "AlterTableStmt": {
      if (s.objtype !== "OBJECT_TABLE") return `alters ${s.objtype}`;
      for (const { AlterTableCmd: c } of (s.cmds ?? []) as { AlterTableCmd: Tree }[]) {
        const why = isOwn ? refuseTie(c) : refuseChange(c, own);
        if (why) return why;
      }
      return null;
    }
    default:
      return `${kind.replace(/Stmt$/, "")} is not one of the statements a migration may have`;
  }
}

/** A new table may become anything, as long as it stays by itself. */
const refuseTie = (cmd: Tree): string | null =>
  /^AT_(?:AttachPartition|AddInherit)$/.test(String(cmd.subtype))
    ? "ties a new table to one that is in use"
    : null;

/** A condition on columns as they are. One that works something out can fail for a new row. */
function isPlain(node: unknown): boolean {
  const [[kind, v]] = Object.entries(node as Record<string, Tree>) as [[string, Tree]];
  const isValue = (side: unknown): boolean => {
    const sides = (side as { List?: { items: unknown[] } }).List?.items ?? [side];
    return sides.every((x) => "ColumnRef" in (x as Tree) || isFixed(x));
  };
  if (kind === "ColumnRef") return true;
  if (kind === "BoolExpr") return (v.args as unknown[]).every(isPlain);
  if (kind === "NullTest" || kind === "BooleanTest") return isPlain(v.arg);
  return (
    kind === "A_Expr" &&
    /^AEXPR_(?:OP|IN)$/.test(String(v.kind)) &&
    /^(?:=|<>|<|>|<=|>=)$/.test(textOf(v.name)) &&
    [v.lexpr, v.rexpr].every((side) => side && isValue(side))
  );
}

const isNull = (value: unknown): boolean => {
  const { TypeCast, A_Const } = value as { TypeCast?: Tree; A_Const?: Tree };
  return TypeCast ? isNull(TypeCast.arg) : A_Const?.isnull === true;
};

/** One value for all rows, so that adding the column does not rewrite the table. */
function isFixed(value: unknown): boolean {
  const [[kind, v]] = Object.entries(value as Record<string, Tree>) as [[string, Tree]];
  if (kind === "TypeCast") return isFixed(v.arg);
  if (kind === "A_ArrayExpr") return ((v.elements ?? []) as unknown[]).every(isFixed);
  if (kind === "FuncCall") return textOf(v.funcname) === "now";
  return kind === "A_Const" || kind === "SQLValueFunction";
}

/** One with another name may be `serial`, or have a check of its own. */
const TYPES = new Set(
  "text uuid json jsonb date timestamptz timetz bytea inet cidr citext int2 int4 int8 float4 float8".split(
    " ",
  ),
);

/** Why a column may not be added to a table that is in use, or null. */
function refuseColumn(column: Tree, own: Own): string | null {
  const type = textOf((column.typeName as Tree | undefined)?.names);
  if (!type.startsWith("pg_catalog.") && !TYPES.has(type) && !own.types.has(type))
    return `adds a column of the type ${type}`;
  let needed = false;
  let filled = false;
  for (const { Constraint: c } of (column.constraints ?? []) as { Constraint: Tree }[]) {
    if (c.contype === "CONSTR_NULL") continue;
    if (c.contype === "CONSTR_NOTNULL") needed = true;
    else if (c.contype !== "CONSTR_DEFAULT")
      return "adds a column with a constraint that is checked at once";
    else if (!isFixed(c.raw_expr)) return "adds a column with a default that is worked out per row";
    else filled = !isNull(c.raw_expr);
  }
  return needed && !filled ? "adds a column that has to have a value" : null;
}

function refuseChange(cmd: Tree, own: Own): string | null {
  const def = (cmd.def ?? {}) as { ColumnDef?: Tree; Constraint?: Tree };
  switch (cmd.subtype) {
    case "AT_AddColumn": {
      const why = refuseColumn(def.ColumnDef ?? {}, own);
      return why && `${why} (${def.ColumnDef?.colname})`;
    }
    case "AT_AddConstraint":
      return def.Constraint?.skip_validation
        ? null
        : `adds a constraint without NOT VALID (${def.Constraint?.conname ?? "no name"})`;
    case "AT_ValidateConstraint":
      return null;
    default:
      return `${String(cmd.subtype).replace(/^AT_/, "")} is not one of the changes a migration may make`;
  }
}

/**
 * Migration tools cut a file at this mark wherever it stands, also in what
 * Postgres would read as a comment. So each piece is read by itself.
 */
const CUT = "--> statement-breakpoint";

interface Statement {
  kind: string;
  tree: Tree;
  line: number;
}
/** Throws when a piece cannot be read. */
function statements(text: string): Statement[] {
  let line = 1;
  return text.split(CUT).flatMap((piece) => {
    const start = line;
    line += piece.split("\n").length - 1;
    const { stmts = [] } = parseSync(piece) as unknown as {
      stmts?: { stmt: Record<string, Tree>; stmt_location?: number }[];
    };
    const bytes = new TextEncoder().encode(piece);
    return stmts.map(({ stmt, stmt_location = 0 }) => {
      const [kind, tree] = Object.entries(stmt)[0] as [string, Tree];
      // The location counts bytes, and starts with the blanks and comments before it.
      const before = new TextDecoder().decode(bytes.subarray(0, stmt_location));
      const rest = piece.slice(before.length);
      const blank = /^(?:\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/.exec(rest)?.[0] ?? "";
      return { kind, tree, line: start + (before + blank).split("\n").length - 1 };
    });
  });
}

/** Every statement that is not allowed, per file. `runs`: whether it is a new migration. */
export async function unsafeSql(
  files: { path: string; text: string; runs: boolean }[],
): Promise<Map<string, Unsafe[]>> {
  await loadModule();
  const found = new Map<string, Unsafe[]>();
  const own: Own = { tables: new Set(), types: new Set() };
  // In the order they are applied: a table made in one is new in the next as well.
  for (const { path, text, runs } of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const bad: Unsafe[] = [];
    found.set(path, bad);
    let all: Statement[];
    try {
      all = statements(text);
    } catch (e) {
      bad.push({ line: 1, what: `cannot be read as SQL: ${(e as Error).message}` });
      continue;
    }
    for (const { kind, tree, line } of all) {
      const what = refuse(kind, tree, own);
      if (what) bad.push({ line, what });
      if (!runs) continue;
      if (kind === "CreateEnumStmt") own.types.add(textOf(tree.typeName));
      // `IF NOT EXISTS` may find an old table, and a temporary one only hides it.
      const table = tree.relation as Relation | undefined;
      if (kind === "CreateStmt" && !tree.if_not_exists && table?.relpersistence !== "t")
        own.tables.add(nameOf(table));
    }
  }
  return found;
}
