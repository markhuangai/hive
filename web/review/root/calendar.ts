import { RRuleTemporal } from 'rrule-temporal';
import {
  isInterval,
  weekdays,
  weeks,
  zones,
  ScheduleDetailsSchema,
  type ScheduleDetails,
} from '../../src/features/tickets/root/schedule';

function dateInZone(when: Date, timeZone: string) {
  return when.toLocaleDateString('sv-SE', { timeZone });
}

// The preview uses one calendar for the displayed dates and the in-tab sample timer.
export function upcoming(schedule: ScheduleDetails, now: Date) {
  const zone = schedule.zone;
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return occurrences(schedule, now).map((value) => format.format(value));
}

export function occurrences(schedule: ScheduleDetails, now: Date, count = 3): number[] {
  const { repeat, weekday, week, interval, zone, day, date, time } = schedule;
  if (isInterval(repeat)) {
    const gap = interval * (repeat === 'Every few minutes' ? 60_000 : 3_600_000);
    const anchor = Date.parse(schedule.anchor);
    const missed = Math.max(0, Math.floor((now.getTime() - anchor) / gap));
    return Array.from({ length: count }, (_, i) => anchor + (missed + i + 1) * gap);
  }
  const code = weekday.slice(0, 2).toUpperCase();
  const ordinal = week === 'Last' ? -1 : weeks.indexOf(week) + 1;
  const rules = {
    Once: 'DAILY;COUNT=1',
    Daily: 'DAILY',
    Weekly: 'WEEKLY;BYDAY=' + code,
    'Every other week': 'WEEKLY;INTERVAL=2;BYDAY=' + code,
    'Monthly by date': 'MONTHLY;BYMONTHDAY=' + String(day),
    'Monthly by weekday': 'MONTHLY;BYDAY=' + String(ordinal) + code,
  };
  function pattern(start: string, frequency: string) {
    const local = start.replaceAll('-', '') + 'T' + time.replace(':', '') + '00';
    return new RRuleTemporal({
      rruleString: 'DTSTART;TZID=' + zone + ':' + local + '\nRRULE:FREQ=' + frequency,
    });
  }
  // An interval of two counts from the week of DTSTART. Start with the first
  // matching weekday, even when the current week's occurrence is already past.
  let start = date;
  if (repeat === 'Every other week') {
    const first = pattern(date, rules.Weekly + ';COUNT=1').all()[0];
    if (!first) return [];
    start = dateInZone(new Date(first.epochMilliseconds), zone);
  }
  const rule = pattern(start, rules[repeat]);
  const dates: number[] = [];
  let after = now;
  for (let i = 0; i < count; i++) {
    const next = rule.next(after);
    if (!next) break;
    after = new Date(next.epochMilliseconds);
    dates.push(after.getTime());
  }
  return dates;
}

export function titleOf(instructions: string) {
  if (/overdue invoices?|receivable/i.test(instructions)) return 'Overdue invoices';
  if (/traffic|website/i.test(instructions)) return 'Website traffic';
  const title = instructions.split(/[.?!\n]/)[0]?.trim() || 'Team update';
  return title.charAt(0).toUpperCase() + title.slice(1, 65);
}

export function deliveryOf(text: string) {
  return /\b(approval|approve|sign off)\b/i.test(text) ? 'Approval request' : 'Summary';
}

const clockPattern = /\b(\d{1,2})(?::([0-5]\d))?\s*(am|pm)?\b/i;
function readClock(value: string) {
  const match = clockPattern.exec(value);
  if (!match || (!match[2] && !match[3])) return;
  let hour = Number(match[1]);
  if (match[3]) {
    if (hour < 1 || hour > 12) return;
    hour = (hour % 12) + (match[3].toLowerCase() === 'pm' ? 12 : 0);
  }
  if (hour > 23) return;
  return String(hour).padStart(2, '0') + ':' + (match[2] ?? '00');
}

type Interpretation =
  | { kind: 'clarify'; question: string; before: string; after: string }
  | { kind: 'schedule'; details: ScheduleDetails }
  | { kind: 'message' };

const dayName = weekdays.join('|');
const ordinal = weeks.join('|');
const monthly = '(?:' + ordinal + ') (?:' + dayName + ')(?: of (?:the |every |each )?month)?';
const datePhrases = [
  '(?:every|each) (?:other )?(?:' + dayName + '|day|(?:\\d+ )?(?:hours?|minutes?))',
  '(?:(?:on|every) (?:the )?)?' + monthly,
  '(?:monthly|every month) on (?:the )?\\d{1,2}(?:st|nd|rd|th)?',
  'tomorrow',
  'daily',
  'on \\d{4}-\\d\\d-\\d\\d',
].join('|');
const timingPhrase = new RegExp(
  '\\b(' +
    datePhrases +
    ')(?: at (\\d{1,2}(?::\\d\\d)?(?:\\s*[ap]m)?))?(?: (UTC|[a-z_]+/[a-z_]+))?\\b',
  'i',
);

