// Last line of defense against swearing. The persona already forbids it, but a
// prompt is a request, not a guarantee: the model has sworn in the channel
// before. Everything the model writes passes through here before Discord sees
// it. The Figma report is not model output and is posted untouched.
//
// Keep the list to words that are swearing in every context. "시발점" (starting
// point) is a real word, so 시발 is matched only when 점 or 역 does not follow.
// Separators people use to dodge filters (digits, *, ., _, -) may sit between
// the syllables. Spaces may not: "김씨 바로" and "시바견" are ordinary Korean.

export const REPLACEMENT = "쌰갈";

const GAP = "[\\d*._\\-]*";
const join = (...parts) => parts.join(GAP);

const PATTERNS = [
  join("씨", "[발빨바팔]"),
  join("시", "[빨팔]"),
  `${join("시", "발")}(?![점역])`,
  join("ㅅ", "ㅂ"),
  join("ㅆ", "ㅂ"),
  join("존", "나"),
  join("졸", "라"),
  join("ㅈ", "ㄴ"),
  join("개", "새", "[끼키기]"),
  join("병", "신"),
  join("ㅂ", "ㅅ"),
  "좆",
  join("지", "랄"),
  join("미", "친", "[놈년]"),
  join("엿", "먹"),
];

const PROFANITY = new RegExp(PATTERNS.join("|"), "g");

export function censorProfanity(text) {
  if (typeof text !== "string" || text.length === 0) return text;
  return text.replace(PROFANITY, REPLACEMENT);
}
