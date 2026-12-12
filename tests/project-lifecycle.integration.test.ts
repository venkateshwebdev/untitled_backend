import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, before, beforeEach, test } from "node:test"
import type { Request, Response } from "express"
import { ObjectId } from "mongodb"
import { MongoMemoryReplSet } from "mongodb-memory-server"

// Always use a disposable local server, never the application's configured DB.
const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
process.env.MONGODB_URI = mongo.getUri("project-lifecycle-tests")
process.env.NODE_ENV = "test"
process.env.INTERNAL_API_SECRET = "isolated-test-secret"
const { connectDB, disconnectDB, getDB } = await import("../src/config/db.js")
const { initSocket } = await import("../src/config/socket.js")
const { createProject, updateProject } = await import("../src/controllers/project.controller.js")
const { sendInvitation, respondToInvitation } = await import("../src/controllers/invitation.controller.js")
const { createDeliverable, updateDeliverable } = await import("../src/controllers/deliverable.controller.js")
const io = initSocket(createServer())
before(async () => { await connectDB() })
after(async () => { io.close(); await disconnectDB(); await mongo.stop() })
beforeEach(async () => {
  for (const name of ["projects", "channels", "invitations", "deliverables", "automations", "command_receipts", "audit_events"]) await getDB().collection(name).deleteMany({})
})

const owner = { id: "owner", name: "Client Owner", email: "owner@example.test", image: null }
const user = (id: string) => ({ id, name: id, email: `${id}@example.test`, image: null })
async function call(handler: (req: Request, res: Response) => Promise<unknown>, body: Record<string, unknown> = {}, params: Record<string, string> = {}, actor = owner) {
  let payload: any
  const res = { status() { return this }, json(value: unknown) { payload = value; return this } } as unknown as Response
  await handler({ body, params, query: {}, user: actor } as unknown as Request, res)
  return payload
}

async function project(seats = 3) {
  await call(createProject, { name: "Client launch", identifier: "TEST", icon: "rocket", projectType: "client", seatLimit: seats, accessExpiresAt: new Date(Date.now() + 86400000).toISOString() })
  return (await getDB().collection("projects").findOne({ identifier: "TEST" }))!
}
async function invite(projectId: string, id: string, role = "member") {
  await call(sendInvitation, { projectId, email: user(id).email, role })
  return (await getDB().collection("invitations").findOne({ "invitee.email": user(id).email }))!
}

test("new projects have owner-inclusive capacity and a finite access period", async () => {
  const p = await project()
  assert.equal(p.seatLimit, 3)
  assert.equal(p.members.length, 1)
  assert.ok(Date.parse(p.accessExpiresAt) > Date.now())
  assert.equal(await getDB().collection("channels").countDocuments({ projectId: p._id.toString() }), 1)
})

test("concurrent invitations cannot oversubscribe the final project seat", async () => {
  const p = await project(2)
  const invitations = await Promise.all([invite(p._id.toString(), "alice"), invite(p._id.toString(), "bob")])
  const results = await Promise.allSettled(invitations.map((invitation, index) => call(respondToInvitation, { action: "accept" }, { id: invitation._id.toString() }, user(index ? "bob" : "alice"))))
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1)
  const updated = (await getDB().collection("projects").findOne({ _id: p._id }))!
  assert.equal(updated.members.length, 2)
  assert.equal(await getDB().collection("invitations").countDocuments({ status: "accepted" }), 1)
  assert.equal(await getDB().collection("invitations").countDocuments({ status: "pending" }), 1)
})

test("duplicate concurrent accept requests never duplicate a member", async () => {
  const p = await project()
  const invitation = await invite(p._id.toString(), "alice")
  await Promise.allSettled(Array.from({ length: 5 }, () => call(respondToInvitation, { action: "accept" }, { id: invitation._id.toString() }, user("alice"))))
  const updated = (await getDB().collection("projects").findOne({ _id: p._id }))!
  assert.equal(updated.members.filter((member: { userId: string }) => member.userId === "alice").length, 1)
  assert.equal((await getDB().collection("invitations").findOne({ _id: invitation._id }))!.status, "accepted")
})

test("expired projects reject invitation acceptance without consuming it", async () => {
  const p = await project()
  const invitation = await invite(p._id.toString(), "alice")
  await getDB().collection("projects").updateOne({ _id: p._id }, { $set: { accessExpiresAt: new Date(0).toISOString() } })
  await assert.rejects(call(respondToInvitation, { action: "accept" }, { id: invitation._id.toString() }, user("alice")), { statusCode: 403 })
  assert.equal((await getDB().collection("invitations").findOne({ _id: invitation._id }))!.status, "pending")
})

test("owner role injection and nonowner lifecycle changes are forbidden", async () => {
  const p = await project()
  await assert.rejects(invite(p._id.toString(), "alice", "owner"), { statusCode: 400 })
  await getDB().collection("projects").updateOne({ _id: p._id }, { $push: { members: { userId: "admin", role: "admin" } } } as any)
  await assert.rejects(call(updateProject, { seatLimit: 10 }, { id: p._id.toString() }, user("admin")), { statusCode: 403 })
  await assert.rejects(call(updateProject, { seatLimit: 1 }, { id: p._id.toString() }), { statusCode: 400 })
  await getDB().collection("projects").updateOne({ _id: p._id }, { $set: { status: "completed" } })
  await assert.rejects(call(updateProject, { name: "Changed after closure" }, { id: p._id.toString() }), { statusCode: 403 })
  await call(updateProject, { status: "active" }, { id: p._id.toString() })
  assert.equal((await getDB().collection("projects").findOne({ _id: p._id }))!.status, "active")
})

test("delivery decisions are recorded once and cannot cross project boundaries", async () => {
  const p = await project()
  const projectId = p._id.toString()
  await getDB().collection("projects").updateOne({ _id: p._id }, { $push: { members: { userId: "alice", role: "member" } } } as any)
  await call(createDeliverable, { title: "Responsive landing page", description: "Desktop and mobile layouts" }, { id: projectId }, user("alice"))
  const delivery = (await getDB().collection("deliverables").findOne({ projectId }))!
  const params = { id: projectId, deliverableId: delivery._id.toString() }
  await call(updateDeliverable, { status: "submitted" }, params, user("alice"))
  await assert.rejects(call(updateDeliverable, { status: "approved" }, params, user("alice")), { statusCode: 403 })
  const reviews = await Promise.allSettled([
    call(updateDeliverable, { status: "approved", note: "Ready for launch" }, params),
    call(updateDeliverable, { status: "changes_requested", note: "Adjust mobile spacing" }, params),
  ])
  assert.equal(reviews.filter((result) => result.status === "fulfilled").length, 1)
  const updated = (await getDB().collection("deliverables").findOne({ _id: delivery._id }))!
  assert.equal(updated.history.length, 3)
  assert.equal(updated.revision, 3)
  const otherId = new ObjectId()
  await getDB().collection("projects").insertOne({ _id: otherId, status: "active", deletedAt: null, members: [{ userId: "owner", role: "owner" }] })
  await assert.rejects(call(updateDeliverable, { status: "approved" }, { ...params, id: otherId.toString() }), { statusCode: 404 })
})