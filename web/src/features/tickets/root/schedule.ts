import { z } from 'zod';
import { AgentIdSchema, type AgentId } from '../../agents/agent';

export const repeats = [
  'Once',
  'Every few minutes',
  'Every few hours',
  'Daily',
  'Weekly',
  'Every other week',
  'Monthly by date',
  'Monthly by weekday',
] as const;
export const weekdays = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;
export const weeks = ['First', 'Second', 'Third', 'Fourth', 'Last'] as const;
export const deliveryOptions = ['Summary', 'Approval request'] as const;
export const zones = Array.from(
  new Set([
    'UTC',
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...Intl.supportedValuesOf('timeZone'),
  ]),
);

export const ScheduleDetailsSchema = z.object({
  title: z.string().trim().min(1),
  instructions: z.string().trim().min(1),
  quietWhen: z.string().trim().min(1).nullish(),
  managerId: AgentIdSchema.nullish(),
  team: z.string().trim().min(1).nullable().default(null),
  delivery: z.enum(deliveryOptions),
  repeat: z.enum(repeats),
  weekday: z.enum(weekdays),
  week: z.enum(weeks),
  day: z.int().min(1).max(31),
  interval: z.int().min(1).max(999),
  anchor: z.iso.datetime(),
  date: z.iso.date(),
  time: z.iso.time({ precision: -1 }),
  // The server validates the zone and may have newer data than this browser.
  zone: z.string().min(1),
});
export interface ScheduleTeam {
  name: string;
  label: string;
  managerId: AgentId | null;
}

export type ScheduleDetails = z.infer<typeof ScheduleDetailsSchema>;
export type Delivery = ScheduleDetails['delivery'];

export function missingManager(details: ScheduleDetails, teams: readonly ScheduleTeam[]) {
  return !!details.managerId && !teams.some((team) => team.managerId === details.managerId);
}

export function isInterval(repeat: ScheduleDetails['repeat']) {
  return repeat === 'Every few minutes' || repeat === 'Every few hours';
}

export function describeTiming(schedule: ScheduleDetails) {
  const { repeat, weekday, week, day, interval, zone, time, date } = schedule;
  if (isInterval(repeat)) {
    const unit = repeat === 'Every few minutes' ? 'minute' : 'hour';
    return (
      'Every ' +
      (interval === 1 ? unit : String(interval) + ' ' + unit + 's') +
      ' · ' +
      zone.replaceAll('_', ' ')
    );
  }
  const when = {
    Once: date,
    Daily: 'Every day',
    Weekly: 'Every ' + weekday,
    'Every other week': 'Every other ' + weekday,
    'Monthly by date': 'Monthly on day ' + String(day),
    'Monthly by weekday': week + ' ' + weekday + ' of each month',
  };
  const hour = Number(time.slice(0, 2));
  const clock = String(hour % 12 || 12) + time.slice(2) + (hour >= 12 ? ' PM' : ' AM');
  return when[repeat] + ' at ' + clock + ' · ' + zone.replaceAll('_', ' ');
}
