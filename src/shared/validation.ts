import type { SelectionType } from "./types";

const CONTRACTION_S = new Set([
  "it's", "he's", "she's", "that's", "what's", "who's",
  "there's", "here's", "where's", "how's", "let's",
  "one's", "somebody's", "someone's", "everybody's",
  "everyone's", "nobody's", "anything's", "everything's",
  "nothing's", "something's",
]);

function stripPossessive(word: string): string {
  if (CONTRACTION_S.has(word.toLowerCase())) return word;
  if (/'s$/i.test(word)) return word.slice(0, -2);
  return word;
}

export function normalizeSelection(text: string): string {
  if (!text) return text;

  // Strip outer punctuation/brackets/quotes from both ends
  let result = text.replace(
    /^[.,;:!?"""''()\[\]{}<>«»…—–\s]+|[.,;:!?"""''()\[\]{}<>«»…—–\s]+$/g,
    ""
  );

  if (!result) return text;

  // Strip trailing apostrophe (covers cats' and stray quotes)
  result = result.replace(/'$/, "");
  // Strip leading apostrophe only if not followed by a letter (preserves 'twas)
  result = result.replace(/^'(?!\p{L})/u, "");

  if (!result) return text;

  // For single words only: strip possessive 's
  if (!/\s/.test(result)) {
    result = stripPossessive(result);
  }

  return result || text;
}

// Valid English word-initial consonant clusters
// (Includes Greek/German/Yiddish-derived onsets that real English words start
// with: chr-ome, chl-orine, sph-ere, phr-ase, mn-emonic, schm-altz, kh-aki.)
const VALID_ONSETS = new Set([
  "bh", "bl", "br", "ch", "chl", "chr", "cl", "cn", "cr", "ct", "cz",
  "dh", "dj", "dr", "dw",
  "fl", "fr", "gh", "gl", "gn", "gr", "gw",
  "kh", "kl", "kn", "kr", "kw", "ll", "mn",
  "pf", "ph", "phl", "phr", "phth", "pl", "pn", "pr", "ps", "pt",
  "qu", "rh",
  "sc", "sch", "schl", "schm", "schn", "schr", "schw", "scl", "scr",
  "sh", "shl", "shm", "shr", "sht", "sk", "sl", "sm", "sn",
  "sp", "sph", "spl", "spr", "squ", "sq", "st", "str", "sv", "sw",
  "th", "thr", "thw", "tr", "ts", "tw", "tz",
  "wr", "wh",
]);

function hasValidOnset(lower: string): boolean {
  // Extract leading consonant cluster (everything before first vowel)
  // Scottish/Irish "Mc" surnames (McCarthy, McKinley): check the name after it.
  const match = lower.replace(/^mc(?=[a-z])/, "").match(/^[^aeiouy]+/);
  if (!match) return true; // starts with a vowel — fine
  const cluster = match[0];
  if (cluster.length < 2) return true; // single consonant — always valid
  return VALID_ONSETS.has(cluster);
}

export function isGibberish(word: string): boolean {
  const lower = word.toLowerCase();
  if (lower.length < 2) return true;
  // Skip English-specific heuristics for non-ASCII words (accented Latin, etc.)
  if (/[^\x00-\x7F]/.test(lower)) return false;
  if (!/[aeiouy]/.test(lower)) return true;
  // 6+, not 5+: compounds and plurals legitimately reach 5 (downstream,
  // birthplace, nightclub, strengths, twelfths).
  if (/[^aeiouy]{6,}/.test(lower)) return true;
  if (/(.)\1{2,}/.test(lower)) return true;
  if (!hasValidOnset(lower)) return true;
  if (lower.length >= 4) {
    const vowelCount = (lower.match(/[aeiouy]/g) || []).length;
    // 10%, not 15%: one-vowel words like strength(s), stretch, twelfths sit at 11–14%.
    if (vowelCount / lower.length < 0.1) return true;
  }
  return false;
}

export function classify(text: string): SelectionType {
  const trimmed = text.trim();
  if (!trimmed) return "invalid";

  if (!/\p{L}/u.test(trimmed)) return "invalid";

  const words = trimmed.split(/\s+/);

  if (words.length === 1) {
    if (!/^\p{L}[\p{L}'\-]*$/u.test(trimmed)) return "invalid";
    if (isGibberish(trimmed)) return "invalid";
    return "word";
  }

  if (words.length > 5) return "invalid";

  const allValid = words.every((w) => /^\p{L}[\p{L}'\-]*$/u.test(w) && !isGibberish(w));
  return allValid ? "phrase" : "invalid";
}
