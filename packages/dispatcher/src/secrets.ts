/**
 * The secrets this process holds, so that none of them gets into a log, an
 * event or a ticket (architecture section 6). Whatever reads or makes one keeps
 * it here. The log and the state file take out what is kept, so nobody has to
 * know where an error message gets its text from.
 */

/** Shorter ones would also take ordinary words out, and nobody should use them. */
const MIN_LENGTH = 12;

const known = new Set<string>();

/**
 * What base64 makes of this value in any longer text: the characters that depend
 * on nothing beside it, for each of the three places it can start at.
 */
function inBase64(value: string): string[] {
  const bytes = Buffer.from(value);
  return [0, 1, 2].flatMap((at) => {
    const text = Buffer.concat([Buffer.alloc(at), bytes]).toString("base64");
    const whole = text.slice(Math.ceil((at * 4) / 3), Math.floor(((at + bytes.length) * 4) / 3));
    return [whole, whole.replaceAll("+", "-").replaceAll("/", "_")];
  });
}

/** From now on redact() takes this value out, also as JSON, a URL, a form, base64 or hex writes it. */
export function keepSecret(value: string): string {
  keepOnce(value);
  const hex = Buffer.from(value).toString("hex");
  keep(...inBase64(value), hex, hex.toUpperCase());
  return value;
}

/** The same for one that works once and soon not at all. There are many of them, so only as texts write it. */
export function keepOnce(value: string): string {
  if (value.length < MIN_LENGTH)
    throw new Error(`a secret of fewer than ${MIN_LENGTH} characters is not usable`);
  const inForm = new URLSearchParams({ s: value }).toString().slice(2);
  keep(value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), inForm);
  return value;
}

function keep(...forms: string[]): void {
  for (const form of forms) known.add(form);
  longestFirst = undefined;
}

/** Whether a kept secret is in the text, also when its lines were cut in the middle of one. */
export function holdsSecret(text: string): boolean {
  const joined = text.replace(/\s+/g, "");
  for (const s of known) if (text.includes(s) || joined.includes(s)) return true;
  return false;
}

/** Whether a kept secret is in any text of the data. */
export function dataHoldsSecret(data: unknown): boolean {
  if (typeof data === "string") return holdsSecret(data);
  if (typeof data !== "object" || data === null) return false;
  return Object.entries(data).some(([key, v]) => holdsSecret(key) || dataHoldsSecret(v));
}

/** One may be part of another. */
let longestFirst: string[] | undefined;

/** The text without any kept secret. Goes before a cut, which could leave half of one. */
export function redact(text: string): string {
  longestFirst ??= [...known].sort((a, b) => b.length - a.length);
  let clean = text;
  for (const s of longestFirst) clean = clean.replaceAll(s, "[REDACTED]");
  return clean;
}

/** The data as JSON without any kept secret. Text by text: taken out of the JSON, one could break it. */
export const cleanJson = (data: unknown, indent?: number): string =>
  JSON.stringify(data, (_, v) => (typeof v === "string" ? redact(v) : v), indent);

/**
 * An error that nothing catches ends the process from now on, and is printed
 * without any kept secret: Bun itself would print it as it is. Returns what
 * does that, for the errors that are caught.
 */
export function dieClean(): (e: unknown) => never {
  const die = (e: unknown): never => {
    console.error(redact(Bun.inspect(e)));
    process.exit(1);
  };
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
  return die;
}

/** Reads a secret from its file; throws when it is missing, empty or too short. */
export async function readSecret(path: string): Promise<string> {
  const value = (await Bun.file(path).text()).trim();
  // Anyone can show or sign with an empty one.
  if (!value) throw new Error(`${path} is empty`);
  try {
    return keepSecret(value);
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
}
