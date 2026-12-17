// Objectionable-language filter for text other players will see: chat,
// direct messages, names, bios, team and squad names, polls.
//
// App Store Review Guideline 1.2 requires apps with user-generated
// content to have "a method for filtering objectionable material from
// being posted"; report and block (ReportButton, BlockButton) cover the
// other two parts of that rule. This is a word list, not a classifier:
// it catches the common English, Hindi and Nepali abuse, including
// leetspeak and stretched letters, and leaves the rest to reports.
//
// Shared by server actions and client components (direct messages are
// end-to-end encrypted, so DMThread checks them before encrypting).

// Matched anywhere inside a word. Only stems that don't occur inside
// ordinary words or names belong here: "shit" is inside "Kshitij" and
// "fuk" inside "Fukuoka", so those are whole words below.
const STEMS = [
  "fuck", "fck", "motherf", "bitch", "bastard", "whore",
  "nigger", "nigga", "faggot", "porn", "asshole", "dickhead", "wanker",
  "chutiya", "chutia", "madarchod", "maderchod", "bhenchod", "behenchod",
  "bhosd", "machikne", "machikn",
  "मुजी", "रण्डी", "रन्डी", "माचिक्ने", "चिक्ने", "भोस्डी", "मादरचोद", "चुतिया",
];

// Matched as whole words only (they appear inside harmless words:
// "cocktail", "Dickens", "scunthorpe", "grape", "computing").
const WORDS = [
  "shit", "shits", "shitty", "bullshit", "shithead", "fuk", "fuking", "fukin",
  "cunt", "dick", "cock", "pussy", "slut", "sluts", "retard", "retarded",
  "rape", "rapist", "twat", "prick", "kys", "fag", "fags",
  "muji", "mujhi", "randi", "rendi", "chikne", "chiknu", "geda", "puti",
  "gandu", "harami", "bhosdi", "bhosdike",
];

const LEET: Record<string, string> = {
  "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t",
  "@": "a", "$": "s", "!": "i",
};

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // accents
    .replace(/[013457@$!]/g, (c) => LEET[c] ?? c)
    .replace(/(?<=\p{L})[*.\-_]+(?=\p{L})/gu, ""); // "f*ck", "f.u.c.k"
}

// "fuuuuck" -> "fuck". Applied to both sides so list entries with a
// double letter ("asshole") still match.
const squeeze = (s: string) => s.replace(/(.)\1+/gu, "$1");

const SQUEEZED_STEMS = STEMS.map(squeeze);
const SQUEEZED_WORDS = new Set(WORDS.map(squeeze));
const PLAIN_WORDS = new Set(WORDS);

/** True when the text contains a word we don't allow. */
export function hasObjectionable(text: string | null | undefined): boolean {
  if (!text) return false;
  const words = normalize(text).match(/[\p{L}\p{M}]+/gu) ?? [];
  // "f u c k": runs of single letters are also checked joined up.
  const joined = normalize(text).match(/(?:^|\s)(?:\p{L}\s+){2,}\p{L}(?=\s|$)/gu) ?? [];
  for (const w of [...words, ...joined.map((j) => j.replace(/\s+/g, ""))]) {
    if (PLAIN_WORDS.has(w)) return true;
    const s = squeeze(w);
    if (SQUEEZED_WORDS.has(s)) return true;
    if (SQUEEZED_STEMS.some((stem) => s.includes(stem))) return true;
  }
  return false;
}

export const OBJECTIONABLE_MESSAGE =
  "Please keep it friendly. That contains language we don't allow on Sportonica.";
