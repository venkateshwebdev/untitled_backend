import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, beforeEach, mock, test } from "node:test"
import { MongoClient, ObjectId } from "mongodb"
import type { Request, Response } from "express"

// Exercise production middleware/listeners against an in-memory database double;
// no MongoDB service or socket client dependency is needed.
process.env.NODE_ENV = "test"
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/authorization-tests"
process.env.ALLOW_INSECURE_DEV_AUTH = "true"
// Empty, not deleted: config/env.ts runs dotenv, which would reload a local .env value.
process.env.INTERNAL_API_SECRET = ""

type Row = Record<string, any>
const rows = new Map<string, Row[]>()
const writes: { collection: string; query?: Row; value: Row }[] = []
let afterWrite: (() => void) | undefined
const id = (n: number) => n.toString(16).padStart(24, "0")
const projectId = id(1)
const otherProjectId = id(2)
const resourceId = id(3)
const otherResourceId = id(4)

function equal(a: unknown, b: unknown): boolean {
  return a instanceof ObjectId || b instanceof ObjectId ? String(a) === String(b) : a === b
}
function matches(row: Row, query: Row): boolean {
  return Object.entries(query).every(([key, value]) => {
    if (key === "$expr") return true
    const actual = key.split(".").reduce<any>((value, field) =>
      Array.isArray(value) ? value.map((entry) => entry?.[field]) : value?.[field], row)
    if (value === null) return actual == null
    if (value && typeof value === "object" && !(value instanceof ObjectId)) {
      if ("$in" in value) return value.$in.some((v: unknown) => equal(actual, v))
      if ("$all" in value) return value.$all.every((v: unknown) => actual?.includes(v))
    }
    return Array.isArray(actual) ? actual.includes(value) : equal(actual, value)
  })
}
const fakeDB = {
  databaseName: "in-memory-authorization-tests",
  collection(name: string) {
    const collection = rows.get(name) ?? []
    rows.set(name, collection)
    return {
      createIndex: async () => "test-index",
      findOne: async (query: Row) => collection.find((row) => matches(row, query)) ?? null,
      find(query: Row) {
        let found = collection.filter((row) => matches(row, query))
        return {
          limit(n: number) { found = found.slice(0, n); return this },
          toArray: async () => found,
        }
      },
      async insertOne(value: Row) {
        writes.push({ collection: name, value })
        const insertedId = new ObjectId()
        collection.push({ ...value, _id: insertedId })
        afterWrite?.()
        return { insertedId }
      },
      async updateOne(query: Row, value: Row) {
        const row = collection.find((row) => matches(row, query))
        if (row) {
          writes.push({ collection: name, query, value })
          afterWrite?.()
        }
        return { matchedCount: row ? 1 : 0 }
      },
    }
  },
}
const connectMock = mock.method(MongoClient.prototype, "connect", async function (this: MongoClient) { return this })
const dbMock = mock.method(MongoClient.prototype, "db", () => fakeDB as any)
const { connectDB } = await import("../src/config/db.js")
await connectDB()
connectMock.mock.restore()
dbMock.mock.restore()

const { projectAccess, assertActiveProject } = await import("../src/middleware/projectAccess.js")
const { initSocket } = await import("../src/config/socket.js")
const { processEvent } = await import("../src/automation/engine.js")
const io = initSocket(createServer())
after(() => { io.close() })

function seedProject(role = "member", overrides: Row = {}): Row {
  const project = {
    _id: new ObjectId(projectId), status: "active", deletedAt: null,
    members: [{ userId: "u", role }, { userId: "peer", role: "member" }], ...overrides,
  }
  rows.set("projects", [project])
  return project
}
function seedResource(collection: string, overrides: Row = {}): Row {
  const resource = { _id: new ObjectId(resourceId), projectId, deletedAt: null, ...overrides }
  rows.set(collection, [resource])
  return resource
}
beforeEach(() => { rows.clear(); writes.length = 0; afterWrite = undefined; seedProject() })

async function request(path: string, method = "GET", body: Row = {}, query: Row = {}) {
  const req = { path, method, body, query, user: { id: "u" } } as unknown as Request
  return new Promise<unknown>((resolve) => projectAccess(req, {} as Response, (err) => resolve(err)))
}
function forbidden(error: any) { assert.equal(error?.statusCode, 403) }

