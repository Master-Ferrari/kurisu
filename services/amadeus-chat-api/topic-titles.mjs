export function shortenTopicTitle(raw, maxLen = 48) {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/\s+/g, " ").trim();
  if (!s) return "";
  // Prefer the first concise clause before a sentence stop if the summary is multi-sentence
  const firstSent = s.split(/(?<=[.!?])\s+/)[0] || s;
  if (firstSent.length >= 10 && firstSent.length <= maxLen + 8) {
    s = firstSent;
  }
  s = s.replace(/[.]+$/, "").trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.55 ? cut.slice(0, lastSpace) : cut).trimEnd() + "…";
}
