import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { after, before, beforeEach, test } from "node:test"
import type { NextFunction, Request, Response } from "express"
import { ObjectId } from "mongodb"
import { MongoMemoryReplSet } from "mongodb-memory-server"

// Disposable single-node replica set (transactions), never the configured DB.
const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
process.env.MONGODB_URI = mongo.getUri("member-removal-tests")
process.env.NODE_ENV = "test"
process.env.INTERNAL_API_SECRET = "isolated-test-secret"
const { connectDB, disconnectDB, getDB } = await import("../src/config/db.js")
const { initSocket } = await import("../src/config/socket.js")
const { createProject } = await import("../src/controllers/project.controller.js")
const { getRemovalImpact, removeMember } = await import("../src/controllers/member.controller.js")
const { createConversation } = await import("../src/controllers/conversation.controller.js")
const { projectAccess } = await import("../src/middleware/projectAccess.js")
const io = initSocket(createServer())
before(async () => { await connectDB() })
after(async () => { io.close(); await disconnectDB(); await mongo.stop() })
beforeEach(async () => {
  for (const name of ["projects", "channels", "conversations", "documents", "tasks", "calendar_events", "invitations", "automations", "audit_events"])
    await getDB().collection(name).deleteMany({})
})

const person = (id: string) => ({ id, name: id[0].toUpperCase() + id.slice(1), email: `${id}@example.test`, image: null })
const owner = person("owner")
async function call(handler: (req: Request, res: Response) => Promise<unknown>, body: Record<string, unknown> = {}, params: Record<string, string> = {}, actor = owner) {
  let payload: any
  const res = { status() { return this }, json(value: unknown) { payload = value; return this } } as unknown as Response
  await handler({ body, params, query: {}, user: actor } as unknown as Request, res)
  return payload?.data ?? payload
}
const db = () => getDB()
const hour = 3_600_000
const iso = (offset: number) => new Date(Date.now() + offset).toISOString()

/** Owner plus alice (admin), bob (member), carol (client), dave (viewer). */
async function project() {
  await call(createProject, { name: "Acme retainer", identifier: "ACME", icon: "rocket", projectType: "client", seatLimit: 10, accessExpiresAt: iso(30 * 24 * hour) })
  const p = (await db().collection("projects").findOne({ identifier: "ACME" }))!
  const extra = [["alice", "admin"], ["bob", "member"], ["carol", "client"], ["dave", "viewer"]].map(([id, role]) => ({
    userId: id, name: person(id).name, email: person(id).email, avatar: null, role, joinedAt: iso(-hour),
  }))
  await db().collection("projects").updateOne({ _id: p._id }, { $push: { members: { $each: extra } } } as any)
  return p._id.toString()
}
const remove = (projectId: string, userId: string, actor = owner, options: Record<string, unknown> = {}) =>
  call(removeMember, { operationId: randomUUID(), transferTo: actor.id === userId ? "owner" : actor.id, openTasks: "reassign", cancelInvitations: true, ...options }, { id: projectId, userId }, actor)
const members = async (projectId: string) =>
  ((await db().collection("projects").findOne({ _id: new ObjectId(projectId) }))!.members as { userId: string }[]).map((m) => m.userId)

