/** Compare the full document URL, not just origin (all file: URLs share an origin). */
export function isTrustedDocument(url: string, expected: string): boolean {
  try {
    const actual = new URL(url);
    const trusted = new URL(expected);
    actual.hash = trusted.hash = "";
    return actual.href === trusted.href;
  } catch { return false; }
}

export function isExternalWebUrl(url: string): boolean {
  try { return ["https:", "http:"].includes(new URL(url).protocol); }
  catch { return false; }
}
