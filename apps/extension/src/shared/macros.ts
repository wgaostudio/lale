/** The text of the brace group that opens at `open`, and where it ends. */
function group(source: string, open: number): { body: string; end: number } | null {
  if (source[open] !== '{') return null;
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '\\') { i++; continue; }
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return { body: source.slice(open + 1, i), end: i + 1 };
  }
  return null;
}

/**
 * The document's own commands, in the form KaTeX takes, so a paper's notation
 * reads in the panel as it does in print. Commands with an optional argument
 * are left out: KaTeX has no equivalent.
 */
export function documentMacros(source: string): Record<string, string> {
  const macros: Record<string, string> = {};
  const text = source.replace(/(^|[^\\])%.*$/gm, '$1');
  const command = /\\(?:(?:new|renew|provide)command\*?\s*\{?\s*(\\[a-zA-Z]+)\s*\}?\s*(?:\[\d\])?|def\s*(\\[a-zA-Z]+))\s*(?=\{)/g;
  for (const match of text.matchAll(command)) {
    const name = match[1] ?? match[2];
    const body = group(text, match.index + match[0].length);
    if (name && body) macros[name] = body.body;
  }
  for (const match of text.matchAll(/\\DeclareMathOperator(\*?)\s*\{?\s*(\\[a-zA-Z]+)\s*\}?\s*(?=\{)/g)) {
    const body = group(text, match.index + match[0].length);
    if (body) macros[match[2]!] = `\\operatorname${match[1]}{${body.body}}`;
  }
  return macros;
}
