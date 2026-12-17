/**
 * Convert a datetime-local value plus an IANA timezone (or UTC) into a UTC ISO
 * timestamp. Returns null for invalid timezones, malformed inputs or local
 * times that do not exist because of a DST gap.
 */
export function zonedDateTimeToUtc(localValue: string, timeZone: string): string | null {
  const local = String(localValue ?? '').trim();
  const zone = String(timeZone ?? '').trim() || 'UTC';
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!match) {
    const parsed = new Date(local);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? '0');

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatter.format(new Date());
  } catch {
    return null;
  }

  const base = Date.UTC(year, month - 1, day, hour, minute, second);
  let candidate = base;
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const parts = formatter.formatToParts(new Date(candidate));
    const values: Record<string, string> = {};
    for (const part of parts) {
      if (part.type !== 'literal') values[part.type] = part.value;
    }
    const represented = Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      Number(values.hour),
      Number(values.minute),
      Number(values.second)
    );
    const offset = represented - candidate;
    const next = base - offset;
    if (next === candidate) break;
    candidate = next;
  }

  const result = new Date(candidate);
  if (Number.isNaN(result.getTime())) return null;

  const finalParts = formatter.formatToParts(result);
  const finalValues: Record<string, string> = {};
  for (const part of finalParts) {
    if (part.type !== 'literal') finalValues[part.type] = part.value;
  }
  if (
    Number(finalValues.year) !== year ||
    Number(finalValues.month) !== month ||
    Number(finalValues.day) !== day ||
    Number(finalValues.hour) !== hour ||
    Number(finalValues.minute) !== minute ||
    Number(finalValues.second) !== second
  ) {
    // Non-existent local time (DST gap) or unsupported timezone transition.
    return null;
  }

  return result.toISOString();
}
