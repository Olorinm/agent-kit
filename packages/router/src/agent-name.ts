// The web console uses this module without loading the server or its Node-only dependencies.
export const normalizeAgentName = (value: string) => value.trim().normalize("NFC");
const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const allowed = /^[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}](?:[\p{L}\p{M}\p{N} _\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}-]|\u200d\p{Extended_Pictographic})*$/u;

/** Count a composed emoji or accented character once. Keep line breaks, @ and path delimiters out of names. */
export function validAgentName(value: string): boolean {
  const name = normalizeAgentName(value);
  if (!allowed.test(name)) return false;
  let count = 0;
  for (const _ of characters.segment(name)) if (++count > 48) return false;
  return true;
}
