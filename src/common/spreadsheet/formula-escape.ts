/**
 * Spreadsheet formula escape, shared by the import parser (strip) and the
 * error-rows writer (add). A text cell starting with = + - @ tab CR LF could be
 * read as a formula by a spreadsheet app, so the writer prefixes one apostrophe.
 */

/** Writer: prefixes one apostrophe when the text starts with ' or a formula char. */
export function escapeFormula(text: string): string {
  return /^['=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
}

/** Reader: strips the one apostrophe escapeFormula added; a lone user apostrophe stays. */
export function unescapeFormula(text: string): string {
  return /^'['=+\-@\t\r\n]/.test(text) ? text.slice(1) : text;
}
