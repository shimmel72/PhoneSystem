import { STARTER_PHONE_MODELS, LAST_RELEASE } from '../data/phone-models.js';

/**
 * Where a stored provisioning template stands against what this release
 * ships -- one answer, used by the page, the restore route, the upgrade at
 * start-up and the phone doctor.
 *
 * There used to be two, and they disagreed in the one case that matters. The
 * route recognised a shipped template only on a platform-owned row, so a
 * reseller's *copy* of one -- the only kind a reseller can edit -- was
 * "custom": no Restore button, the restore route refused it, and the upgrade
 * never looked at it. The doctor recognised the copy by make and model and
 * told the operator to press the button that was not there. A copy made
 * before a placeholder existed was frozen for good, with the phones it
 * rendered for missing every parameter added since and every screen saying
 * the phone was fine.
 *
 * A row is judged by its text, whoever owns it. Ownership decides who may
 * edit it; it does not change what the text is.
 */

/**
 * The text as the phone reads it. Line endings and trailing whitespace are
 * not part of a template -- an editor on Windows, or a paste, changes them
 * without changing a single parameter -- and a comparison that counted them
 * called a shipped template "edited" and froze it.
 */
export function normalizeTemplate(text) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''));
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

/**
 * What the copy route appends to a model's name, so the two are telling apart
 * in a list where both appear. It is a label on the row, not a different
 * phone: a "T58W / T58W Pro (copy)" descends from the T58W starter.
 */
const COPY_SUFFIX = /\s+\(copy(?: \d+)?\)$/;

/** The starter a row descends from, by make and model, with the copy label off. */
export function starterFor(model) {
  const vendor = String(model.vendor ?? '');
  const name = String(model.model ?? '');
  const exact = STARTER_PHONE_MODELS.find((s) => s.vendor === vendor && s.model === name);
  if (exact) return exact;
  const base = name.replace(COPY_SUFFIX, '');
  if (base === name) return null;
  return STARTER_PHONE_MODELS.find((s) => s.vendor === vendor && s.model === base) ?? null;
}

const same = (a, b) => normalizeTemplate(a) === normalizeTemplate(b);

/**
 *   current   the text this release ships; nothing to do
 *   behind    a version this project shipped earlier -- the next restart
 *             replaces it on its own (`previous` when it is the last release's)
 *   edited    matches nothing ever shipped, so upgrades leave it alone on
 *             purpose. `drift` says which shipped version it is closest to and
 *             what differs, so restoring is a decision made knowing the cost.
 *   custom    not a starter at all: a model somebody made from scratch
 *
 * `copy` is whether the row is a reseller's rather than the platform's. It
 * changes who may act, not what the standing is.
 */
export function templateStanding(model) {
  const starter = starterFor(model);
  const copy = model.reseller_id !== null && model.reseller_id !== undefined;
  if (!starter) return { shipped: false, standing: 'custom', copy };
  if (same(model.template, starter.template)) return { shipped: true, standing: 'current', copy };
  const older = (starter.supersedes ?? []).find((t) => same(t, model.template));
  if (older !== undefined) {
    const previous = older === LAST_RELEASE[`${starter.vendor} ${starter.model}`];
    return { shipped: true, standing: 'behind', copy, previous };
  }
  return { shipped: true, standing: 'edited', copy, drift: driftFrom(model.template, starter) };
}

/**
 * The shipped version this text is closest to, and what differs, line for
 * line. A count and the first few lines each way -- enough to tell "I added
 * two keys" from "this is a different file", which is the difference between
 * pressing Restore and reading first.
 *
 * Blank lines are not counted. Comments are: a template whose only edits are
 * comments is one that can be restored without losing a parameter, and the
 * summary should show that rather than hide it.
 */
export function driftFrom(text, starter) {
  const have = normalizeTemplate(text).split('\n').filter((l) => l.trim() !== '');
  const versions = [
    { name: 'the template this release ships', text: starter.template },
    ...(starter.supersedes ?? []).map((t, i) => ({
      name: `shipped version ${i + 1} of ${starter.supersedes.length} before it`,
      text: t,
    })),
  ];
  const counts = (arr) => arr.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map());
  const mine = counts(have);

  let best = null;
  for (const v of versions) {
    const theirs = counts(normalizeTemplate(v.text).split('\n').filter((l) => l.trim() !== ''));
    const added = [];
    const removed = [];
    for (const [l, n] of mine) for (let k = 0; k < n - (theirs.get(l) ?? 0); k++) added.push(l);
    for (const [l, n] of theirs) for (let k = 0; k < n - (mine.get(l) ?? 0); k++) removed.push(l);
    const size = added.length + removed.length;
    if (!best || size < best.size) best = { from: v.name, size, added, removed };
  }
  return best;
}

/** One line a person can read: "edited from …: 2 line(s) added, 1 removed". */
export function describeDrift(drift) {
  if (!drift) return '';
  const parts = [];
  if (drift.added.length) parts.push(`${drift.added.length} line(s) added`);
  if (drift.removed.length) parts.push(`${drift.removed.length} removed`);
  return `edited from ${drift.from}: ${parts.join(', ') || 'no parameter differs'}`;
}