test("handover reads remain allowed but inactive/expired/deleted writes fail", async () => {
  for (const override of [
    { status: "completed" }, { status: "archived" },
    { accessExpiresAt: new Date(Date.now() - 1).toISOString() },
  ]) {
    seedProject("owner", override)
    assert.equal(await request(`/projects/${projectId}`), undefined)
    forbidden(await request("/tasks", "POST", { projectId }))
  }
  seedProject("owner", { deletedAt: new Date().toISOString() })
  assert.equal((await request(`/projects/${projectId}`) as any)?.statusCode, 404)
})

test("shared assertion checks membership only when a user is supplied", async () => {
  assert.ok(await assertActiveProject(projectId))
  await assert.rejects(assertActiveProject(projectId, "outsider"), { statusCode: 403 })
  seedProject("viewer")
  assert.ok(await assertActiveProject(projectId, "u"))
  await assert.rejects(assertActiveProject(projectId, "u", true), { statusCode: 403 })
})

test("invalid lifecycle/expiry data fails closed for writes but not handover reads", async () => {
  for (const accessExpiresAt of ["not-a-date", "", {}, [], true, Infinity, new Date(0), 0]) {
    seedProject("member", { accessExpiresAt })
    assert.ok(await assertActiveProject(projectId, "u"))
    await assert.rejects(assertActiveProject(projectId, "u", true), { statusCode: 403 })
  }
  seedProject("member", { status: undefined })
  await assert.rejects(assertActiveProject(projectId, "u", true), { statusCode: 403 })
})

test("resource paths, including nested labels/cycles, override spoofed project IDs", async () => {
  seedProject("member", { status: "completed" })
  rows.get("projects")!.push({ _id: new ObjectId(otherProjectId), status: "active", members: [{ userId: "u", role: "owner" }] })
  for (const [path, collection] of [
    ["channels", "channels"], ["messages", "messages"], ["conversations", "conversations"],
    ["documents", "documents"], ["tasks", "tasks"], ["automations", "automations"],
    ["tasks/labels", "task_labels"], ["tasks/cycles", "task_cycles"],
  ]) {
    seedResource(collection)
    forbidden(await request(`/${path}/${resourceId}`, "PATCH", { projectId: otherProjectId }))
    forbidden(await request(`/${path.toUpperCase()}/${resourceId}`, "PATCH", {}, { projectId: otherProjectId }))
  }
  assert.equal((await request(`/tasks/${otherResourceId}`, "PATCH", { projectId: otherProjectId }) as any)?.statusCode, 404)
})

test("viewer cannot write; client can message/document but not task/channel/automation", async () => {
  for (const role of ["viewer", "client"]) {
    seedProject(role)
    for (const resource of ["tasks", "channels", "automations", "projects"]) {
      forbidden(await request(`/${resource}`, "POST", { projectId }))
    }
    for (const resource of ["messages", "conversations", "documents"]) {
      const result = await request(`/${resource}`, "POST", { projectId })
      if (role === "viewer") forbidden(result)
      else assert.equal(result, undefined)
    }
  }
})

test("owner lifecycle and invitations are delegated, not accidentally blocked", async () => {
  seedProject("owner", { status: "completed" })
  assert.equal(await request(`/projects/${projectId}`, "PATCH", { status: "active" }), undefined)
  assert.equal(await request(`/projects/${projectId}`, "DELETE"), undefined)
  assert.equal(await request(`/invitations/${resourceId}/accept`, "POST"), undefined)
  assert.equal(await request("/tasks", "POST"), undefined)
})

test("client delivery reviews reach their controller but inactive reviews do not", async () => {
  seedProject("client")
  assert.equal(await request(`/projects/${projectId}/deliverables/${resourceId}`, "PATCH", { status: "approved" }), undefined)
  seedProject("viewer")
  forbidden(await request(`/projects/${projectId}/deliverables/${resourceId}`, "PATCH", { status: "approved" }))
  seedProject("client", { status: "completed" })
  forbidden(await request(`/projects/${projectId}/deliverables/${resourceId}`, "PATCH", { status: "approved" }))
})

