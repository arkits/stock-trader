import type { CalendarDay } from "../alpaca/types";

export type RunKind = "premarket" | "tick" | "postclose" | "manual";

export type Slot = { kind: RunKind; scheduledFor: string; canTrade: boolean; isLastTick: boolean };

const MIN = 60_000;
const PREMARKET_LEAD_MIN = 30;
const TICK_MARGIN_MIN = 15;
const POSTCLOSE_DELAY_MIN = 10;

/**
 * Every scheduled run for one trading session, in time order.
 * `offsetMinutes` delays every tick past the 15-minute margin after the open. The news feed publishes in bursts a minute
 * or two after :00 and :30, so ticks that land a few minutes after those bursts see headlines minutes old, not 14.
 */
export function buildDaySchedule(day: CalendarDay, intervalMinutes: number, offsetMinutes = 0): Slot[] {
  const open = new Date(day.open).getTime();
  const close = new Date(day.close).getTime();
  const at = (ms: number) => new Date(ms).toISOString();

  const slots: Slot[] = [
    { kind: "premarket", scheduledFor: at(open - PREMARKET_LEAD_MIN * MIN), canTrade: false, isLastTick: false },
  ];
  const lastAllowed = close - TICK_MARGIN_MIN * MIN;
  for (let t = open + (TICK_MARGIN_MIN + offsetMinutes) * MIN; t <= lastAllowed; t += intervalMinutes * MIN) {
    slots.push({ kind: "tick", scheduledFor: at(t), canTrade: true, isLastTick: false });
  }
  const last = slots.at(-1)!;
  if (last.kind === "tick") last.isLastTick = true;
  slots.push({ kind: "postclose", scheduledFor: at(close + POSTCLOSE_DELAY_MIN * MIN), canTrade: false, isLastTick: false });
  return slots;
}

/** The slot whose time has arrived within the last `graceMinutes`, or null. A missed slot is not run late. */
export function dueSlot(slots: Slot[], now: Date, graceMinutes = 5): Slot | null {
  const t = now.getTime();
  for (let i = slots.length - 1; i >= 0; i--) {
    const at = new Date(slots[i]!.scheduledFor).getTime();
    if (at <= t) return t - at < graceMinutes * MIN ? slots[i]! : null;
  }
  return null;
}
