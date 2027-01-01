export type FirstLineParts = {
  /** Leading blank lines preserved ahead of the first non-blank line. */
  prefix: string;
  /** The first non-blank line itself (or "" if body is blank). */
  firstLine: string;
  /** Everything from the newline terminating `firstLine` onward, or "". */
  rest: string;
};

export const MAX_ITEM_BODY_LENGTH = 250000;

export function splitFirstLine(body: string): FirstLineParts {
  const match = body.match(/^((?:[ \t]*\r?\n)*)([^\r\n]*)([\s\S]*)$/);
  if (!match) return { prefix: "", firstLine: body, rest: "" };
  return {
    prefix: match[1] ?? "",
    firstLine: match[2] ?? "",
    rest: match[3] ?? "",
  };
}

/**
 * Normalizes text for the single-line sidebar title editor so pasted line
 * breaks never introduce hidden lines into the first-line input.
 */
export function normalizeSingleLine(raw: string): string {
  return raw.replace(/(\r?\n)+/g, " ");
}

/**
 * Reassembles the full item body from pinned `prefix`/`rest` and an edited
 * first line while respecting the item body length limit.
 */
export function joinFirstLine(
  parts: Pick<FirstLineParts, "prefix" | "rest">,
  editedFirstLine: string,
  maxLength = MAX_ITEM_BODY_LENGTH,
): string {
  const clean = normalizeSingleLine(editedFirstLine);
  const available = Math.max(
    0,
    maxLength - parts.prefix.length - parts.rest.length,
  );
  const clamped = clean.length > available ? clean.slice(0, available) : clean;
  return parts.prefix + clamped + parts.rest;
}
