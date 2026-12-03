function decodeDestination(value: string): string {
  const entities: Record<string, string> = { colon: ":", sol: "/", bsol: "\\", percnt: "%", amp: "&" };
  const unescaped = value.replace(/\\([^\w\s])/g, "$1")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (whole, number: string) => {
      const code = number.toLowerCase().startsWith("x") ? parseInt(number.slice(1), 16) : Number(number);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&(colon|sol|bsol|percnt|amp);/gi, (_whole, name: string) => entities[name.toLowerCase()]);
  try { return decodeURIComponent(unescaped); } catch { return unescaped; }
}

function destinationAt(text: string, position: number): string | undefined {
  const tail = text.slice(position).replace(/^\s+/, "");
  if (tail.startsWith("<")) return /^<([^>\r\n]*)>/.exec(tail)?.[1];
  let result = "";
  let depth = 0;
  for (let i = 0; i < tail.length; i++) {
    const char = tail[i];
    if (char === "\\" && i + 1 < tail.length) { result += char + tail[++i]; continue; }
    if (/\s/.test(char) || (char === ")" && depth === 0)) break;
    if (char === "(") depth++;
    if (char === ")") depth--;
    result += char;
  }
  return result || undefined;
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

function suppliedLiteral(destination: string, material: string): boolean {
  const boundary = /[\s"'`<>{}()[\],;=]/u;
  for (let at = material.indexOf(destination); at >= 0; at = material.indexOf(destination, at + 1)) {
    const end = at + destination.length;
    const left = at === 0 || boundary.test(material[at - 1]);
    const rest = material.slice(end);
    const right = end === material.length || boundary.test(material[end]) ||
      /^:\d+(?:-\d+)?(?::\d+)?(?=$|[\s"'`<>{}()[\],;=])/.test(rest) ||
      /^#L\d+(?:-L?\d+)?(?=$|[\s"'`<>{}()[\],;=])/.test(rest) ||
      /^\.(?=$|\s)/.test(rest);
    if (left && right) return true;
  }
  return false;
}

/** Literal permission to repeat a supplied destination does not attest that a file exists. */
export function unsupportedLocalLinks(answer: string, allowedMaterial: readonly string[]): string[] {
  const text = answer.replace(/(`{3,}|~{3,})[^\n]*\n[\s\S]*?\1/g, "").replace(/`+[^`\n]*`+/g, "");
  const destinations: string[] = [];
  for (const match of text.matchAll(/\]\(/g)) {
    if (isEscaped(text, match.index)) continue;
    const destination = destinationAt(text, match.index + match[0].length);
    if (destination) destinations.push(destination);
  }
  const references = new Map<string, string>();
  const body = text.replace(/^ {0,3}\[([^\]\r\n]+)\]:[ \t]*(?:\r?\n[ \t]+)?([^\r\n]*)/gm, (_whole, label: string, tail: string) => {
    const destination = destinationAt(tail, 0);
    if (destination) references.set(label.replace(/\s+/g, " ").trim().toLowerCase(), destination);
    return "";
  });
  for (const match of body.matchAll(/\[([^\]\r\n]+)\](?:\[([^\]\r\n]*)\])?/g)) {
    if (isEscaped(body, match.index)) continue;
    const label = (match[2] || match[1]).replace(/\s+/g, " ").trim().toLowerCase();
    const destination = references.get(label);
    if (destination) destinations.push(destination);
  }
  for (const match of body.matchAll(/<((?:file|vscode|vscode-insiders):[^>\r\n]+)>/gi)) destinations.push(match[1]);
  for (const match of body.matchAll(/<(?:a|area|link)\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    destinations.push(match[1] ?? match[2] ?? match[3]);
  }
  const allowed = allowedMaterial.map(decodeDestination);
  return [...new Set(destinations.filter((value) => {
    const decoded = decodeDestination(value).trim();
    const explicitLocal = /^(?:\/|\\|[a-z]:[\\/]|file:|vscode(?:-insiders)?:)/i.test(decoded);
    const relative = decoded.length > 0 && !decoded.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(decoded);
    return (explicitLocal || relative) && !allowed.some((material) => suppliedLiteral(decoded, material));
  }))];
}