test("clients may answer calendar invitations but not manage events; viewers stay read-only", async () => {
  seedProject("client")
  assert.equal(await request(`/projects/${projectId}/events/${resourceId}/rsvp`, "POST", { response: "accepted" }), undefined)
  assert.equal(await request(`/projects/${projectId}/events`, "GET", {}, { from: "x", to: "y" }), undefined)
  forbidden(await request(`/projects/${projectId}/events`, "POST", {}))
  forbidden(await request(`/projects/${projectId}/events/${resourceId}`, "PATCH", {}))
  forbidden(await request(`/projects/${projectId}/events/${resourceId}`, "DELETE"))
  seedProject("viewer")
  forbidden(await request(`/projects/${projectId}/events/${resourceId}/rsvp`, "POST", { response: "accepted" }))
  seedProject("member")
  assert.equal(await request(`/projects/${projectId}/events`, "POST", {}), undefined)
  seedProject("member", { status: "completed" })
  forbidden(await request(`/projects/${projectId}/events`, "POST", {}))
})

test("public document ownership/collaboration never bypasses project membership", async () => {
  seedProject("member", { members: [] })
  seedResource("documents", { ownerId: "u", sharing: { visibility: "public" } })
  forbidden(await request(`/documents/${resourceId}`))
})

test("bulk update validates every task, not a supplied active project", async () => {
  seedProject("member", { status: "completed" })
  seedResource("tasks")
  forbidden(await request("/tasks/bulk-update", "POST", { taskIds: [resourceId], projectId: otherProjectId }))
  seedProject("client")
  forbidden(await request("/tasks/bulk-update", "POST", { taskIds: [resourceId] }))
  seedProject()
  assert.equal((await request("/tasks/bulk-update", "POST", { taskIds: [resourceId, otherResourceId] }) as any)?.statusCode, 404)
  assert.equal((await request("/tasks/bulk-update", "POST", { taskIds: [{ $ne: null }] }) as any)?.statusCode, 400)
  assert.equal(await request("/tasks/bulk-update", "POST", { taskIds: [resourceId, resourceId] }), undefined)
})

test("indirect message targets and read receipts cannot mask project expiry", async () => {
  seedProject("member", { status: "completed" })
  seedResource("channels", { isArchived: false })
  forbidden(await request("/messages", "POST", { channelId: resourceId, projectId: otherProjectId }))
  forbidden(await request("/messages/mark-read", "POST", { targetType: "channel", targetId: resourceId }))
  assert.equal(await request("/messages", "GET", {}, { channelId: resourceId }), undefined)
})

