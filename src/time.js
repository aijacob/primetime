// Time zone math with Intl only (no deps). Everything is stored in UTC; audience-local
// day-of-week / hour is what the optimizer reasons about.

const fmtCache = new Map();
function formatter(tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', weekday: 'short',
    }));
  }
  return fmtCache.get(tz);
}
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function isValidTz(tz) {
  try { formatter(tz); return true; } catch { return false; }
}

export function zonedParts(date, tz) {
  const p = Object.fromEntries(formatter(tz).formatToParts(date).map((x) => [x.type, x.value]));
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour % 24, minute: +p.minute, dow: DOW[p.weekday] };
}

export function zonedToUtc(year, month, day, hour, minute, tz) {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target;
  for (let i = 0; i < 4; i++) {
    const p = zonedParts(new Date(guess), tz);
    const diff = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - target;
    if (!diff) break;
    guess -= diff;
  }
  return new Date(guess);
}

export function startOfZonedDay(date, tz) {
  const p = zonedParts(date, tz);
  return zonedToUtc(p.year, p.month, p.day, 0, 0, tz);
}

export function addZonedDays(date, n, tz) {
  const p = zonedParts(date, tz);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + n));
  return zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), p.hour, p.minute, tz);
}

// Gulf workweeks differ: UAE is Mon–Fri since 2022, Saudi/Qatar/Kuwait/Bahrain/Oman/Egypt Sun–Thu.
const FRI_SAT = ['Asia/Riyadh', 'Asia/Qatar', 'Asia/Kuwait', 'Asia/Bahrain', 'Asia/Muscat', 'Africa/Cairo', 'Asia/Amman', 'Asia/Baghdad'];
export function weekendDays(tz) {
  if (FRI_SAT.includes(tz)) return [5, 6];
  if (tz === 'Asia/Tehran') return [5];
  return [6, 0];
}

/**
 * Parse a human/ISO time in a timezone.
 * Accepts: ISO with offset/Z, "2026-12-22 19:30", "2026-12-22T19:30", "tomorrow 9:00", "today 18:00",
 * "+2h", "+30m", "+3d", "now". Returns a Date or null.
 */
export function parseWhen(input, tz, now = new Date()) {
  if (input instanceof Date) return input;
  if (input == null) return null;
  const s = String(input).trim().toLowerCase();
  if (!s) return null;
  if (s === 'now') return now;
  let m = s.match(/^\+(\d+(?:\.\d+)?)\s*(m|min|h|d)$/);
  if (m) return new Date(now.getTime() + Number(m[1]) * { m: 6e4, min: 6e4, h: 36e5, d: 864e5 }[m[2]]);
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(String(input).trim()) && /\d{4}-\d{2}-\d{2}T/.test(String(input))) {
    const d = new Date(String(input).trim());
    return isNaN(d) ? null : d;
  }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ t](\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/);
  if (m) {
    const [y, mo, d, h, mi] = [+m[1], +m[2], +m[3], m[4] ? +m[4] : 9, m[5] ? +m[5] : 0];
    const real = new Date(Date.UTC(y, mo - 1, d));
    if (h > 23 || mi > 59 || real.getUTCMonth() !== mo - 1 || real.getUTCDate() !== d) return null; // 31 February, 27:00
    return zonedToUtc(y, mo, d, h, mi, tz);
  }
  m = s.match(/^(today|tomorrow)(?:\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/);
  if (m) {
    const p = zonedParts(now, tz);
    let h = m[2] ? +m[2] : 9;
    if (m[4] === 'pm' && h < 12) h += 12;
    if (m[4] === 'am' && h === 12) h = 0;
    const base = new Date(Date.UTC(p.year, p.month - 1, p.day + (m[1] === 'tomorrow' ? 1 : 0)));
    return zonedToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), h, m[3] ? +m[3] : 0, tz);
  }
  const d = new Date(String(input));
  return isNaN(d) ? null : d;
}

export function fmtLocal(date, tz) {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d) + ` (${tz})`;
}

/** "7-23" → [7, 23]. "20-2" runs past midnight → [20, 26]. Returns null when it makes no sense. */
export function readActiveHours(spec) {
  const m = String(spec ?? '').match(/^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/);
  if (!m || +m[1] > 23 || +m[2] > 24 || +m[1] === +m[2]) return null;
  return [+m[1], +m[2] > +m[1] ? +m[2] : +m[2] + 24];
}
export const parseActiveHours = (spec) => readActiveHours(spec) || [7, 23];

export const localDate = (date, tz) => { const p = zonedParts(date, tz); return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`; };
