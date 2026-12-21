// Shared text helpers used by extractors and sources.

/** Join two content strings with a blank line, ignoring empty sides. */
export function joinContent(existing: string, addition: string): string {
  existing = existing.trim();
  addition = addition.trim();
  if (!existing) return addition;
  if (!addition) return existing;
  return `${existing}\n\n${addition}`;
}

const CLAUDE_ESCAPE_MAP: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  '"': '"',
  "'": "'",
  "\\": "\\",
};

/**
 * Undo the escaped-string encoding (\n, \t, \r, \", \', \\) found in stored
 * Claude Code message content in a single pass so escaped backslashes before
 * letters (such as \\n) are not double-unescaped.
 */
export function unescapeClaudeString(text: string): string {
  return text.replace(/\\([ntr"'\\])/g, (_, ch: string) => CLAUDE_ESCAPE_MAP[ch]!);
}
