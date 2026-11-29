/**
 * When the next background sync should run.
 *
 * Kept separate from the timer that uses it so the arithmetic is testable without
 * a clock: the interesting cases here are a wall clock that is not UTC, a local
 * time that does not exist because of a DST jump, and a machine that was asleep
 * when its slot passed.
 *
 * @module dsh-qiniu-sync/schedule-next
 */

/**
 * Calendar fields as they appear in a zone.
 * @param {string} timeZone IANA zone
 * @param {Date} at
 */
export function zoneParts(timeZone, at) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const parts = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]))
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    // `hour12: false` can report midnight as 24 in some ICU builds.
    hour: Number(parts.hour === '24' ? '0' : parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  }
}

/** The zone's offset from UTC, in minutes, at that instant. */
export function offsetMinutes(timeZone, at) {
  const parts = zoneParts(timeZone, at)
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  return (asUtc - at.getTime()) / 60000
}

/**
 * The instant a wall-clock time occurs on one local calendar day.
 *
 * Two correction passes, because offset lookup needs an instant and the instant
 * needs the offset. On a spring-forward day the requested time may not exist; the
 * result then lands on the other side of the transition rather than throwing,
 * which is the same thing a cron daemon does.
 */
export function instantForLocalDay(timeZone, year, month, day, hour, minute) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0)
  let stamp = guess - offsetMinutes(timeZone, new Date(guess)) * 60000
  for (let pass = 0; pass < 2; pass++) {
    const corrected = guess - offsetMinutes(timeZone, new Date(stamp)) * 60000
    if (corrected === stamp) break
    stamp = corrected
  }
  return new Date(stamp)
}

/** This machine's zone, used when the preference names none. */
export function systemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/**
 * The next daily occurrence strictly after `now`.
 * @param {string} timeZone
 * @param {Date} now
 * @param {number} hour 0-23
 * @param {number} minute 0-59
 * @returns {Date|undefined}
 */
export function nextDailyRun(timeZone, now, hour, minute) {
  const today = zoneParts(timeZone, now)
  for (let add = 0; add <= 2; add++) {
    // Walk LOCAL calendar days. Walking UTC days instead shifts the candidate
    // onto the wrong date for zones far from UTC (UTC+14 is a real zone, and a
    // UTC-date walk there lands a day early).
    const base = new Date(Date.UTC(today.year, today.month - 1, today.day + add))
    const candidate = instantForLocalDay(
      timeZone,
      base.getUTCFullYear(),
      base.getUTCMonth() + 1,
      base.getUTCDate(),
      hour,
      minute,
    )
    if (candidate.getTime() > now.getTime()) return candidate
  }
  return undefined
}

/** Parse `HH:mm` (or `H:mm`) into a pair, or undefined when it is not a time. */
export function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim())
  if (match === null) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined
  return { hour, minute }
}

/**
 * The delay in milliseconds until the next run, and the instant it targets.
 *
 * `daily` answers the wall-clock question; `interval` keeps the plain timer. When
 * `catchUp` is set and the daily slot has already passed today because the
 * machine was asleep, the target is the missed slot rather than tomorrow's, so
 * the caller can run immediately instead of losing a whole day.
 * @param {object} schedule resolved preferences.schedule
 * @param {Date} now
 * @returns {{delayMs: number, at: Date|null, missed: boolean}}
 */
export function nextRun(schedule, now = new Date()) {
  const kind = schedule?.kind === 'daily' ? 'daily' : 'interval'
  if (kind === 'interval') {
    // The floor is 1 minute: a tighter interval would queue uploads behind each
    // other, and the engine's no-op detection already makes a frequent tick cheap.
    const minutes = Math.max(1, Math.min(24 * 60, Number(schedule?.intervalMinutes) || 30))
    return { delayMs: minutes * 60_000, at: new Date(now.getTime() + minutes * 60_000), missed: false }
  }
  const timeZone = schedule?.timeZone || systemTimeZone()
  const clock = parseClock(schedule?.dailyTime) ?? { hour: 2, minute: 0 }
  const upcoming = nextDailyRun(timeZone, now, clock.hour, clock.minute)
  if (upcoming === undefined) {
    // Every candidate was in the past, which only happens on a clock anomaly;
    // waiting an hour and re-evaluating is better than crashing the timer.
    return { delayMs: 60 * 60_000, at: null, missed: false }
  }
  if (schedule?.catchUp === true) {
    // Was there a slot in the last 24 hours that no run covered? The caller
    // records the last run, so this function reports the *today* slot when it is
    // recent enough to still be worth honouring.
    const todaySlot = instantForLocalDay(timeZone, zoneParts(timeZone, now).year, zoneParts(timeZone, now).month, zoneParts(timeZone, now).day, clock.hour, clock.minute)
    const behindMs = now.getTime() - todaySlot.getTime()
    if (behindMs > 0 && behindMs < 12 * 60 * 60_000) {
      return { delayMs: 0, at: todaySlot, missed: true }
    }
  }
  return { delayMs: Math.max(1000, upcoming.getTime() - now.getTime()), at: upcoming, missed: false }
}

/** A sentence describing the schedule, for logs and the settings page. */
export function describeSchedule(schedule) {
  const mode = schedule?.mode === 'pull' ? '拉取' : '推送'
  if (schedule?.kind === 'daily') {
    const clock = parseClock(schedule?.dailyTime) ?? { hour: 2, minute: 0 }
    const zone = schedule?.timeZone || systemTimeZone()
    const hh = String(clock.hour).padStart(2, '0')
    const mm = String(clock.minute).padStart(2, '0')
    return `每天 ${hh}:${mm}（${zone}）${mode}`
  }
  const minutes = Math.max(1, Math.min(24 * 60, Number(schedule?.intervalMinutes) || 30))
  return `每 ${minutes} 分钟${mode}`
}
