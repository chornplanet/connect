import { unicodeCaseFolding } from "./unicode-case-folding.ts";

/** Internal full-name key. Never use this to rewrite a person's display name. */
export function normalizeNameKey(nickname: string, firstname: string): string {
  const name = `${nickname} ${firstname}`.normalize("NFC");
  const folded = Array.from(name, (character) =>
    unicodeCaseFolding.get(character.codePointAt(0)!) ?? character,
  ).join("");
  return folded.normalize("NFC").replace(/\p{White_Space}+/gu, " ").replace(/^ | $/g, "");
}
