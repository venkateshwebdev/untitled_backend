import { ApiError } from "./apiError.js"

export type AttendeeResponse = "pending" | "accepted" | "declined" | "tentative"
export type RecurrenceFrequency = "daily" | "weekdays" | "weekly" | "monthly"

export interface EventAttendee {
  userId: string
  name: string
  email: string
  response: AttendeeResponse
  respondedAt: string | null
}

export interface EventRecurrence {
  frequency: RecurrenceFrequency
  /** Last occurrence date (inclusive, YYYY-MM-DD in the event time zone), or open-ended. */
  until: string | null
}

/** Schedule fields shared by create and update. Timed values are UTC instants. */
export interface EventSchedule {
  allDay: boolean
  /** All-day: YYYY-MM-DD. Timed: ISO instant. */
  start: string
  /** Exclusive end, in the same form as start. */
  end: string
  /** IANA zone the event was planned in; recurrence expands in this zone. */
  timeZone: string
  recurrence: EventRecurrence | null
}

export interface EventFields extends EventSchedule {
  title: string
  description: string
  location: string
  attendeeIds: string[]
  taskId: string | null
}

interface Member { userId: string; role: string }

export const RESPONSES: AttendeeResponse[] = ["accepted", "declined", "tentative"]
const FREQUENCIES: RecurrenceFrequency[] = ["daily", "weekdays", "weekly", "monthly"]
const WRITER_ROLES = ["owner", "admin", "member"]
const DAY = 86_400_000
const MAX_EVENT_DAYS = 31
const MAX_ATTENDEES = 100
export const MAX_RANGE_DAYS = 400

const isDate = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  new Date(`${value}T00:00:00Z`).toISOString().startsWith(value)

const isInstant = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(value) &&
  Number.isFinite(Date.parse(value))

const dateMs = (value: string) => Date.parse(`${value}T00:00:00Z`)

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 64) return false
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value })
    return true
  } catch {
    return false
  }
}

export function canCreateEvents(role: string | undefined) {
  return !!role && WRITER_ROLES.includes(role)
}

/** Organizers manage their own events; owners and admins manage every project event. */
export function canManageEvent(event: { organizerId: string }, userId: string, role: string | undefined) {
  if (!role || !WRITER_ROLES.includes(role)) return false
  return event.organizerId === userId || role === "owner" || role === "admin"
}

function text(value: unknown, field: string, max: number, required = false): string {
  if (value === undefined || value === null) {
    if (required) throw ApiError.badRequest(`${field} is required`)
    return ""
  }
  if (typeof value !== "string" || value.length > max) throw ApiError.badRequest(`${field} must be at most ${max.toLocaleString("en-US")} characters`)
  const trimmed = value.trim()
  if (required && !trimmed) throw ApiError.badRequest(`${field} is required`)
  return trimmed
}

export function validateSchedule(input: Record<string, unknown>): EventSchedule {
  const allDay = input.allDay === true
  if (input.allDay !== undefined && typeof input.allDay !== "boolean") throw ApiError.badRequest("allDay must be a boolean")
  if (!isTimeZone(input.timeZone)) throw ApiError.badRequest("A valid IANA time zone is required")

  let start: string
  let end: string
  if (allDay) {
    if (!isDate(input.start) || !isDate(input.end)) throw ApiError.badRequest("All-day events need start and end dates (YYYY-MM-DD)")
    start = input.start
    end = input.end
    if (dateMs(end) <= dateMs(start)) throw ApiError.badRequest("The end date must be after the start date")
    if (dateMs(end) - dateMs(start) > MAX_EVENT_DAYS * DAY) throw ApiError.badRequest(`Events can span at most ${MAX_EVENT_DAYS} days`)
  } else {
    if (!isInstant(input.start) || !isInstant(input.end)) throw ApiError.badRequest("Timed events need valid start and end times")
    start = new Date(input.start).toISOString()
    end = new Date(input.end).toISOString()
    if (Date.parse(end) <= Date.parse(start)) throw ApiError.badRequest("The end time must be after the start time")
    if (Date.parse(end) - Date.parse(start) > MAX_EVENT_DAYS * DAY) throw ApiError.badRequest(`Events can span at most ${MAX_EVENT_DAYS} days`)
  }

  let recurrence: EventRecurrence | null = null
  if (input.recurrence !== undefined && input.recurrence !== null) {
    const raw = input.recurrence as Record<string, unknown>
    if (typeof raw !== "object" || Array.isArray(raw) || !FREQUENCIES.includes(raw.frequency as RecurrenceFrequency)) {
      throw ApiError.badRequest("Repeat must be daily, weekdays, weekly, or monthly")
    }
    if (raw.until !== undefined && raw.until !== null && !isDate(raw.until)) throw ApiError.badRequest("Repeat end must be a date (YYYY-MM-DD)")
    const span = allDay ? dateMs(end) - dateMs(start) : Date.parse(end) - Date.parse(start)
    if (span > DAY) throw ApiError.badRequest("Repeating events can last at most one day")
    const until = (raw.until as string | null | undefined) ?? null
    if (until && dateMs(until) < dateMs(start.slice(0, 10)) - DAY) throw ApiError.badRequest("Repeat end must be on or after the first occurrence")
    recurrence = { frequency: raw.frequency as RecurrenceFrequency, until }
  }

  return { allDay, start, end, timeZone: input.timeZone, recurrence }
}

