/** What a throw says, whatever was thrown. */
export const textOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The same error with other words: its class says what becomes of the run. Its
 * message is defined anew and not written to, for that of a call that timed out
 * or was aborted (a DOMException) can only be read, and writing to it throws.
 */
export function saying(e: unknown, message: string): Error {
  if (!(e instanceof Error)) return new Error(message);
  return Object.defineProperty(e, "message", { value: message, configurable: true });
}
