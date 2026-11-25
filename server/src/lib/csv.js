/**
 * One cell of a CSV somebody is going to open in a spreadsheet.
 *
 * The exports are read in Excel, by an accountant or by whoever is looking
 * into an incident, and a spreadsheet runs a cell that starts with `=`, `+`,
 * `-` or `@` as a formula. An account can be named `=HYPERLINK(...)` by the
 * reseller who owns it, and the person who opens the export is the platform's
 * operator. So text that would be read as a formula is written as text.
 *
 * How, matters, and this file exists because there were two copies of the
 * answer and they had drifted:
 *
 *   A tab, then an apostrophe, inside a quoted field. The apostrophe alone
 *   is what most advice says, and in Excel it does not last: edit the cell
 *   and Excel takes the apostrophe to be its own "this is text" mark, saves
 *   the file without it, and the formula runs the next time it is opened. A
 *   leading tab stays in the cell through that. The tab alone would not
 *   survive an import that trims whitespace -- so the apostrophe stays
 *   behind it, and whichever one a spreadsheet takes away, the other is
 *   still in front of the formula.
 *
 *   Looked for past leading spaces, for the same reason: an import that
 *   trims them is left holding the formula.
 *
 *   A cell that starts with a tab or a line break is treated the same way,
 *   since what follows one is what a spreadsheet may be left with.
 *
 * A negative amount is a number and stays one: -12.50 is not a formula, and
 * a column of money that cannot be summed is not an export.
 */

const FORMULA = /^(?:\s*[=+@]|[\t\r\n])/;
const MINUS = /^\s*-/;
const NEGATIVE_NUMBER = /^-\d+(\.\d+)?$/;
const NEEDS_QUOTES = /[",\r\n\t]/;

/** Whether a spreadsheet could run this as a formula. */
export function looksLikeFormula(text) {
  return FORMULA.test(text) || (MINUS.test(text) && !NEGATIVE_NUMBER.test(text));
}

/** `value` as one CSV field: text as text, quoted where it has to be. */
export function csvCell(value) {
  const raw = value === null || value === undefined ? '' : String(value);
  const text = looksLikeFormula(raw) ? `\t'${raw}` : raw;
  return NEEDS_QUOTES.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One line of a CSV, without its line ending. */
export function csvRow(values) {
  return values.map(csvCell).join(',');
}
