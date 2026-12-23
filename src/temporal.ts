// Find the time window a recall query talks about ("last week", "hier",
// "in March 2024") so recall can prefer memories created inside it.
//
// Rule-based, English and French, no model call. Days are UTC civil days,
// weeks are ISO weeks (Monday to Sunday). Relative phrases resolve against the
// caller's `now`, never the wall clock, so tests and evaluations are stable.
// A wrong window costs more than a missed one: ambiguous phrases are ignored.

export type DateWindow = {
  /** Inclusive start. */
  start: Date;
  /** Exclusive end. */
  end: Date;
  /** The words of the query that produced the window. */
  phrase: string;
};

const day = 86_400_000;

const englishMonths = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const frenchMonths = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const frenchMonthsPlain = frenchMonths.map(name => name.normalize("NFD").replace(/\p{Diacritic}/gu, ""));
// Month names that are also ordinary words or proper nouns ("may", "Mars rover")
// count only after a preposition.
const ambiguousMonths = new Set(["may", "mars", "mai"]);

function utcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}
function addDays(date: Date, count: number): Date { return new Date(date.valueOf() + count * day); }
function isoWeekStart(date: Date): Date {
  const start = utcDay(date);
  return addDays(start, -((start.getUTCDay() + 6) % 7));
}
function monthStart(year: number, month: number): Date { return new Date(Date.UTC(year, month, 1)); }
function yearStart(year: number): Date { return new Date(Date.UTC(year, 0, 1)); }

function window(start: Date, end: Date, phrase: string): DateWindow { return { start, end, phrase: phrase.trim() }; }

function number(word: string): number | undefined {
  const words: Record<string, number> = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, sept: 7, huit: 8, neuf: 9, dix: 10 };
  const value = /^\d{1,3}$/.test(word) ? Number(word) : words[word];
  return value && value > 0 && value <= 366 ? value : undefined;
}

type Unit = "day" | "week" | "month";
function unit(word: string): Unit | undefined {
  if (/^(days?|jours?)$/.test(word)) return "day";
  if (/^(weeks?|semaines?)$/.test(word)) return "week";
  if (/^(months?|mois)$/.test(word)) return "month";
  return undefined;
}

/** The single period that contains `date`, at the size of `size`. */
function periodAt(date: Date, size: Unit): [Date, Date] {
  if (size === "day") { const start = utcDay(date); return [start, addDays(start, 1)]; }
  if (size === "week") { const start = isoWeekStart(date); return [start, addDays(start, 7)]; }
  const start = monthStart(date.getUTCFullYear(), date.getUTCMonth());
  return [start, monthStart(date.getUTCFullYear(), date.getUTCMonth() + 1)];
}

function shift(date: Date, size: Unit, count: number): Date {
  if (size === "day") return addDays(date, -count);
  if (size === "week") return addDays(date, -7 * count);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - count, Math.min(date.getUTCDate(), 28)));
}

function monthIndex(word: string): { index: number; ambiguous: boolean } | undefined {
  const plain = word.normalize("NFD").replace(/\p{Diacritic}/gu, "");
  let index = englishMonths.indexOf(plain);
  if (index < 0) index = frenchMonthsPlain.indexOf(plain);
  return index < 0 ? undefined : { index, ambiguous: ambiguousMonths.has(plain) };
}