/** Everything bob touches, plus controls that must not change. */
async function bobsWork(projectId: string) {
  const collab = (id: string, access = "edit") => ({ userId: id, name: id, email: `${id}@example.test`, access })
  const docs = await db().collection("documents").insertMany([
    { projectId, type: "notebook", name: "Client call notes", ownerId: "bob", ownerName: "Bob", collaborators: [collab("bob", "admin"), collab("alice")], sharing: { visibility: "private" }, savedBy: ["bob"], versions: [], deletedAt: null },
    { projectId, type: "design", name: "Old moodboard", ownerId: "bob", ownerName: "Bob", collaborators: [collab("bob", "admin")], sharing: { visibility: "private" }, savedBy: [], versions: [], deletedAt: iso(-hour) },
    { projectId, type: "notebook", name: "Pricing", ownerId: "alice", ownerName: "Alice", collaborators: [collab("alice", "admin"), collab("bob"), collab("owner")], sharing: { visibility: "private" }, savedBy: ["bob", "alice"], accessRequests: [{ userId: "bob" }], versions: [], deletedAt: null },
    { projectId, type: "notebook", name: "Untouched", ownerId: "alice", ownerName: "Alice", collaborators: [collab("alice", "admin")], sharing: { visibility: "project" }, savedBy: [], versions: [], deletedAt: null },
  ])
  const tasks = await db().collection("tasks").insertMany([
    { projectId, title: "Send proposal", status: "in_progress", assigneeId: "bob", assigneeName: "Bob", deletedAt: null, activity: [] },
    { projectId, title: "Kickoff", status: "done", assigneeId: "bob", assigneeName: "Bob", deletedAt: null, activity: [] },
    { projectId, title: "Alice's task", status: "todo", assigneeId: "alice", assigneeName: "Alice", deletedAt: null, activity: [] },
  ])
  const channels = await db().collection("channels").insertMany([
    { projectId, name: "deal-room", type: "private", createdBy: "alice", members: ["alice", "bob"], isArchived: false },
    { projectId, name: "bob-scratch", type: "private", createdBy: "bob", members: ["bob"], isArchived: false },
  ])
  const conversations = await db().collection("conversations").insertMany([
    { projectId, type: "direct", participants: [{ userId: "bob", name: "Bob" }, { userId: "alice", name: "Alice" }] },
    { projectId, type: "group", participants: [{ userId: "bob", name: "Bob" }, { userId: "alice", name: "Alice" }, { userId: "owner", name: "Owner" }] },
  ])
  const attendee = (id: string, response = "pending") => ({ userId: id, name: id, email: "", response, respondedAt: null })
  const events = await db().collection("calendar_events").insertMany([
    { projectId, title: "Client review", organizerId: "bob", organizerName: "Bob", attendees: [attendee("bob", "accepted"), attendee("carol", "accepted"), attendee("owner")], searchStart: iso(hour), searchEnd: iso(2 * hour), deletedAt: null },
    { projectId, title: "Standup", organizerId: "alice", organizerName: "Alice", attendees: [attendee("alice", "accepted"), attendee("bob", "accepted")], searchStart: iso(hour), searchEnd: iso(2 * hour), deletedAt: null },
    { projectId, title: "Last week's demo", organizerId: "bob", organizerName: "Bob", attendees: [attendee("bob", "accepted")], searchStart: iso(-48 * hour), searchEnd: iso(-47 * hour), deletedAt: null },
  ])
  await db().collection("invitations").insertMany([
    { projectId, status: "pending", invitedBy: { userId: "bob" }, invitee: { email: "new@example.test" } },
    { projectId, status: "pending", invitedBy: { userId: "alice" }, invitee: { email: "other@example.test" } },
  ])
  await db().collection("automations").insertOne({ projectId, createdBy: "alice", actions: [{ type: "auto-assign", config: { userId: "bob" } }] })
  return { docs: Object.values(docs.insertedIds), tasks: Object.values(tasks.insertedIds), channels: Object.values(channels.insertedIds), conversations: Object.values(conversations.insertedIds), events: Object.values(events.insertedIds) }
}

test("the impact preview counts everything and offers only internal recipients", async () => {
  const projectId = await project()
  await bobsWork(projectId)
  const preview = await call(getRemovalImpact, {}, { id: projectId, userId: "bob" })
  assert.deepEqual(preview.impact, {
    ownedDocuments: 2, privateDocuments: 1, sharedDocuments: 1, openTasks: 1, closedTasks: 1, privateChannels: 2, soleMemberChannels: 1,
    directConversations: 1, groupConversations: 1, organizedEvents: 1, attendingEvents: 1, sentInvitations: 1, referencingAutomations: 1,
  })
  assert.deepEqual(preview.recipients.map((r: { userId: string }) => r.userId).sort(), ["alice", "owner"])
  assert.equal(preview.defaultRecipient, "owner")
})

