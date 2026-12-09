import type { Request, Response } from "express"
import { ObjectId, MongoServerError } from "mongodb"
import { getDB } from "../config/db.js"
import { getIO } from "../config/socket.js"
import { assertActiveProject } from "../middleware/projectAccess.js"
import { validateObjectId } from "../middleware/validate.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import {
  assertResponse, buildAttendees, canCreateEvents, canManageEvent, scheduleChanged,
  searchBounds, validateEventFields, validateRange,
  type EventAttendee, type EventRecurrence,
} from "../utils/calendarPolicy.js"

interface HistoryEntry { action: string; userId: string; userName: string; detail: string; createdAt: string }

interface CalendarEvent {
  projectId: string
  operationId: string | null
  title: string
  description: string
  location: string
  allDay: boolean
  start: string
  end: string
  timeZone: string
  recurrence: EventRecurrence | null
  attendees: EventAttendee[]
  taskId: string | null
  organizerId: string
  organizerName: string
  searchStart: string
  searchEnd: string
  history: HistoryEntry[]
  revision: number
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

const collection = () => getDB().collection<CalendarEvent>("calendar_events")
const EDITABLE = ["title", "description", "location", "allDay", "start", "end", "timeZone", "recurrence", "attendeeIds", "taskId"]

function present(event: CalendarEvent & { _id: ObjectId }) {
  const { searchStart: _start, searchEnd: _end, operationId: _operation, ...rest } = event
  return { ...rest, _id: event._id.toString() }
}

function roleOf(project: { members?: { userId: string; role: string }[] }, userId: string) {
  return project.members?.find((member) => member.userId === userId)?.role
}

async function assertLinkedTask(taskId: string | null, projectId: string) {
  if (!taskId) return
  const task = await getDB().collection("tasks").findOne({ _id: new ObjectId(taskId), projectId, deletedAt: null })
  if (!task) throw ApiError.badRequest("The linked task is not in this project")
}

async function findEvent(projectId: string, eventId: string) {
  validateObjectId(eventId, "event ID")
  const event = await collection().findOne({ _id: new ObjectId(eventId), projectId, deletedAt: null })
  if (!event) throw ApiError.notFound("Event not found")
  return event
}

function broadcast(event: CalendarEvent & { _id: ObjectId }) {
  getIO().to(`project:${event.projectId}`).emit("calendar-event-updated", present(event))
}

export async function listEvents(req: Request, res: Response) {
  await assertActiveProject(req.params.id, req.user.id)
  const { from, to } = validateRange(req.query.from, req.query.to)
  const events = await collection()
    .find({ projectId: req.params.id, deletedAt: null, searchStart: { $lt: to }, searchEnd: { $gt: from } })
    .sort({ searchStart: 1 })
    .limit(1000)
    .toArray()
  return ApiResponse.success(res, { data: events.map(present) })
}

export async function createEvent(req: Request, res: Response) {
  const project = await assertActiveProject(req.params.id, req.user.id, true)
  if (!canCreateEvents(roleOf(project, req.user.id))) throw ApiError.forbidden("Only the project team can schedule events")
  const { operationId } = req.body
  if (operationId !== undefined && (typeof operationId !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(operationId))) {
    throw ApiError.badRequest("Invalid operation ID")
  }
  const fields = validateEventFields(req.body, project.members ?? [])
  await assertLinkedTask(fields.taskId, req.params.id)

  const now = new Date().toISOString()
  const { attendeeIds, ...schedule } = fields
  const event: CalendarEvent = {
    projectId: req.params.id,
    operationId: operationId ?? null,
    ...schedule,
    attendees: buildAttendees(attendeeIds, req.user.id, project.members ?? [], [], false, now),
    organizerId: req.user.id,
    organizerName: req.user.name,
    ...searchBounds(fields),
    history: [{ action: "created", userId: req.user.id, userName: req.user.name, detail: "", createdAt: now }],
    revision: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }
  try {
    const result = await collection().insertOne(event)
    const created = { ...event, _id: result.insertedId }
    broadcast(created)
    return ApiResponse.created(res, present(created))
  } catch (err) {
    // A retried create returns the original event instead of scheduling it twice.
    if (err instanceof MongoServerError && err.code === 11000 && operationId) {
      const existing = await collection().findOne({ projectId: req.params.id, operationId, organizerId: req.user.id })
      if (existing) return ApiResponse.success(res, present(existing))
    }
    throw err
  }
}

export async function updateEvent(req: Request, res: Response) {
  const project = await assertActiveProject(req.params.id, req.user.id, true)
  const event = await findEvent(req.params.id, req.params.eventId)
  if (!canManageEvent(event, req.user.id, roleOf(project, req.user.id))) {
    throw ApiError.forbidden("Only the organizer, owners, and admins can change this event")
  }
  const { revision } = req.body
  if (!Number.isInteger(revision)) throw ApiError.badRequest("revision is required")
  if (revision !== event.revision) throw ApiError.conflict("This event changed since you opened it. Review the latest version and try again")

  const before: Record<string, unknown> = {
    title: event.title, description: event.description, location: event.location, allDay: event.allDay,
    start: event.start, end: event.end, timeZone: event.timeZone, recurrence: event.recurrence,
    attendeeIds: event.attendees.map((attendee) => attendee.userId).filter((id) => id !== event.organizerId),
    taskId: event.taskId,
  }
  const merged = { ...before }
  for (const field of EDITABLE) if (req.body[field] !== undefined) merged[field] = req.body[field]
  const fields = validateEventFields(merged, project.members ?? [])
  if (fields.taskId !== event.taskId) await assertLinkedTask(fields.taskId, req.params.id)

  const now = new Date().toISOString()
  const moved = scheduleChanged(event, fields)
  const after = fields as unknown as Record<string, unknown>
  const changed = EDITABLE.filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
  if (!changed.length) return ApiResponse.success(res, present(event))
  const { attendeeIds, ...schedule } = fields
  const updated = await collection().findOneAndUpdate(
    { _id: event._id, projectId: req.params.id, revision: event.revision, deletedAt: null },
    {
      $set: {
        ...schedule,
        attendees: buildAttendees(attendeeIds, event.organizerId, project.members ?? [], event.attendees, moved, now),
        ...searchBounds(fields),
        updatedAt: now,
      },
      $inc: { revision: 1 },
      $push: {
        history: {
          $each: [{ action: moved ? "rescheduled" : "updated", userId: req.user.id, userName: req.user.name, detail: changed.join(", "), createdAt: now }],
          $slice: -50,
        },
      },
    },
    { returnDocument: "after" },
  )
  if (!updated) throw ApiError.conflict("This event changed since you opened it. Review the latest version and try again")
  broadcast(updated)
  return ApiResponse.success(res, present(updated))
}

export async function deleteEvent(req: Request, res: Response) {
  const project = await assertActiveProject(req.params.id, req.user.id, true)
  const event = await findEvent(req.params.id, req.params.eventId)
  if (!canManageEvent(event, req.user.id, roleOf(project, req.user.id))) {
    throw ApiError.forbidden("Only the organizer, owners, and admins can delete this event")
  }
  const now = new Date().toISOString()
  const result = await collection().updateOne(
    { _id: event._id, deletedAt: null },
    {
      $set: { deletedAt: now, updatedAt: now },
      $push: { history: { $each: [{ action: "deleted", userId: req.user.id, userName: req.user.name, detail: "", createdAt: now }], $slice: -50 } },
    },
  )
  if (!result.matchedCount) throw ApiError.notFound("Event not found")
  getIO().to(`project:${event.projectId}`).emit("calendar-event-deleted", { _id: event._id.toString(), projectId: event.projectId })
  return ApiResponse.success(res, { success: true })
}

export async function respondToEvent(req: Request, res: Response) {
  await assertActiveProject(req.params.id, req.user.id, true)
  const event = await findEvent(req.params.id, req.params.eventId)
  const { response } = req.body
  assertResponse(response)
  if (!event.attendees.some((attendee) => attendee.userId === req.user.id)) throw ApiError.forbidden("You are not invited to this event")
  if (event.organizerId === req.user.id) throw ApiError.badRequest("Organizers always attend their own events")
  const now = new Date().toISOString()
  // Responses do not bump the revision, so answering never invalidates an organizer's open edit.
  const updated = await collection().findOneAndUpdate(
    { _id: event._id, deletedAt: null, "attendees.userId": req.user.id },
    {
      $set: { "attendees.$.response": response, "attendees.$.respondedAt": now, updatedAt: now },
      $push: { history: { $each: [{ action: "responded", userId: req.user.id, userName: req.user.name, detail: response, createdAt: now }], $slice: -50 } },
    },
    { returnDocument: "after" },
  )
  if (!updated) throw ApiError.notFound("Event not found")
  broadcast(updated)
  return ApiResponse.success(res, present(updated))
}