export function dateWindow(query: string, now: Date = new Date()): DateWindow | undefined {
  const text = query.toLowerCase().normalize("NFC").replace(/[’]/g, "'");
  const today = utcDay(now);
  let match: RegExpMatchArray | null;

  // Fixed relative days.
  if ((match = text.match(/\b(today|aujourd'hui)\b/))) return window(today, addDays(today, 1), match[0]);
  if ((match = text.match(/\b(yesterday|hier)\b/)) && !/\bavant[- ]hier\b/.test(text)) return window(addDays(today, -1), today, match[0]);
  if ((match = text.match(/\bavant[- ]hier\b|\bthe day before yesterday\b/))) return window(addDays(today, -2), addDays(today, -1), match[0]);

  // "N days ago", "il y a N jours".
  if ((match = text.match(/\b(\d{1,3}|an?|one|two|three|four|five|six|seven|eight|nine|ten) (days?|weeks?|months?) ago\b/))
    || (match = text.match(/\bil y a (\d{1,3}|une?|deux|trois|quatre|cinq|six|sept|huit|neuf|dix) (jours?|semaines?|mois)\b/))) {
    const count = number(match[1]); const size = unit(match[2]);
    if (count && size) { const [start, end] = periodAt(shift(now, size, count), size); return window(start, end, match[0]); }
  }

  // "the last 3 days", "past two weeks", "les 3 derniers jours".
  if ((match = text.match(/\b(?:last|past) (\d{1,3}|two|three|four|five|six|seven|eight|nine|ten) (days|weeks|months)\b/))
    || (match = text.match(/\b(?:les|ces) (\d{1,3}|deux|trois|quatre|cinq|six|sept|huit|neuf|dix) (?:derniers|dernières) (jours|semaines|mois)(?![a-zà-ÿ])/))) {
    const count = number(match[1]); const size = unit(match[2]);
    if (count && size) return window(utcDay(shift(now, size, count)), addDays(today, 1), match[0]);
  }

  // This / last week, month, year. "the last week of the sprint" is not a date.
  if ((match = text.match(/\b(this|cette) (week|semaine)\b/))) { const start = isoWeekStart(now); return window(start, addDays(start, 7), match[0]); }
  if ((match = text.match(/\blast week\b(?! of\b)|\bla semaine (?:dernière|derniere|passée|passee)(?![a-zà-ÿ])/))) {
    const start = addDays(isoWeekStart(now), -7); return window(start, addDays(start, 7), match[0]);
  }
  if ((match = text.match(/\bthis month\b|\bce mois(?:-ci)?\b/))) { const [start, end] = periodAt(now, "month"); return window(start, end, match[0]); }
  if ((match = text.match(/\blast month\b(?! of\b)|\ble mois (?:dernier|passé|passe)(?![a-zà-ÿ])/))) {
    const start = monthStart(now.getUTCFullYear(), now.getUTCMonth() - 1); return window(start, monthStart(now.getUTCFullYear(), now.getUTCMonth()), match[0]);
  }
  if ((match = text.match(/\bthis year\b(?!'s)|\bcette année(?![a-zà-ÿ])/))) return window(yearStart(now.getUTCFullYear()), yearStart(now.getUTCFullYear() + 1), match[0]);
  if ((match = text.match(/\blast year\b(?!'s)|\bl'année (?:dernière|derniere|passée|passee)(?![a-zà-ÿ])/))) {
    return window(yearStart(now.getUTCFullYear() - 1), yearStart(now.getUTCFullYear()), match[0]);
  }

  // "in March 2024", "en mars", "March 2024". A month without a year is its
  // most recent occurrence that has started.
  for (const found of text.matchAll(/(?:\b(in|en|during|pendant|de|d') ?)?\b([a-zéû]+)(?: (\d{4}))?\b/g)) {
    const month = monthIndex(found[2]);
    if (!month) continue;
    const preposition = Boolean(found[1]);
    const year = found[3] ? Number(found[3]) : undefined;
    if (!preposition && (month.ambiguous || year === undefined)) continue;
    if (year !== undefined && (year < 1990 || year > now.getUTCFullYear())) continue;
    const resolvedYear = year ?? (month.index <= now.getUTCMonth() ? now.getUTCFullYear() : now.getUTCFullYear() - 1);
    return window(monthStart(resolvedYear, month.index), monthStart(resolvedYear, month.index + 1), found[0]);
  }

  // "in 2023", "en 2023". Future or very old four-digit numbers are quantities.
  if ((match = text.match(/\b(?:in|en|during|pendant) (\d{4})\b(?![-.,]?\d)/))) {
    const year = Number(match[1]);
    if (year >= 1990 && year <= now.getUTCFullYear()) return window(yearStart(year), yearStart(year + 1), match[0]);
  }
  return undefined;
}

export type CreatedAtRange = { gte: Date; lt: Date };

/**
 * Search once without a date filter and, when the query names a period, once
 * inside it. Matches from the period come first; the unfiltered matches follow,
 * so a misread window can reorder results but never hide them.
 */
export async function preferDateWindow<T extends { memoryId?: string; text?: string }>(
  query: string,
  enabled: boolean,
  limit: number,
  search: (createdAt?: CreatedAtRange) => Promise<T[]>,
  now: Date = new Date(),
): Promise<{ items: T[]; dateWindow?: DateWindow }> {
  const found = enabled ? dateWindow(query, now) : undefined;
  if (!found) return { items: (await search()).slice(0, limit) };
  const [inside, everywhere] = await Promise.all([search({ gte: found.start, lt: found.end }), search()]);
  const seen = new Set<string>();
  const items = [...inside, ...everywhere].filter(item => {
    const key = item.memoryId ?? item.text?.trim();
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit);
  return { items, dateWindow: found };
}