test("removing a member revokes access everywhere without losing or orphaning work", async () => {
  const projectId = await project()
  const ids = await bobsWork(projectId)
  const result = await remove(projectId, "bob", owner, { transferTo: "alice" })
  assert.deepEqual(result.applied, {
    documentsTransferred: 2, documentSharesRevoked: 1, tasksReassigned: 1, tasksUnassigned: 0, privateChannelsLeft: 2,
    privateChannelsTransferred: 1, directConversationsClosed: 1, groupConversationsLeft: 1, eventsReorganized: 1, eventsLeft: 1, invitationsCancelled: 1,
  })

  const p = (await db().collection("projects").findOne({ _id: new ObjectId(projectId) }))!
  assert.ok(!p.members.some((m: { userId: string }) => m.userId === "bob"))
  assert.deepEqual(
    { userId: p.formerMembers[0].userId, role: p.formerMembers[0].role, removedBy: p.formerMembers[0].removedBy, reason: p.formerMembers[0].reason },
    { userId: "bob", role: "member", removedBy: "owner", reason: "removed" },
  )

  const [notes, moodboard, pricing, untouched] = await Promise.all(ids.docs.map((_id) => db().collection("documents").findOne({ _id })))
  assert.equal(notes!.ownerId, "alice")
  assert.equal(notes!.sharing.visibility, "private", "transfer does not widen visibility")
  assert.deepEqual(notes!.collaborators.map((c: { userId: string; access: string }) => `${c.userId}:${c.access}`), ["alice:admin"])
  assert.equal(notes!.versions.at(-1).action, "ownership-transferred")
  assert.equal(moodboard!.ownerId, "alice", "trashed files transfer too and stay restorable")
  assert.notEqual(moodboard!.deletedAt, null)
  assert.deepEqual(pricing!.collaborators.map((c: { userId: string }) => c.userId), ["alice", "owner"])
  assert.deepEqual(pricing!.savedBy, ["alice"])
  assert.deepEqual(pricing!.accessRequests, [])
  assert.equal(pricing!.ownerId, "alice")
  assert.deepEqual(untouched!.collaborators.map((c: { userId: string }) => c.userId), ["alice"])

  const [open, done, alices] = await Promise.all(ids.tasks.map((_id) => db().collection("tasks").findOne({ _id })))
  assert.equal(open!.assigneeId, "alice")
  assert.deepEqual([open!.activity[0].from, open!.activity[0].to, open!.activity[0].reason], ["bob", "alice", "member-removed"])
  assert.equal(done!.assigneeId, "bob", "finished work keeps its historical assignee")
  assert.equal(alices!.activity.length, 0)

  const [dealRoom, scratch] = await Promise.all(ids.channels.map((_id) => db().collection("channels").findOne({ _id })))
  assert.deepEqual(dealRoom!.members, ["alice"])
  assert.deepEqual([scratch!.members, scratch!.createdBy], [["alice"], "alice"], "an emptied private channel stays reachable")

  const [dm, group] = await Promise.all(ids.conversations.map((_id) => db().collection("conversations").findOne({ _id })))
  assert.equal(dm!.readOnly, true)
  assert.equal(dm!.participants.length, 2, "DM history keeps both people")
  assert.deepEqual(group!.participants.map((x: { userId: string }) => x.userId), ["alice", "owner"])
  assert.equal(group!.formerParticipants[0].userId, "bob")

  const [review, standup, past] = await Promise.all(ids.events.map((_id) => db().collection("calendar_events").findOne({ _id })))
  assert.equal(review!.organizerId, "alice")
  assert.deepEqual(review!.attendees.map((a: { userId: string; response: string }) => `${a.userId}:${a.response}`), ["alice:accepted", "carol:accepted", "owner:pending"])
  assert.deepEqual(standup!.attendees.map((a: { userId: string }) => a.userId), ["alice"])
  assert.equal(past!.organizerId, "bob", "past events are history")

  assert.deepEqual((await db().collection("invitations").find({}).sort({ _id: 1 }).toArray()).map((i) => i.status), ["cancelled", "pending"])
  const audit = await db().collection("audit_events").find({}).toArray()
  assert.equal(audit.length, 1)
  assert.equal(audit[0].type, "project.member-removed")
  assert.equal(audit[0].applied.documentsTransferred, 2)
})

test("a removed member is denied by every project route immediately", async () => {
  const projectId = await project()
  const { docs } = await bobsWork(projectId)
  await remove(projectId, "bob")
  for (const [method, path] of [["GET", `/projects/${projectId}`], ["GET", `/documents/${docs[0]}`], ["POST", `/projects/${projectId}/events`]]) {
    const error = await new Promise<unknown>((resolve) => {
      projectAccess({ method, path, body: {}, query: {}, user: person("bob") } as unknown as Request, {} as Response, resolve as NextFunction)
    })
    assert.equal((error as { statusCode?: number })?.statusCode, 403, `${method} ${path}`)
  }
})