// Only interpret the review's example phrases. The hosted Root interprets chat on the server.
export function interpret(text: string, now: Date, previousBrief?: string): Interpretation {
  const match = timingPhrase.exec(text);
  const clarify = {
    kind: 'clarify',
    question: 'When should I run it? Try “Every Monday at 9 AM” or “Tomorrow at 2 PM”.',
    before: '',
    after: ', ' + text.replace(/^(?:schedule |every |weekly |daily |monthly )+/i, ''),
  } as const;
  if (!match?.[1]) {
    if (/\bbusiness days?\b/i.test(text))
      return {
        ...clarify,
        question:
          'I can use a calendar date or weekday. Which should I use instead of business days?',
      };
    return /\b(every|weekly|monthly|each|schedule|recurring)\b/i.test(text)
      ? clarify
      : { kind: 'message' };
  }
  const timing = match[1];
  const zoneToken = match[3];
  const zone = zoneToken
    ? zones.find((z) => z.toLowerCase() === zoneToken.toLowerCase())
    : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const request = text
    .replace(match[0], '')
    .replace(/^[\s,.:]+|[\s,]+$/g, '')
    .replace(/\s+([.?!])$/, '$1');
  const repeatPrevious =
    /^(?:(?:can|could|would) you )?(?:please )?(?:do|repeat|schedule|run|make) (?:this|that|it|the same thing)(?: again)?[.?!]?$/i.test(
      request,
    );
  const rest = repeatPrevious || !request ? (previousBrief ?? '') : request;
  const clarifyWhen = { ...clarify, after: rest ? ', ' + rest : '' };
  if (
    !zone ||
    /\b(every|daily|weekly|monthly|tomorrow|weekdays?|EST|PST|CET|GMT|at \d+|and (?:on )?(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i.test(
      rest,
    )
  )
    return clarifyWhen;
  const hours = /(\d+ )?(hour|minute)s?/i.exec(timing);
  const time = readClock(match[2] ?? '');
  if (hours && match[2]) return clarifyWhen;
  if (!hours && !time)
    return {
      ...clarifyWhen,
      before: timing + ' at ',
      question: 'What time should I run it? You can say “9 AM” or “14:30”.',
    };
  if (!rest || rest === '.')
    return {
      ...clarify,
      before: match[0] + ', ',
      after: '',
      question: 'What should the team do when this runs?',
    };
  const weekday = weekdays.find((day) => timing.toLowerCase().includes(day.toLowerCase()));
  const week = weeks.find((word) => timing.toLowerCase().includes(word.toLowerCase()));
  const day = Number(/month(?:ly)? on (?:the )?(\d+)/i.exec(timing)?.[1] ?? 1);
  const interval = Number(hours?.[1] ?? 1);
  const date = /\d{4}-\d\d-\d\d/.exec(timing)?.[0] ?? dateInZone(now, zone);
  let repeat: ScheduleDetails['repeat'] = 'Daily';
  if (hours) repeat = /hour/i.test(timing) ? 'Every few hours' : 'Every few minutes';
  else if (/tomorrow|\d{4}-/i.test(timing)) repeat = 'Once';
  else if (week) repeat = 'Monthly by weekday';
  else if (weekday) repeat = /other/i.test(timing) ? 'Every other week' : 'Weekly';
  else if (/month/i.test(timing)) repeat = 'Monthly by date';
  const tomorrow = new Date(date + 'T00:00Z');
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const parsed = ScheduleDetailsSchema.safeParse({
    title: titleOf(rest),
    instructions: rest.charAt(0).toUpperCase() + rest.slice(1),
    delivery: deliveryOf(rest),
    repeat,
    weekday: weekday ?? 'Monday',
    week: week ?? 'First',
    interval,
    day,
    anchor: now.toISOString(),
    date: /tomorrow/i.test(timing) ? dateInZone(tomorrow, 'UTC') : date,
    time: time ?? '09:00',
    zone,
  });
  if (!parsed.success || !upcoming(parsed.data, now).length) return clarifyWhen;
  if (repeat === 'Every other week') {
    const [first] = occurrences({ ...parsed.data, repeat: 'Weekly' }, now, 1);
    if (first === undefined) return clarifyWhen;
    parsed.data.date = dateInZone(new Date(first), zone);
  }
  return { kind: 'schedule', details: parsed.data };
}