class FakeSocket {
  id = `socket-${Math.random()}`
  handshake = { auth: { userId: "u" } as Row }
  data: Row = {}
  rooms = new Set<string>()
  handlers = new Map<string, (data: unknown) => unknown>()
  emitted: { event: string; data: any; room?: string }[] = []
  disconnected = false
  get connected() { return !this.disconnected }
  broadcast = { emit() {} }
  on(event: string, handler: (data: unknown) => unknown) { this.handlers.set(event, handler) }
  emit(event: string, data: any) { this.emitted.push({ event, data }) }
  to(room: string) { return { emit: (event: string, data: any) => this.emitted.push({ event, data, room }) } }
  join(room: string) { this.rooms.add(room) }
  leave(room: string) { this.rooms.delete(room) }
  disconnect() { this.disconnected = true }
  async send(event: string, data: unknown) {
    this.handlers.get(event)?.(data)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}
function socket(userId = "u") {
  const socket = new FakeSocket()
  socket.handshake.auth.userId = userId
  io.sockets.listeners("connection")[0](socket as any)
  return socket
}

test("socket development auth is opt-in and production never accepts raw identities", () => {
  delete process.env.ALLOW_INSECURE_DEV_AUTH
  assert.equal(socket().disconnected, true)
  process.env.ALLOW_INSECURE_DEV_AUTH = "true"
  process.env.NODE_ENV = "production"
  assert.equal(socket().disconnected, true)
  process.env.NODE_ENV = "test"
  assert.equal(socket().disconnected, false)
})

test("socket room joins require membership even for public/owned documents", async () => {
  seedProject("member", { members: [] })
  seedResource("documents", { type: "notebook", ownerId: "u", sharing: { visibility: "public" } })
  const s = socket()
  await s.send("join-project", projectId)
  await s.send("join-task-board", projectId)
  await s.send("join-document", { docType: "notebook", docId: resourceId })
  assert.equal(s.rooms.has(`project:${projectId}`), false)
  assert.equal(s.rooms.has(`task-board:${projectId}`), false)
  assert.equal(s.rooms.has(`doc:notebook:${resourceId}`), false)
})

test("document-change checks current project role, document ACL and expiry after join", async () => {
  const project = seedProject()
  const doc = seedResource("documents", { type: "notebook", ownerId: "peer", sharing: { visibility: "project", generalAccess: "edit" } })
  const s = socket()
  const data = { docType: "notebook", docId: resourceId, change: { text: "update" } }
  await s.send("join-document", data)
  assert.ok(s.rooms.has(`doc:notebook:${resourceId}`))
  await s.send("document-change", data)
  assert.equal(s.emitted.filter((event) => event.event === "document-change").length, 1)
  for (const role of ["viewer", "member"]) {
    project.members[0].role = role
    if (role === "member") doc.sharing.generalAccess = "view"
    await s.send("document-change", data)
  }
  doc.sharing.generalAccess = "edit"
  project.accessExpiresAt = new Date(Date.now() - 1).toISOString()
  await s.send("document-change", data)
  assert.equal(s.emitted.filter((event) => event.event === "document-change").length, 1)
  assert.ok(s.rooms.has(`doc:notebook:${resourceId}`), "expired project retains handover read room")
})

test("task reorder refuses cross-project targets, viewer/client roles, expiry and malformed payloads", async () => {
  const task = seedResource("tasks")
  const s = socket()
  const payload = { projectId, taskId: resourceId, status: "in_progress", sortOrder: 1, userId: "spoofed" }
  await s.send("task-reorder", payload)
  assert.equal(s.emitted.filter((event) => event.event === "task-reordered").length, 2)
  assert.equal(s.emitted.find((event) => event.event === "task-reordered")?.data.userId, "u")
  s.emitted.length = 0
  task.projectId = otherProjectId
  await s.send("task-reorder", payload)
  task.projectId = projectId
  for (const role of ["viewer", "client"]) {
    seedProject(role)
    await s.send("task-reorder", payload)
  }
  seedProject("member", { status: "completed" })
  await s.send("task-reorder", payload)
  for (const invalid of [null, [], {}, { ...payload, sortOrder: "1" }, { ...payload, taskId: {} }]) {
    await s.send("task-reorder", invalid)
  }
  assert.equal(s.emitted.filter((event) => event.event === "task-reordered").length, 0)
})

test("Halo canonical IDs isolate same-name channels and conversations; legacy names fail closed", async () => {
  seedResource("channels", { name: "general", type: "public", isArchived: false })
  rows.get("channels")!.push({ _id: new ObjectId(otherResourceId), projectId: otherProjectId, name: "general", type: "public", isArchived: false })
  rows.get("projects")!.push({ _id: new ObjectId(otherProjectId), status: "active", members: [{ userId: "u", role: "member" }] })
  seedResource("conversations", { participants: [{ userId: "u" }, { userId: "peer" }] })
  const s = socket()
  const rooms = [`halo-channel:${resourceId}`, `halo-channel:${otherResourceId}`, `halo-conversation:${resourceId}`]
  for (const roomId of rooms) {
    await s.send("halo-join", { roomId })
    assert.ok(s.rooms.has(roomId))
  }
  assert.deepEqual(s.emitted.filter((event) => event.event === "halo-user-joined").map((event) => event.room), rooms)
  for (const roomId of ["halo-general", `halo-${resourceId}`, `halo:${resourceId}`, "halo-channel:general", {}, `halo-channel:${resourceId}:extra`]) {
    await s.send("halo-join", { roomId })
  }
  assert.equal(s.emitted.filter((event) => event.event === "halo-user-joined").length, 3)
  const hexId = "abcdefabcdefabcdefabcdef"
  rows.get("channels")!.push({ _id: new ObjectId(hexId), projectId, type: "public", isArchived: false })
  await s.send("halo-join", { roomId: `halo-channel:${hexId.toUpperCase()}` })
  assert.ok(s.rooms.has(`halo-channel:${hexId}`))
})

test("Halo admission is bounded and an unauthorized invite cannot ring a peer", async (t) => {
  seedResource("channels", { type: "public", isArchived: false })
  const roomId = `halo-channel:${resourceId}`
  const ids = Array.from({ length: 8 }, (_, index) => `bounded-peer-${index}`)
  for (const [index, id] of ids.entries()) io.sockets.sockets.set(id, { id, data: { userId: `other-${index}`, userName: "Peer" } } as any)
  io.sockets.adapter.rooms.set(roomId, new Set(ids))
  t.after(() => { for (const id of ids) io.sockets.sockets.delete(id); io.sockets.adapter.rooms.delete(roomId) })
  const s = socket()
  await s.send("halo-join", { roomId })
  assert.equal(s.rooms.has(roomId), false)
  assert.ok(s.emitted.some((event) => event.event === "operation-denied" && event.data.message.includes("8 participants")))
  s.emitted.length = 0
  await s.send("halo-call-invite", { roomId, channelName: "General", targetUserIds: ["peer"] })
  assert.ok(s.emitted.some((event) => event.event === "operation-denied"))
})

test("Halo joins require exact resource ACL, project membership and active write access", async () => {
  const channel = seedResource("channels", { type: "private", isArchived: false, members: ["u", "peer"] })
  const conversation = seedResource("conversations", { participants: [{ userId: "u" }, { userId: "peer" }] })
  for (const kind of ["channel", "conversation"]) {
    const roomId = `halo-${kind}:${resourceId}`
    for (const overrides of [
      { status: "completed" }, { status: "archived" }, { deletedAt: "deleted" },
      { accessExpiresAt: new Date(0).toISOString() }, { accessExpiresAt: "invalid" },
      { members: [{ userId: "u", role: "viewer" }] }, { members: [] },
    ]) {
      seedProject("member", overrides)
      const s = socket()
      await s.send("halo-join", { roomId })
      assert.equal(s.rooms.has(roomId), false)
    }
    seedProject("client")
    const s = socket()
    await s.send("halo-join", { roomId })
    assert.ok(s.rooms.has(roomId), "clients with messaging write access may call")
  }
  seedProject()
  channel.members = ["peer"]
  conversation.participants = [{ userId: "peer" }]
  for (const kind of ["channel", "conversation"]) {
    const s = socket()
    const roomId = `halo-${kind}:${resourceId}`
    await s.send("halo-join", { roomId })
    assert.equal(s.rooms.has(roomId), false)
  }
  channel.members = ["u"]
  channel.isArchived = true
  const s = socket()
  await s.send("halo-join", { roomId: `halo-channel:${resourceId}` })
  assert.equal(s.rooms.has(`halo-channel:${resourceId}`), false)
})

test("Halo invites filter spoofed project-wide recipients to the exact private channel or DM", async (t) => {
  const project = seedProject()
  project.members.push({ userId: "bystander", role: "member" }, { userId: "viewer", role: "viewer" })
  const channel = seedResource("channels", { type: "private", isArchived: false, members: ["u", "peer", "outsider", "viewer"] })
  seedResource("conversations", { participants: ["u", "peer", "outsider", "viewer"].map((userId) => ({ userId })) })
  const emitted: { room: unknown; event: string; data: any }[] = []
  const emitMock = mock.method(io, "to", ((room: unknown) => ({
    emit: (event: string, data: any) => event === "halo-incoming-call" && emitted.push({ room, event, data }),
  })) as any)
  t.after(() => emitMock.mock.restore())
  const s = socket()
  const invite = { channelName: "Display only", targetUserIds: ["u", "peer", "peer", "bystander", "outsider", "viewer"] }
  for (const kind of ["channel", "conversation"]) {
    const roomId = `halo-${kind}:${resourceId}`
    await s.send("halo-join", { roomId })
    emitted.length = 0
    await s.send("halo-call-invite", { ...invite, roomId })
    assert.deepEqual(emitted.map((event) => event.room), ["user:peer"])
    assert.equal(emitted[0].data.roomId, roomId)
    assert.equal(emitted[0].data.callerId, "u")
    project.accessExpiresAt = new Date(0).toISOString()
    await s.send("halo-call-invite", { ...invite, roomId })
    delete project.accessExpiresAt
    await socket("bystander").send("halo-call-invite", { ...invite, roomId })
    assert.equal(emitted.length, 1)
  }
  emitted.length = 0
  await s.send("halo-call-invite", { ...invite, roomId: "halo-general" })
  assert.equal(emitted.length, 0)
  // Public channel membership is project-wide in the existing channel model.
  channel.type = "public"
  channel.members = []
  await s.send("halo-join", { roomId: `halo-channel:${resourceId}` })
  await s.send("halo-call-invite", { ...invite, roomId: `halo-channel:${resourceId}` })
  assert.deepEqual(emitted.map((event) => event.room), ["user:peer", "user:bystander"])
})

test("Halo signaling only reaches sockets sharing the canonical room and rechecks both peers", async (t) => {
  const project = seedProject()
  const channel = seedResource("channels", { type: "private", isArchived: false, members: ["u", "peer"] })
  const conversation = seedResource("conversations", { participants: [{ userId: "u" }, { userId: "peer" }] })
  const emitted: { room: unknown; event: string; data: any }[] = []
  const emitMock = mock.method(io, "to", ((room: unknown) => ({
    emit: (event: string, data: any) => ["halo-offer", "halo-answer", "halo-ice-candidate"].includes(event) && emitted.push({ room, event, data }),
  })) as any)
  t.after(() => emitMock.mock.restore())
  const peer = socket("peer")
  const otherTab = socket("peer")
  io.sockets.sockets.set(peer.id, peer as any)
  io.sockets.sockets.set(otherTab.id, otherTab as any)
  const channelRoom = `halo-channel:${resourceId}`
  const conversationRoom = `halo-conversation:${resourceId}`
  t.after(() => {
    io.sockets.sockets.delete(peer.id)
    io.sockets.sockets.delete(otherTab.id)
    io.sockets.adapter.rooms.delete(channelRoom)
    io.sockets.adapter.rooms.delete(conversationRoom)
  })
  for (const roomId of [channelRoom, conversationRoom]) {
    const otherRoom = roomId === channelRoom ? conversationRoom : channelRoom
    io.sockets.adapter.rooms.set(otherRoom, new Set([otherTab.id]))
    io.sockets.adapter.rooms.delete(roomId)
    const s = socket()
    const signal = async () => {
      for (const event of ["halo-offer", "halo-answer", "halo-ice-candidate"]) {
        await s.send(event, { roomId, to: "peer", offer: {}, answer: {}, candidate: {}, from: "spoofed" })
      }
    }
    emitted.length = 0
    await signal()
    await s.send("halo-join", { roomId })
    await signal()
    assert.equal(emitted.length, 0, "no signaling before both sockets share the same resource room")
    io.sockets.adapter.rooms.set(roomId, new Set([peer.id]))
    await signal()
    assert.equal(emitted.length, 3)
    assert.ok(emitted.every((event) => JSON.stringify(event.room) === JSON.stringify([peer.id]) && event.data.from === "u"))
    emitted.length = 0
    for (const member of project.members) {
      member.role = "viewer"
      await signal()
      member.role = "member"
    }
    project.accessExpiresAt = new Date(0).toISOString()
    await signal()
    delete project.accessExpiresAt
    for (const excluded of ["u", "peer"]) {
      channel.members = ["u", "peer"].filter((userId) => userId !== excluded)
      conversation.participants = channel.members.map((userId: string) => ({ userId }))
      await signal()
    }
    channel.members = ["u", "peer"]
    conversation.participants = channel.members.map((userId: string) => ({ userId }))
    const removedMember = project.members.pop()
    await signal()
    project.members.push(removedMember)
    channel.isArchived = true
    conversation.deletedAt = "deleted"
    await signal()
    channel.isArchived = false
    conversation.deletedAt = null
    assert.equal(emitted.length, 0, "revocation on either side blocks all signaling events")
    await s.send("halo-leave", { roomId })
    await signal()
    assert.equal(emitted.length, 0)
  }
})

test("Halo leave cleans joined rooms after expiry, ACL revocation or deletion without spoofed departures", async () => {
  for (const kind of ["channel", "conversation"]) {
    for (const revoke of ["expiry", "acl", "deletion"]) {
      const project = seedProject()
      const channel = seedResource("channels", { type: "private", isArchived: false, members: ["u", "peer"] })
      const conversation = seedResource("conversations", { participants: [{ userId: "u" }, { userId: "peer" }] })
      const s = socket()
      const roomId = `halo-${kind}:${resourceId}`
      await s.send("halo-leave", { roomId })
      assert.equal(s.emitted.length, 0)
      await s.send("halo-join", { roomId })
      assert.ok(s.rooms.has(roomId))
      if (revoke === "expiry") project.accessExpiresAt = new Date(0).toISOString()
      if (revoke === "acl") { channel.members = []; conversation.participants = []; project.members = [] }
      if (revoke === "deletion") rows.clear()
      await s.send("halo-leave", { roomId })
      await s.send("halo-leave", { roomId })
      assert.equal(s.rooms.has(roomId), false)
      assert.deepEqual(s.emitted.filter((event) => event.event === "halo-user-left"), [
        { event: "halo-user-left", room: roomId, data: { userId: "u", roomId } },
      ])
    }
  }
})

test("malformed socket payloads never escape event boundaries", async () => {
  const s = socket()
  for (const event of s.handlers.keys()) {
    if (event === "disconnect") continue
    for (const invalid of [undefined, null, [], {}, 42]) await s.send(event, invalid)
  }
  assert.equal(s.emitted.some((event) => event.event === "document-change" || event.event === "task-reordered"), false)
})

function automation(action: Row) {
  rows.set("automations", [{
    _id: new ObjectId(), projectId, enabled: true,
    trigger: { type: "task-created", config: {} }, actions: [action],
  }])
}
function event() {
  return { type: "task-created" as const, projectId, userId: "u", userName: "User", data: { task: { _id: resourceId, title: "Task" } } }
}

test("automation rejects expired projects and cross-project trigger resources before executing", async () => {
  seedResource("tasks")
  automation({ type: "update-task-status", config: { targetTaskId: resourceId, status: "done" } })
  seedProject("member", { accessExpiresAt: new Date(Date.now() - 1).toISOString() })
  await assert.rejects(processEvent(event()), { statusCode: 403 })
  seedProject()
  rows.get("tasks")![0].projectId = otherProjectId
  await assert.rejects(processEvent(event()), { statusCode: 403 })
  assert.equal(writes.length, 0)
})

test("automation target task/channel filters prevent cross-project writes", async () => {
  seedResource("tasks")
  rows.get("tasks")!.push({ _id: new ObjectId(otherResourceId), projectId: otherProjectId })
  for (const action of [
    { type: "update-task-status", config: { targetTaskId: otherResourceId, status: "done" } },
    { type: "send-channel-message", config: { channelId: otherResourceId, messageTemplate: "Hello" } },
  ]) {
    rows.set("channels", [{ _id: new ObjectId(otherResourceId), projectId: otherProjectId, isArchived: false }])
    automation(action)
    await processEvent(event())
  }
  assert.equal(writes.some((write) => ["tasks", "messages"].includes(write.collection)), false)
})

test("automation refuses nonmember recipients and assignees", async () => {
  seedResource("tasks")
  for (const action of [
    { type: "send-dm", config: { recipientId: "outsider", messageTemplate: "Hello" } },
    { type: "auto-assign-task", config: { userId: "outsider" } },
  ]) {
    automation(action)
    await processEvent(event())
  }
  assert.equal(writes.length, 0)
})

test("automation stops subsequent actions if the project becomes inactive during execution", async () => {
  const project = seedProject()
  seedResource("tasks")
  const action = { type: "update-task-status", config: { targetTaskId: resourceId, status: "done" } }
  automation(action)
  rows.get("automations")![0].actions.push(action)
  afterWrite = () => { project.status = "completed" }
  await processEvent(event())
  assert.equal(writes.filter((write) => write.collection === "tasks").length, 1)
  assert.equal(writes.filter((write) => write.collection === "automations").length, 0)
})

test("document-shared automation accepts the controller's document.id shape", async () => {
  seedResource("documents", { type: "notebook" })
  rows.set("channels", [{ _id: new ObjectId(otherResourceId), projectId, isArchived: false }])
  automation({ type: "send-channel-message", config: { channelId: otherResourceId, messageTemplate: "Shared {{document.name}}" } })
  rows.get("automations")![0].trigger.type = "document-shared"
  await processEvent({
    type: "document-shared", projectId, userId: "u", userName: "User",
    data: { document: { id: resourceId, name: "Notebook", type: "notebook" } },
  })
  assert.equal(writes.find((write) => write.collection === "messages")?.value.content, "Shared Notebook")
})