test("only permitted people can remove whom, and files never go to clients", async () => {
  const projectId = await project()
  const alice = person("alice"), bob = person("bob"), carol = person("carol")
  await assert.rejects(remove(projectId, "owner", alice), { statusCode: 400 })
  await assert.rejects(remove(projectId, "owner", owner, { transferTo: "alice" }), { statusCode: 400 })
  await assert.rejects(remove(projectId, "alice", alice, { transferTo: "bob" }), { statusCode: 400 }, "leaving sends files to the owner")
  const otherAdmin = { userId: "erin", name: "Erin", email: "erin@example.test", avatar: null, role: "admin", joinedAt: iso(0) }
  await db().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $push: { members: otherAdmin } } as any)
  await assert.rejects(remove(projectId, "erin", alice), { statusCode: 403 }, "admins can't remove admins")
  await assert.rejects(remove(projectId, "dave", bob, { transferTo: "bob" }), { statusCode: 403 }, "members can't remove others")
  await assert.rejects(remove(projectId, "bob", owner, { transferTo: "carol" }), { statusCode: 400 }, "no transfer to a client")
  await assert.rejects(remove(projectId, "bob", owner, { transferTo: "bob" }), { statusCode: 400 })
  assert.deepEqual((await members(projectId)).sort(), ["alice", "bob", "carol", "dave", "erin", "owner"])

  await remove(projectId, "dave", alice)
  await remove(projectId, "carol", carol)
  assert.deepEqual((await members(projectId)).sort(), ["alice", "bob", "erin", "owner"])
  const left = (await db().collection("projects").findOne({ _id: new ObjectId(projectId) }))!.formerMembers
  assert.deepEqual(left.map((m: { userId: string; reason: string }) => `${m.userId}:${m.reason}`), ["dave:removed", "carol:left"])
})

test("offboarding works after the engagement has ended", async () => {
  const projectId = await project()
  await db().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { status: "completed", accessExpiresAt: iso(-hour) } })
  await remove(projectId, "carol")
  assert.ok(!(await members(projectId)).includes("carol"))
})

test("open tasks can be left unassigned instead", async () => {
  const projectId = await project()
  const { tasks } = await bobsWork(projectId)
  const result = await remove(projectId, "bob", owner, { openTasks: "unassign" })
  assert.equal(result.applied.tasksUnassigned, 1)
  const task = (await db().collection("tasks").findOne({ _id: tasks[0] }))!
  assert.deepEqual([task.assigneeId, task.assigneeName, task.activity[0].to], [null, null, null])
})

test("retries are idempotent, conflicting reuse is refused, and concurrent duplicates apply once", async () => {
  const projectId = await project()
  await bobsWork(projectId)
  const body = { operationId: randomUUID(), transferTo: "owner", openTasks: "reassign", cancelInvitations: true }
  const params = { id: projectId, userId: "bob" }
  const results = await Promise.allSettled(Array.from({ length: 4 }, () => call(removeMember, body, params)))
  assert.ok(results.every((r) => r.status === "fulfilled"), JSON.stringify(results.filter((r) => r.status === "rejected")))
  const replay = await call(removeMember, body, params)
  assert.equal(replay.duplicate, true)
  assert.equal(replay.applied.documentsTransferred, 2)
  await assert.rejects(call(removeMember, { ...body, openTasks: "unassign" }, params), { statusCode: 409 })

  const p = (await db().collection("projects").findOne({ _id: new ObjectId(projectId) }))!
  assert.equal(p.formerMembers.length, 1)
  assert.equal(await db().collection("audit_events").countDocuments(), 1)
  const task = (await db().collection("tasks").findOne({ title: "Send proposal" }))!
  assert.equal(task.activity.length, 1, "one transaction applied")
})

test("re-inviting is a clean slate except for reopening a shared DM", async () => {
  const projectId = await project()
  const { docs, conversations } = await bobsWork(projectId)
  await remove(projectId, "bob", owner, { transferTo: "alice" })
  await db().collection("projects").updateOne(
    { _id: new ObjectId(projectId) },
    { $push: { members: { userId: "bob", name: "Bob", email: "bob@example.test", avatar: null, role: "member", joinedAt: iso(0) } } } as any,
  )
  const pricing = (await db().collection("documents").findOne({ _id: docs[2] }))!
  assert.ok(!pricing.collaborators.some((c: { userId: string }) => c.userId === "bob"), "old private shares are not restored")
  const dm = await call(createConversation, { projectId, participantIds: ["alice"] }, {}, person("bob"))
  assert.equal(dm._id, conversations[0].toString())
  assert.equal((await db().collection("conversations").findOne({ _id: conversations[0] }))!.readOnly, undefined)
})
