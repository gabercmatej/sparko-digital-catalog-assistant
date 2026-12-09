/**
 * Shared defusing of client-supplied chat history (S8). History is never trusted: whatever the client calls
 * "assistant" is an unverified quote, and no quoted text may start a forged turn, a fake context header or a fake
 * hint line. Plain string handling, no regular expressions. Core keeps its original label list; the legacy V1/V2
 * prompts use the extended one.
 */

/** Speaker labels of the S7 core quoted history (unchanged behaviour). */
export const CORE_ROLE_LABELS: readonly string[] = ["uporabnik", "pomočnik", "pomocnik", "asistent", "assistant", "user", "system", "sistem", "human"];

/** Core labels plus the labels of the legacy prompt structure and other role-like words. */
export const EXTENDED_ROLE_LABELS: readonly string[] = [
  ...CORE_ROLE_LABELS,
  "sparko", "šparko", "prejšnji odgovor", "prejsnji odgovor", "uporabnik je napisal", "namigi", "namigi za to sporočilo", "namigi za to sporocilo", "kontekst",
  "navodilo", "navodila", "instructions", "developer", "razvijalec", "tool", "orodje",
];

function isLetter(c: string | undefined): boolean {
  return !!c && c.toLowerCase() !== c.toUpperCase();
}

/** Line breaks of every kind (incl. U+2028/U+2029) become spaces. */
export function flattenLine(text: string): string {
  return text.split("\r").join(" ").split("\n").join(" ").split("\u2028").join(" ").split("\u2029").join(" ");
}

/** Normalise every kind of line break to "\n" (keeps the line structure of a multi-line quote). */
export function normalizeBreaks(text: string): string {
  return text.split("\r\n").join("\n").split("\r").join("\n").split("\u2028").join("\n").split("\u2029").join("\n");
}

/**
 * A role label followed by ":" anywhere in a single line loses the colon ("Pomočnik (preverjeno):" →
 * "Pomočnik (preverjeno) –"); one parenthesised qualifier of up to 30 chars is skipped. The input must not contain
 * line breaks (use defuseLabelsMultiline for that).
 */
export function defuseLabels(line: string, labels: readonly string[] = CORE_ROLE_LABELS): string {
  const out = line.split("");
  // UTF-16 units on both sides, so an index into `lower` is the same index into `out`.
  const lower = out.map((c) => (c.toLowerCase().length === 1 ? c.toLowerCase() : c)).join("");
  let i = lower.indexOf(":");
  while (i >= 0) {
    let j = i - 1;
    while (j >= 0 && lower[j] === " ") j--;
    if (lower[j] === ")") {
      const open = lower.lastIndexOf("(", j);
      if (open >= 0 && j - open <= 30) j = open - 1;
      while (j >= 0 && lower[j] === " ") j--;
    }
    const head = lower.slice(0, j + 1);
    if (labels.some((r) => head.endsWith(r) && (head.length === r.length || !isLetter(head[head.length - r.length - 1])))) out[i] = " –";
    i = lower.indexOf(":", i + 1);
  }
  return out.join("");
}

/** Defuse labels on every line of a multi-line text and keep its newlines (rendered answers with lists). */
export function defuseLabelsMultiline(text: string, labels: readonly string[] = EXTENDED_ROLE_LABELS): string {
  return normalizeBreaks(text).split("\n").map((l) => defuseLabels(l, labels)).join("\n");
}
