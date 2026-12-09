import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, before, beforeEach, test } from "node:test"
import type { Request, Response } from "express"
import { ObjectId } from "mongodb"
import { MongoMemoryServer } from "mongodb-memory-server"

// Always use a disposable local server, never the application's configured DB.
const mongo = await MongoMemoryServer.create()
process.env.MONGODB_URI = mongo.getUri("calendar-tests")
process.env.NODE_ENV = "test"
process.env.INTERNAL_API_SECRET = "isolated-test-secret"
const { connectDB, disconnectDB, getDB } = await import("../src/config/db.js")
const { initSocket } = await import("../src/config/socket.js")
const { createEvent, deleteEvent, listEvents, respondToEvent, updateEvent } = await import("../src/controllers/calendar.controller.js")
const { searchBounds, validateSchedule, validateWorkingHours } = await import("../src/utils/calendarPolicy.js")
const io = initSocket(createServer())
before(async () => { await connectDB() })
after(async () => { io.close(); await disconnectDB(); await mongo.stop() })

const user = (id: string) => ({ id, name: id, email: `${id}@example.test`, image: null })
const roles: Record<string, string> = { owner: "owner", admin: "admin", alice: "member", bob: "member", carol: "client", vera: "viewer" }
let projectId = ""

beforeEach(async () => {
  for (const name of ["projects", "calendar_events", "tasks"]) await getDB().collection(name).deleteMany({})
  const result = await getDB().collection("projects").insertOne({
    name: "Launch", status: "active", deletedAt: null,
    accessExpiresAt: new Date(Date.now() + 86400000).toISOString(),
    members: Object.entries(roles).map(([userId, role]) => ({ userId, role, name: userId, email: `${userId}@example.test` })),
  })
  projectId = result.insertedId.toString()
})

async function call(handler: (req: Request, res: Response) => Promise<unknown>, actor: string, body: Record<string, unknown> = {}, params: Record<string, string> = {}, query: Record<string, string> = {}) {
  let payload: any
  let status = 200
  const res = { status(code: number) { status = code; return this }, json(value: unknown) { payload = value; return this } } as unknown as Response
  await handler({ body, params: { id: projectId, ...params }, query, user: user(actor) } as unknown as Request, res)
  return { payload, status }
}

const meeting = (overrides: Record<string, unknown> = {}) => ({
  title: "Sprint review", allDay: false, timeZone: "Asia/Kolkata",
  start: "2026-12-10T05:30:00.000Z", end: "2026-12-10T06:30:00.000Z",
  attendeeIds: ["bob", "carol"], ...overrides,
})

test("schedule validation rejects inverted, overlong, and unknown-zone events", () => {
  assert.throws(() => validateSchedule(meeting({ end: "2026-12-10T05:00:00.000Z" })), { statusCode: 400 })
  assert.throws(() => validateSchedule(meeting({ timeZone: "Mars/Olympus" })), { statusCode: 400 })
  assert.throws(() => validateSchedule({ allDay: true, start: "2026-12-10", end: "2026-12-10", timeZone: "UTC" }), { statusCode: 400 })
  assert.throws(() => validateSchedule({ allDay: true, start: "2026-02-30", end: "2026-03-02", timeZone: "UTC" }), { statusCode: 400 })
  assert.throws(() => validateSchedule(meeting({ end: "2026-12-12T06:30:00.000Z", recurrence: { frequency: "daily" } })), { statusCode: 400 })
  const repeating = validateSchedule(meeting({ recurrence: { frequency: "weekdays", until: null } }))
  assert.equal(searchBounds(repeating).searchEnd, "9999-12-31T00:00:00.000Z")
})

test("team members schedule meetings; organizer accepts and invitees start pending", async () => {
  const { payload, status } = await call(createEvent, "alice", meeting())
  assert.equal(status, 201)
  assert.deepEqual(payload.attendees.map((a: any) => [a.userId, a.response]), [["alice", "accepted"], ["bob", "pending"], ["carol", "pending"]])
  assert.equal(payload.revision, 1)
  assert.equal(payload.searchStart, undefined)
  for (const actor of ["carol", "vera"]) await assert.rejects(call(createEvent, actor, meeting()), { statusCode: 403 })
  await assert.rejects(call(createEvent, "alice", meeting({ attendeeIds: ["outsider"] })), { statusCode: 400 })
})

test("a retried create with the same operation ID schedules the event once", async () => {
  const operationId = "op-12345678"
  const results = await Promise.all([1, 2, 3].map(() => call(createEvent, "alice", meeting({ operationId }))))
  assert.equal(new Set(results.map((result) => result.payload._id)).size, 1)
  assert.equal(await getDB().collection("calendar_events").countDocuments({}), 1)
})