/** Validates a full create payload, or a partial update merged over the stored event. */
export function validateEventFields(input: Record<string, unknown>, members: Member[]): EventFields {
  const schedule = validateSchedule(input)
  const title = text(input.title, "Title", 160, true)
  const description = text(input.description, "Description", 10_000)
  const location = text(input.location, "Location", 500)

  const rawAttendees = input.attendeeIds ?? []
  if (!Array.isArray(rawAttendees) || rawAttendees.length > MAX_ATTENDEES || !rawAttendees.every((id) => typeof id === "string")) {
    throw ApiError.badRequest(`Attendees must be a list of at most ${MAX_ATTENDEES} project members`)
  }
  const attendeeIds = [...new Set(rawAttendees as string[])]
  const memberIds = new Set(members.map((member) => member.userId))
  if (attendeeIds.some((id) => !memberIds.has(id))) throw ApiError.badRequest("Attendees must be members of this project")

  const taskId = input.taskId ?? null
  if (taskId !== null && (typeof taskId !== "string" || !/^[a-fA-F0-9]{24}$/.test(taskId))) throw ApiError.badRequest("Invalid linked task")

  return { ...schedule, title, description, location, attendeeIds, taskId }
}

/** Query bounds that include every possible local rendering of the event. */
export function searchBounds(schedule: EventSchedule): { searchStart: string; searchEnd: string } {
  const pad = (iso: string, days: number) => new Date(Date.parse(iso) + days * DAY).toISOString()
  const startIso = schedule.allDay ? `${schedule.start}T00:00:00.000Z` : schedule.start
  const endIso = schedule.allDay ? `${schedule.end}T00:00:00.000Z` : schedule.end
  const searchStart = pad(startIso, -1)
  if (schedule.recurrence) {
    const { until } = schedule.recurrence
    return { searchStart, searchEnd: until ? pad(`${until}T00:00:00.000Z`, 3) : "9999-12-31T00:00:00.000Z" }
  }
  return { searchStart, searchEnd: pad(endIso, 1) }
}

export function validateRange(from: unknown, to: unknown): { from: string; to: string } {
  if (!isInstant(from) || !isInstant(to)) throw ApiError.badRequest("from and to must be ISO date-times")
  const start = Date.parse(from)
  const end = Date.parse(to)
  if (end <= start) throw ApiError.badRequest("to must be after from")
  if (end - start > MAX_RANGE_DAYS * DAY) throw ApiError.badRequest(`Ranges can span at most ${MAX_RANGE_DAYS} days`)
  return { from: new Date(start).toISOString(), to: new Date(end).toISOString() }
}

export function scheduleChanged(before: EventSchedule, after: EventSchedule) {
  return before.allDay !== after.allDay || before.start !== after.start || before.end !== after.end ||
    before.timeZone !== after.timeZone || JSON.stringify(before.recurrence) !== JSON.stringify(after.recurrence)
}

/** Organizer is always attending; everyone else keeps a prior answer unless the time moved. */
export function buildAttendees(
  attendeeIds: string[],
  organizerId: string,
  members: { userId: string; name?: string; email?: string }[],
  previous: EventAttendee[],
  resetResponses: boolean,
  now: string,
): EventAttendee[] {
  const ids = [organizerId, ...attendeeIds.filter((id) => id !== organizerId)]
  return ids.map((userId) => {
    const member = members.find((entry) => entry.userId === userId)
    const prior = previous.find((entry) => entry.userId === userId)
    const isOrganizer = userId === organizerId
    const keep = prior && !resetResponses
    return {
      userId,
      name: member?.name ?? prior?.name ?? "Former member",
      email: member?.email ?? prior?.email ?? "",
      response: isOrganizer ? "accepted" : keep ? prior.response : "pending",
      respondedAt: isOrganizer ? (prior?.respondedAt ?? now) : keep ? prior.respondedAt : null,
    }
  })
}

export interface WorkingHours {
  /** Days of the week, 0 = Sunday. */
  days: number[]
  /** HH:MM in each viewer's local time. */
  start: string
  end: string
}

/** Optional per-project working hours; null clears them. */
export function validateWorkingHours(value: unknown): WorkingHours | null {
  if (value === null) return null
  const input = value as Record<string, unknown>
  if (!input || typeof input !== "object" || Array.isArray(input)) throw ApiError.badRequest("Working hours must be an object or null")
  const time = (field: string) => {
    const raw = input[field]
    if (typeof raw !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) throw ApiError.badRequest(`Working hours ${field} must be HH:MM`)
    return raw
  }
  const start = time("start")
  const end = time("end")
  if (end <= start) throw ApiError.badRequest("Working hours must end after they start")
  const days = input.days
  if (!Array.isArray(days) || !days.length || days.length > 7 || !days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) {
    throw ApiError.badRequest("Choose at least one working day")
  }
  return { days: [...new Set(days as number[])].sort(), start, end }
}

export function assertResponse(value: unknown): asserts value is AttendeeResponse {
  if (!RESPONSES.includes(value as AttendeeResponse)) throw ApiError.badRequest("Response must be accepted, declined, or tentative")
}