test("range listing finds single, all-day, and open-ended repeating events only when they overlap", async () => {
  await call(createEvent, "alice", meeting())
  await call(createEvent, "alice", { title: "Offsite", allDay: true, start: "2026-12-20", end: "2026-12-22", timeZone: "UTC" })
  await call(createEvent, "alice", meeting({ title: "Standup", start: "2026-11-02T04:00:00.000Z", end: "2026-11-02T04:15:00.000Z", recurrence: { frequency: "weekdays", until: null } }))
  const titles = async (from: string, to: string) =>
    (await call(listEvents, "vera", {}, {}, { from, to })).payload.data.map((event: any) => event.title).sort()
  assert.deepEqual(await titles("2026-12-07T00:00:00.000Z", "2026-12-14T00:00:00.000Z"), ["Sprint review", "Standup"])
  assert.deepEqual(await titles("2026-12-21T00:00:00.000Z", "2026-12-28T00:00:00.000Z"), ["Offsite", "Standup"])
  assert.deepEqual(await titles("2026-10-01T00:00:00.000Z", "2026-10-08T00:00:00.000Z"), [])
  await assert.rejects(call(listEvents, "alice", {}, {}, { from: "2026-01-01T00:00:00.000Z", to: "2028-01-01T00:00:00.000Z" }), { statusCode: 400 })
})

test("edits require the current revision and rescheduling asks invitees again", async () => {
  const { payload: created } = await call(createEvent, "alice", meeting())
  const params = { eventId: created._id }
  await call(respondToEvent, "bob", { response: "accepted" }, params)
  const renamed = (await call(updateEvent, "alice", { revision: 1, title: "Sprint demo" }, params)).payload
  assert.equal(renamed.revision, 2)
  assert.equal(renamed.attendees.find((a: any) => a.userId === "bob").response, "accepted")
  await assert.rejects(call(updateEvent, "alice", { revision: 1, title: "Stale" }, params), { statusCode: 409 })
  const moved = (await call(updateEvent, "alice", { revision: 2, start: "2026-12-11T05:30:00.000Z", end: "2026-12-11T06:30:00.000Z" }, params)).payload
  assert.equal(moved.attendees.find((a: any) => a.userId === "bob").response, "pending")
  assert.equal(moved.history.at(-1).action, "rescheduled")
  const concurrent = await Promise.allSettled([
    call(updateEvent, "alice", { revision: 3, title: "A" }, params),
    call(updateEvent, "admin", { revision: 3, title: "B" }, params),
  ])
  assert.equal(concurrent.filter((result) => result.status === "fulfilled").length, 1)
})

test("only organizers, owners, and admins manage events; only invitees respond", async () => {
  const { payload: created } = await call(createEvent, "alice", meeting())
  const params = { eventId: created._id }
  await assert.rejects(call(updateEvent, "bob", { revision: 1, title: "Mine now" }, params), { statusCode: 403 })
  await assert.rejects(call(updateEvent, "carol", { revision: 1, title: "Client edit" }, params), { statusCode: 403 })
  assert.equal((await call(updateEvent, "owner", { revision: 1, title: "Owner edit" }, params)).payload.title, "Owner edit")
  assert.equal((await call(respondToEvent, "carol", { response: "tentative" }, params)).payload.attendees.find((a: any) => a.userId === "carol").response, "tentative")
  await assert.rejects(call(respondToEvent, "admin", { response: "accepted" }, params), { statusCode: 403 })
  await assert.rejects(call(respondToEvent, "bob", { response: "maybe" }, params), { statusCode: 400 })
  await assert.rejects(call(deleteEvent, "bob", {}, params), { statusCode: 403 })
  await call(deleteEvent, "admin", {}, params)
  await assert.rejects(call(updateEvent, "alice", { revision: 2, title: "Gone" }, params), { statusCode: 404 })
  const list = await call(listEvents, "alice", {}, {}, { from: "2026-12-01T00:00:00.000Z", to: "2026-12-31T00:00:00.000Z" })
  assert.equal(list.payload.data.length, 0)
})

test("events and linked tasks never cross project boundaries", async () => {
  const otherProject = new ObjectId()
  await getDB().collection("projects").insertOne({ _id: otherProject, status: "active", deletedAt: null, members: [{ userId: "alice", role: "owner" }] })
  const foreignTask = await getDB().collection("tasks").insertOne({ projectId: otherProject.toString(), title: "Elsewhere", deletedAt: null })
  await assert.rejects(call(createEvent, "alice", meeting({ taskId: foreignTask.insertedId.toString() })), { statusCode: 400 })
  const { payload: created } = await call(createEvent, "alice", meeting())
  await assert.rejects(call(updateEvent, "alice", { revision: 1, title: "Moved" }, { id: otherProject.toString(), eventId: created._id }), { statusCode: 404 })
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { status: "completed" } })
  await assert.rejects(call(createEvent, "alice", meeting()), { statusCode: 403 })
  assert.equal((await call(listEvents, "alice", {}, {}, { from: "2026-12-01T00:00:00.000Z", to: "2026-12-31T00:00:00.000Z" })).payload.data.length, 1)
})

test("project working hours are optional and validated", () => {
  assert.equal(validateWorkingHours(null), null)
  assert.deepEqual(validateWorkingHours({ days: [5, 1, 1, 3], start: "09:30", end: "18:00" }), { days: [1, 3, 5], start: "09:30", end: "18:00" })
  for (const bad of [{}, [], "9-5", { days: [], start: "09:00", end: "17:00" }, { days: [7], start: "09:00", end: "17:00" },
    { days: [1], start: "18:00", end: "09:00" }, { days: [1], start: "9:00", end: "17:00" }]) {
    assert.throws(() => validateWorkingHours(bad), { statusCode: 400 })
  }
})
