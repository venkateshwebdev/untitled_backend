import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, before, beforeEach, test, mock } from "node:test"
import { Collection, ObjectId } from "mongodb"
import { randomUUID } from "node:crypto"
import { MongoMemoryReplSet } from "mongodb-memory-server"
import * as Y from "yjs"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
process.env.MONGODB_URI = mongo.getUri("mcp-tests")
process.env.NODE_ENV = "test"
process.env.INTERNAL_API_SECRET = "mcp-test-secret"
const { connectDB, disconnectDB, getDB } = await import("../src/config/db.js")
const { resetCollabCache, seedDocument } = await import("../src/collab/notebookCollab.js")
const { applySceneChange } = await import("../src/collab/scene.js")
const { default: app } = await import("../src/app.js")
const http = createServer(app)
let url: URL
let projectId: string
const clients: Client[] = []
before(async () => {
  await connectDB()
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve))
  const address = http.address() as { port: number }
  url = new URL(`http://127.0.0.1:${address.port}/api/mcp`)
})
after(async () => {
  await Promise.all(clients.map(client => client.close()))
  await new Promise<void>(resolve => http.close(() => resolve()))
  resetCollabCache()
  await disconnectDB()
  await mongo.stop()
})
beforeEach(async () => {
  resetCollabCache()
  for (const name of ["projects", "tasks", "task_comments", "task_labels", "task_cycles", "documents", "channels", "conversations", "messages", "deliverables", "calendar_events", "command_receipts", "audit_events", "collab_meta", "collab_updates", "collab_checkpoint_parts"])
    await getDB().collection(name).deleteMany({})
  projectId = (await getDB().collection("projects").insertOne({
    name: "Visible", deletedAt: null, status: "active", members: [{ userId: "alice", role: "viewer" }],
    internalSecret: "must-not-leak",
  })).insertedId.toString()
})
async function client(userId = "alice") {
  const value = new Client({ name: "integration-test", version: "1" })
  clients.push(value)
  await value.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { "x-internal-api-secret": "mcp-test-secret", "x-user-id": userId, "x-user-email": `${userId}@example.test` } },
  }))
  return value
}
async function call(value: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await value.callTool({ name, arguments: args })
  const blocks = result.content as { type: string; text: string }[]
  const text = blocks.find(block => block.type === "text")!.text
  return { result, text, json: () => JSON.parse(text) }
}

test("MCP discovery distinguishes read tools from idempotent delivery commands", async () => {
  const value = await client()
  const { tools } = await value.listTools()
  assert.equal(tools.length, 22)
  assert.deepEqual(tools.filter(tool => !tool.annotations?.readOnlyHint).map(tool => tool.name).sort(), ["execute_delivery_command", "execute_document_command", "execute_task_command"])
  assert.equal(tools.find(tool => tool.name === "execute_task_command")?.annotations?.destructiveHint, true)
  const response = await call(value, "list_projects")
  assert.equal(response.json().data[0].name, "Visible")
  assert.ok(!response.text.includes("must-not-leak"))
  assert.ok(!response.text.includes("example.test"))
})

test("identity headers alone cannot access MCP; method and cache behavior are explicit", async () => {
  const denied = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-user-id": "alice" }, body: "{}" })
  assert.equal(denied.status, 401)
  const response = await fetch(url, { headers: { "x-internal-api-secret": "mcp-test-secret", "x-user-id": "alice", "x-user-email": "alice@example.test" } })
  assert.equal(response.status, 405)
  assert.equal(response.headers.get("allow"), "POST")
})

test("pagination is stable, bounded, and excludes deleted and foreign tasks", async () => {
  const ids = Array.from({ length: 4 }, () => new ObjectId()).sort((a, b) => a.toString().localeCompare(b.toString()))
  await getDB().collection("tasks").insertMany(ids.map((_id, index) => ({ _id, projectId, title: `Task ${index}`, deletedAt: null })))
  await getDB().collection("tasks").insertMany([{ projectId, title: "Deleted", deletedAt: "today" }, { projectId: new ObjectId().toString(), title: "Foreign" }])
  const value = await client()
  const first = (await call(value, "list_tasks", { projectId, limit: 2 })).json()
  const second = (await call(value, "list_tasks", { projectId, limit: 2, after: first.nextCursor })).json()
  assert.deepEqual([...first.data, ...second.data].map(row => row.title), ["Task 0", "Task 1", "Task 2", "Task 3"])
  assert.equal(second.nextCursor, null)
  assert.equal((await call(value, "list_tasks", { projectId, limit: 101 })).result.isError, true)
  assert.equal((await call(value, "read_task", { id: "../tasks" })).result.isError, true)
  assert.equal((await call(value, "list_tasks", { projectId, userId: "bob" })).result.isError, true)
})

test("project and private document permissions are checked on every call, including after removal", async () => {
  const docs = await getDB().collection("documents").insertMany([
    { projectId, name: "Shared", type: "notebook", sharing: { visibility: "project" } },
    { projectId, name: "Private", type: "notebook", ownerId: "bob", savedBy: ["alice"], content: { secret: "private-content" } },
  ])
  const value = await client()
  assert.deepEqual((await call(value, "list_documents", { projectId })).json().data.map(row => row.name), ["Shared"])
  assert.equal((await call(value, "read_document", { id: docs.insertedIds[1].toString() })).result.isError, true)
  assert.equal((await call(await client("bob"), "list_documents", { projectId })).result.isError, true)
  assert.ok(!(await call(value, "read_document", { id: docs.insertedIds[1].toString() })).text.includes("private-content"))
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { members: [] } })
  assert.equal((await call(value, "read_document", { id: docs.insertedIds[0].toString() })).result.isError, true)
  assert.equal((await call(value, "list_projects")).json().data.length, 0)
})

test("live notebooks and task descriptions read accepted Yjs state instead of stale snapshots", async () => {
  const value = await client()
  for (const kind of ["notebook", "task"] as const) {
    const collection = kind === "task" ? "tasks" : "documents"
    const record = await getDB().collection(collection).insertOne({ projectId, type: kind, ownerId: "alice", content: { text: "stale" }, description: "stale" })
    const shared = new Y.Doc()
    const text = new Y.XmlText()
    text.insert(0, "accepted-live-content")
    shared.getXmlFragment("document-store").insert(0, [text])
    const seeded = await seedDocument({ kind, documentId: record.insertedId.toString(), update: Y.encodeStateAsUpdate(shared), userId: "alice", schemaVersion: 1 })
    assert.equal(seeded.status, "seeded")
    shared.destroy()
    const response = await call(value, kind === "task" ? "read_task" : "read_document", { id: record.insertedId.toString() })
    assert.ok(response.text.includes("accepted-live-content"), response.text)
    assert.ok(!response.text.includes("stale"))
    assert.equal(response.json().sequence, 1)
  }
})

test("oversized content returns an explicit error without partial JSON or content leakage", async () => {
  const record = await getDB().collection("documents").insertOne({ projectId, type: "notebook", ownerId: "alice", content: { text: "x".repeat(600 * 1024) } })
  const response = await call(await client(), "read_document", { id: record.insertedId.toString() })
  assert.equal(response.result.isError, true)
  assert.match(response.text, /RESULT_TOO_LARGE/)
})

test("live designs and workflows return the accepted materialized scene", async () => {
  const value = await client()
  for (const kind of ["design", "workflow"] as const) {
    const record = await getDB().collection("documents").insertOne({ projectId, type: kind, ownerId: "alice", content: { stale: true } })
    const shared = new Y.Doc()
    const content = kind === "design" ? { elements: [{ id: "shape", type: "rectangle", x: 10 }] } : { nodes: [{ id: "step", type: "action", position: { x: 10, y: 20 } }], edges: [] }
    applySceneChange(shared, content)
    const seeded = await seedDocument({ kind, documentId: record.insertedId.toString(), update: Y.encodeStateAsUpdate(shared), userId: "alice", schemaVersion: 1 })
    shared.destroy()
    assert.equal(seeded.status, "seeded")
    const response = await call(value, "read_document", { id: record.insertedId.toString() })
    assert.equal(response.result.isError, undefined, response.text)
    assert.equal(response.json().content[kind === "design" ? "elements" : "nodes"][0].id, kind === "design" ? "shape" : "step")
    assert.ok(!response.text.includes("stale"))
  }
})

test("missing live state never falls back to stale JSON; expired projects retain handover reads", async () => {
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { status: "completed", accessExpiresAt: "2000-01-01T00:00:00.000Z" } })
  const record = await getDB().collection("documents").insertOne({ projectId, type: "notebook", ownerId: "alice", content: { text: "stale-private-copy" }, collab: { enabled: true } })
  const value = await client()
  assert.equal((await call(value, "list_documents", { projectId })).json().data.length, 1)
  const response = await call(value, "read_document", { id: record.insertedId.toString() })
  assert.equal(response.result.isError, true)
  assert.ok(!response.text.includes("stale-private-copy"))
})

test("backend rejects invalid or oversized JSON with bounded client errors", async () => {
  for (const [body, status] of [["{", 400], [JSON.stringify({ text: "x".repeat(65536) }), 413]] as const) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body })
    assert.equal(response.status, status)
    assert.equal(response.headers.get("cache-control"), "private, no-store")
  }
})

test("channel/DM discovery, messages, threads and search enforce destination permissions", async () => {
  const channels = await getDB().collection("channels").insertMany([
    { projectId, name: "public", type: "public", isArchived: false },
    { projectId, name: "private-secret", type: "private", members: ["bob"], isArchived: false },
    { projectId, name: "joined-private", type: "private", members: ["alice"], isArchived: false },
    { projectId, name: "archived-secret", type: "public", isArchived: true },
  ])
  const channelId = channels.insertedIds[0].toString(), privateId = channels.insertedIds[1].toString()
  const conversations = await getDB().collection("conversations").insertMany([
    { projectId, type: "direct", participants: [{ userId: "alice", name: "Alice", email: "hidden@example.test" }, { userId: "bob", name: "Bob" }] },
    { projectId, type: "direct", participants: [{ userId: "bob", name: "Private Bob" }] },
  ])
  const conversationId = conversations.insertedIds[0].toString(), foreignConversation = conversations.insertedIds[1].toString()
  const messages = await getDB().collection("messages").insertMany([
    { projectId, channelId, threadId: null, content: "Find [literal].*", senderEmail: "hidden@example.test" },
    { projectId, channelId: privateId, threadId: null, content: "Forbidden [literal].*" },
    { projectId, conversationId, threadId: null, content: "DM [literal].*" },
    { projectId, conversationId: foreignConversation, threadId: null, content: "Foreign [literal].*" },
  ])
  const parentId = messages.insertedIds[0].toString()
  await getDB().collection("messages").insertOne({ projectId, channelId, threadId: parentId, content: "Reply [literal].*" })
  const value = await client()
  assert.deepEqual((await call(value, "list_channels", { projectId })).json().data.map(row => row.name), ["public", "joined-private"])
  const dms = await call(value, "list_conversations", { projectId })
  assert.equal(dms.json().data.length, 1)
  assert.ok(!dms.text.includes("hidden@example.test"))
  const history = await call(value, "list_messages", { channelId })
  assert.equal(history.json().data.length, 1)
  assert.equal(history.json().data[0].uri, `workspace://message/${parentId}`)
  assert.ok(!history.text.includes("hidden@example.test"))
  assert.equal((await call(value, "list_messages", { channelId, threadId: parentId })).json().data.length, 1)
  assert.equal((await call(value, "list_messages", { channelId, conversationId })).result.isError, true)
  assert.equal((await call(value, "list_messages", { conversationId, threadId: parentId })).result.isError, true)
  for (const args of [{ channelId: privateId }, { conversationId: foreignConversation }]) {
    assert.equal((await call(value, "list_messages", args)).result.isError, true)
    assert.equal((await call(value, "search_workspace", { projectId, kind: "message", query: "literal", ...args })).result.isError, true)
  }
  const hits = await call(value, "search_workspace", { projectId, kind: "message", channelId, query: "[literal].*", limit: 1 })
  assert.equal(hits.json().data.length, 1)
  assert.ok(hits.json().nextCursor)
  const next = await call(value, "search_workspace", { projectId, kind: "message", channelId, query: "[literal].*", after: hits.json().nextCursor })
  assert.equal(next.json().data.length, 1)
  assert.equal((await call(value, "search_workspace", { projectId, kind: "message", channelId, query: "[literal].+" })).json().data.length, 0)
  assert.equal((await call(value, "search_workspace", { projectId, kind: "message", query: "literal" })).result.isError, true)
  await assert.rejects(value.readResource({ uri: `workspace://message/${messages.insertedIds[1]}` }))
  await getDB().collection("channels").updateOne({ _id: channels.insertedIds[2] }, { $set: { members: [] } })
  assert.equal((await call(value, "list_messages", { channelId: channels.insertedIds[2].toString() })).result.isError, true)
})

test("deliveries, calendar and source resources preserve cross-product links and private fields", async () => {
  const task = await getDB().collection("tasks").insertOne({ projectId, title: "Linked task" })
  const delivery = await getDB().collection("deliverables").insertOne({ projectId, title: "Launch review", status: "submitted", revision: 2, history: [{ note: "Decision evidence" }], internalSecret: "must-not-leak" })
  const event = await getDB().collection("calendar_events").insertOne({ projectId, title: "Launch meeting", taskId: task.insertedId.toString(), start: "2026-12-11T10:00:00.000Z", end: "2026-12-11T11:00:00.000Z", searchStart: "2026-12-11T10:00:00.000Z", searchEnd: "9999-12-31T00:00:00.000Z", recurrence: { frequency: "weekly", until: null }, attendees: [{ userId: "alice", name: "Alice", email: "hidden@example.test", response: "accepted" }], operationId: "private-operation", history: [{ detail: "Schedule accepted" }] })
  await getDB().collection("calendar_events").insertOne({ projectId, title: "Deleted", searchStart: "2026-12-11", searchEnd: "9999", deletedAt: "today" })
  const value = await client()
  assert.equal((await call(value, "list_deliverables", { projectId })).json().data[0].uri, `workspace://deliverable/${delivery.insertedId}`)
  const events = await call(value, "list_events", { projectId, from: "2026-12-12T00:00:00Z", to: "2026-12-13T00:00:00Z" })
  assert.equal(events.json().data.length, 1)
  assert.equal(events.json().data[0].taskId, task.insertedId.toString())
  assert.ok(!events.text.includes("hidden@example.test"))
  assert.ok(!events.text.includes("private-operation"))
  assert.equal((await call(value, "list_events", { projectId, from: "2026-12-13", to: "2026-12-12" })).result.isError, true)
  for (const kind of ["event", "deliverable"] as const) {
    const id = (kind === "event" ? event : delivery).insertedId.toString()
    const result = await value.readResource({ uri: `workspace://${kind}/${id}` })
    const text = JSON.stringify(result)
    assert.match(text, kind === "event" ? /Schedule accepted/ : /Decision evidence/)
    assert.ok(!text.includes("must-not-leak"))
    assert.ok(!text.includes("hidden@example.test"))
  }
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { members: [] } })
  await assert.rejects(value.readResource({ uri: `workspace://event/${event.insertedId}` }))
})

test("selected content reconstructs large Unicode documents and rejects mixed revisions", async () => {
  const doc = await getDB().collection("documents").insertOne({ projectId, name: "Unicode", type: "notebook", ownerId: "alice", content: { text: "a😀文".repeat(20_000) } })
  const value = await client()
  const id = doc.insertedId.toString()
  const templates = await value.listResourceTemplates()
  assert.equal(templates.resourceTemplates.length, 9)
  const resource = await value.readResource({ uri: `workspace://document/${id}` })
  let selected = JSON.parse((resource.contents[0] as { text: string }).text)
  let text = selected.text
  const revision = selected.revision
  while (selected.nextOffset !== null) {
    selected = (await call(value, "read_content", { kind: "document", id, offset: selected.nextOffset, length: 32000, revision })).json()
    assert.equal(selected.revision, revision)
    text += selected.text
  }
  assert.equal(JSON.parse(text).content.text, "a😀文".repeat(20_000))
  assert.equal((await call(value, "read_content", { kind: "document", id, offset: 1 })).result.isError, true)
  await getDB().collection("documents").updateOne({ _id: doc.insertedId }, { $set: { "content.text": "changed" } })
  assert.equal((await call(value, "read_content", { kind: "document", id, offset: 2, revision })).result.isError, true)
  await getDB().collection("documents").updateOne({ _id: doc.insertedId }, { $set: { ownerId: "bob", sharing: { visibility: "private" } } })
  assert.equal((await call(value, "read_content", { kind: "document", id })).result.isError, true)
})

test("workspace search excludes saved-only private documents and foreign or deleted resources", async () => {
  await getDB().collection("documents").insertMany([
    { projectId, name: "Needle shared", type: "notebook", sharing: { visibility: "project" } },
    { projectId, name: "Needle private", type: "notebook", ownerId: "bob", savedBy: ["alice"] },
    { projectId, name: "Needle deleted", type: "notebook", ownerId: "alice", deletedAt: "today" },
    { projectId: new ObjectId().toString(), name: "Needle foreign", type: "notebook", sharing: { visibility: "public" } },
  ])
  const value = await client()
  const result = (await call(value, "search_workspace", { projectId, kind: "document", query: "Needle" })).json()
  assert.deepEqual(result.data.map(row => row.name), ["Needle shared"])
  assert.equal((await call(value, "search_workspace", { projectId, kind: "document", query: ".*" })).json().data.length, 0)
})

test("delivery preview, concurrent execution and retries share one durable result", async () => {
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { members: [{ userId: "alice", role: "owner" }, { userId: "bob", role: "client" }] } })
  const alice = await client(), bob = await client("bob")
  const command = { type: "delivery.create", projectId, operationId: randomUUID(), title: "Connected launch", description: "Review all linked work" }
  const preview = await call(alice, "preview_delivery_command", { command })
  assert.equal(preview.json().after.status, "planned")
  assert.equal(await getDB().collection("deliverables").countDocuments(), 0)
  assert.equal(await getDB().collection("command_receipts").countDocuments(), 0)
  assert.equal(await getDB().collection("audit_events").countDocuments(), 0)
  const results = await Promise.all(Array.from({ length: 4 }, () => call(alice, "execute_delivery_command", { command })))
  for (const result of results) assert.notEqual(result.result.isError, true, result.text)
  assert.equal(results.filter(result => !result.json().replayed).length, 1)
  assert.equal(new Set(results.map(result => result.json().delivery._id)).size, 1)
  assert.equal(await getDB().collection("deliverables").countDocuments(), 1)
  assert.equal(await getDB().collection("command_receipts").countDocuments(), 1)
  assert.equal(await getDB().collection("audit_events").countDocuments(), 1)
  assert.equal((await call(alice, "execute_delivery_command", { command: { ...command, title: "Changed intent" } })).result.isError, true)
  const id = results[0].json().delivery._id
  assert.equal(results[0].json().delivery.createdBy, "alice")
  const submit = { type: "delivery.transition", projectId, operationId: randomUUID(), id, revision: 1, status: "submitted" }
  assert.equal((await call(alice, "execute_delivery_command", { command: submit })).json().delivery.revision, 2)
  assert.equal((await call(alice, "execute_delivery_command", { command: submit })).json().replayed, true)
  const review = { type: "delivery.transition", projectId, operationId: randomUUID(), id, revision: 2, status: "approved" }
  assert.equal((await call(alice, "execute_delivery_command", { command: review })).result.isError, true)
  assert.equal((await call(bob, "preview_delivery_command", { command: review })).json().before.revision, 2)
  const approved = await call(bob, "execute_delivery_command", { command: review })
  assert.equal(approved.json().delivery.revision, 3)
  assert.equal(approved.json().delivery.history.length, 3)
  assert.equal((await call(bob, "execute_delivery_command", { command: { ...review, operationId: randomUUID(), status: "changes_requested", note: "stale decision" } })).result.isError, true)
  const audit = await getDB().collection("audit_events").findOne({ resourceId: id, revision: 3 })
  assert.equal(audit?.actorId, "bob")
  assert.ok(!JSON.stringify(audit).includes("Review all linked work"))
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { status: "completed" } })
  assert.equal((await call(bob, "execute_delivery_command", { command: review })).json().replayed, true)
  assert.equal((await call(alice, "execute_delivery_command", { command: { ...command, operationId: randomUUID() } })).result.isError, true)
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { members: [] } })
  assert.equal((await call(bob, "execute_delivery_command", { command: review })).result.isError, true)
})

test("delivery commands refuse viewer/client creation, spoofed actors and cross-project transitions", async () => {
  const value = await client()
  const command = { type: "delivery.create", projectId, operationId: randomUUID(), title: "Forbidden" }
  assert.equal((await call(value, "preview_delivery_command", { command })).result.isError, true)
  assert.equal((await call(value, "execute_delivery_command", { command })).result.isError, true)
  assert.equal((await call(value, "execute_delivery_command", { command: { ...command, actorId: "owner" } })).result.isError, true)
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { "members.0.role": "client" } })
  assert.equal((await call(value, "execute_delivery_command", { command })).result.isError, true)
  const other = await getDB().collection("deliverables").insertOne({ projectId: new ObjectId().toString(), status: "submitted", revision: 2, title: "private-other-project" })
  const result = await call(value, "execute_delivery_command", { command: { type: "delivery.transition", projectId, id: other.insertedId.toString(), operationId: randomUUID(), revision: 2, status: "approved" } })
  assert.equal(result.result.isError, true)
  assert.ok(!result.text.includes("private-other-project"))
  assert.equal(await getDB().collection("command_receipts").countDocuments(), 0)
})

test("audit failure rolls back the delivery and receipt and never leaks infrastructure errors", async () => {
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { "members.0.role": "member" } })
  const value = await client()
  const original = Collection.prototype.insertOne
  const failure = mock.method(Collection.prototype, "insertOne", async function (this: Collection, ...args: Parameters<typeof original>) {
    if (this.collectionName === "audit_events") throw new Error("private-database-credential")
    return original.apply(this, args)
  })
  try {
    const result = await call(value, "execute_delivery_command", { command: { type: "delivery.create", projectId, operationId: randomUUID(), title: "Must roll back" } })
    assert.equal(result.result.isError, true)
    assert.ok(!result.text.includes("private-database-credential"))
    assert.equal(await getDB().collection("deliverables").countDocuments(), 0)
    assert.equal(await getDB().collection("command_receipts").countDocuments(), 0)
    assert.equal((await getDB().collection("projects").findOne({ _id: new ObjectId(projectId) }))?.commandFence, undefined)
  } finally {
    failure.mock.restore()
  }
})

async function taskTeam() {
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { identifier: "APP", members: [
    { userId: "alice", role: "owner", name: "Alice", avatar: "illustration:dev-01" },
    { userId: "bob", role: "member", name: "Bob", avatar: "illustration:dev-02" },
    { userId: "viewer", role: "viewer" }, { userId: "client", role: "client" },
  ] } })
  return client()
}
const taskCreate = (fields: Record<string, unknown> = {}) => ({ type: "task.create", projectId, operationId: randomUUID(), fields: { title: "Connected task", ...fields } })

test("task previews are inert; duplicate creation reserves one identifier and one audit entry", async () => {
  const value = await taskTeam(), command = taskCreate({ assigneeId: "bob" })
  const preview = await call(value, "preview_task_command", { command })
  assert.equal(preview.json().after.assigneeName, "Bob")
  assert.equal(await getDB().collection("tasks").countDocuments(), 0)
  assert.equal((await getDB().collection("projects").findOne({ _id: new ObjectId(projectId) }))!.taskSequence, undefined)
  const results = await Promise.all(Array.from({ length: 4 }, () => call(value, "execute_task_command", { command })))
  for (const result of results) assert.notEqual(result.result.isError, true, result.text)
  assert.equal(results.filter(result => !result.json().replayed).length, 1)
  assert.equal(results[0].json().task.identifier, "APP-1")
  assert.equal(results[0].json().task.revision, 1)
  assert.equal(results[0].json().task.assigneeAvatar, "illustration:dev-02")
  assert.equal(await getDB().collection("tasks").countDocuments(), 1)
  assert.equal(await getDB().collection("audit_events").countDocuments(), 1)
  assert.equal((await getDB().collection("projects").findOne({ _id: new ObjectId(projectId) }))!.taskSequence, 1)
  assert.equal((await call(value, "execute_task_command", { command: { ...command, fields: { title: "Different intent" } } })).result.isError, true)
  assert.equal((await call(value, "execute_delivery_command", { command: { type: "delivery.create", projectId, operationId: command.operationId, title: "Cannot reuse task intent" } })).result.isError, true)
})

test("task edits enforce metadata revisions, canonical assignment and project-scoped references", async () => {
  const value = await taskTeam()
  const label = (await getDB().collection("task_labels").insertOne({ projectId, name: "Launch", color: "#6644ff" })).insertedId.toString()
  const cycle = (await getDB().collection("task_cycles").insertOne({ projectId, name: "Sprint One", status: "active" })).insertedId.toString()
  assert.equal((await call(value, "list_task_options", { projectId, kind: "labels" })).json().data[0]._id, label)
  assert.equal((await call(value, "list_task_options", { projectId, kind: "cycles" })).json().data[0]._id, cycle)
  assert.equal((await call(await client("outsider"), "list_task_options", { projectId, kind: "labels" })).result.isError, true)
  const created = (await call(value, "execute_task_command", { command: taskCreate() })).json().task
  const command = { type: "task.update", projectId, id: created._id, operationId: randomUUID(), revision: 1, changes: { title: "Edited task", assigneeId: "bob", status: "done", labelIds: [label], cycleId: cycle } }
  const edited = await call(value, "execute_task_command", { command })
  assert.notEqual(edited.result.isError, true, edited.text)
  assert.equal(edited.json().task.revision, 2)
  assert.equal(edited.json().task.assigneeName, "Bob")
  const persisted = await getDB().collection("tasks").findOne({ _id: new ObjectId(created._id) })
  assert.equal(persisted!.activity.filter((entry: { field: string }) => ["assigneeName", "assigneeAvatar"].includes(entry.field)).length, 0)
  assert.ok(edited.json().task.completedAt)
  assert.equal((await call(value, "execute_task_command", { command })).json().replayed, true)
  assert.equal((await call(value, "execute_task_command", { command: { ...command, operationId: randomUUID(), changes: { title: "Stale" } } })).result.isError, true)
  for (const changes of [{ assigneeId: "outsider" }, { status: "invented" }, { title: " " }, { assigneeName: "Forged" }, { parentId: created._id }, { labelIds: [new ObjectId().toString()] }, { cycleId: new ObjectId().toString() }, { description: ["overwrite live"] }]) {
    assert.equal((await call(value, "execute_task_command", { command: { ...command, operationId: randomUUID(), revision: 2, changes } })).result.isError, true)
  }
  const child = (await call(value, "execute_task_command", { command: taskCreate({ parentId: created._id }) })).json().task
  assert.equal((await call(value, "execute_task_command", { command: { ...command, operationId: randomUUID(), revision: 2, changes: { parentId: child._id } } })).result.isError, true)
  const reopened = (await call(value, "execute_task_command", { command: { ...command, operationId: randomUUID(), revision: 2, changes: { status: "todo", assigneeId: null } } })).json().task
  assert.equal(reopened.completedAt, null)
  assert.equal(reopened.assigneeName, null)
  assert.equal(reopened.assigneeAvatar, null)
  const races = await Promise.all(["high", "low"].map(priority => call(value, "execute_task_command", { command: { ...command, operationId: randomUUID(), revision: 3, changes: { priority } } })))
  assert.equal(races.filter(result => !result.result.isError).length, 1)
  assert.equal((await getDB().collection("tasks").findOne({ _id: new ObjectId(created._id) }))!.revision, 4)
})

test("comments persist, page without gaps, enforce authorship and have independent revisions", async () => {
  const alice = await taskTeam(), bob = await client("bob")
  const task = (await call(alice, "execute_task_command", { command: taskCreate() })).json().task
  const command = { type: "task.comment.create", projectId, id: task._id, operationId: randomUUID(), content: "First discussion" }
  const posted = await Promise.all([call(alice, "execute_task_command", { command }), call(alice, "execute_task_command", { command })])
  assert.equal(posted.filter(result => !result.json().replayed).length, 1)
  const comment = posted[0].json().comment
  assert.equal(comment.userId, "alice")
  assert.equal(comment.userAvatar, "illustration:dev-01")
  assert.equal(await getDB().collection("task_comments").countDocuments(), 1)
  await Promise.all(["Second", "Third"].map(content => call(bob, "execute_task_command", { command: { ...command, operationId: randomUUID(), content } })))
  assert.equal((await getDB().collection("tasks").findOne({ _id: new ObjectId(task._id) }))!.revision, 1)
  const seen: string[] = []
  let after: string | undefined
  do {
    const result = (await call(alice, "list_task_comments", { id: task._id, limit: 1, ...(after ? { after } : {}) })).json()
    seen.push(...result.data.map(comment => comment._id))
    after = result.nextCursor
  } while (after)
  assert.equal(new Set(seen).size, 3)
  const edit = { type: "task.comment.update", projectId, id: task._id, commentId: comment._id, revision: 1, operationId: randomUUID(), content: "Edited discussion" }
  assert.equal((await call(bob, "execute_task_command", { command: edit })).result.isError, true)
  assert.equal((await call(alice, "execute_task_command", { command: edit })).json().comment.revision, 2)
  assert.equal((await call(alice, "execute_task_command", { command: { ...edit, operationId: randomUUID() } })).result.isError, true)
  const remove = { type: "task.comment.delete", projectId, id: task._id, commentId: comment._id, revision: 2, operationId: randomUUID() }
  const deleted = await call(alice, "execute_task_command", { command: remove })
  assert.ok(deleted.json().comment.deletedAt)
  assert.equal((await call(alice, "execute_task_command", { command: remove })).json().replayed, true)
  assert.equal((await call(alice, "list_task_comments", { id: task._id })).json().data.length, 2)
  assert.equal((await call(alice, "read_task", { id: task._id })).json().comments.length, 2)
})

test("task commands deny client/viewer writes and revoke receipt and comment reads after removal", async () => {
  const alice = await taskTeam()
  const create = taskCreate()
  const task = (await call(alice, "execute_task_command", { command: create })).json().task
  for (const user of ["viewer", "client", "outsider"]) {
    const value = await client(user)
    for (const command of [taskCreate(), { type: "task.comment.create", projectId, id: task._id, operationId: randomUUID(), content: "Denied" }]) {
      assert.equal((await call(value, "execute_task_command", { command })).result.isError, true)
    }
  }
  const other = await getDB().collection("tasks").insertOne({ projectId: new ObjectId().toString(), title: "private-other-task" })
  const denied = await call(alice, "execute_task_command", { command: { type: "task.update", projectId, id: other.insertedId.toString(), operationId: randomUUID(), revision: 0, changes: { title: "No" } } })
  assert.equal(denied.result.isError, true)
  assert.ok(!denied.text.includes("private-other-task"))
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { status: "completed" } })
  assert.equal((await call(alice, "execute_task_command", { command: create })).json().replayed, true)
  assert.equal((await call(alice, "execute_task_command", { command: taskCreate() })).result.isError, true)
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { members: [] } })
  assert.equal((await call(alice, "execute_task_command", { command: create })).result.isError, true)
  assert.equal((await call(alice, "list_task_comments", { id: task._id })).result.isError, true)
})

test("task audit failure rolls back sequence allocation, content and receipts", async () => {
  const value = await taskTeam()
  const original = Collection.prototype.insertOne
  const failure = mock.method(Collection.prototype, "insertOne", async function (this: Collection, ...args: Parameters<typeof original>) {
    if (this.collectionName === "audit_events") throw new Error("private-task-database-secret")
    return original.apply(this, args)
  })
  try {
    const result = await call(value, "execute_task_command", { command: taskCreate() })
    assert.equal(result.result.isError, true)
    assert.ok(!result.text.includes("private-task-database-secret"))
    assert.equal(await getDB().collection("tasks").countDocuments(), 0)
    assert.equal(await getDB().collection("command_receipts").countDocuments(), 0)
    assert.equal((await getDB().collection("projects").findOne({ _id: new ObjectId(projectId) }))!.taskSequence, undefined)
  } finally { failure.mock.restore() }
})

test("task metadata receipts stay small while REST preserves rich descriptions and authoritative assignment", async () => {
  const value = await taskTeam()
  const large = "Rich description ".repeat(30000)
  const id = (await getDB().collection("tasks").insertOne({ projectId, title: "Large task", description: large, status: "todo", labelIds: [], revision: 1, deletedAt: null })).insertedId.toString()
  const result = await call(value, "execute_task_command", { command: { type: "task.update", projectId, id, operationId: randomUUID(), revision: 1, changes: { assigneeId: "bob" } } })
  assert.notEqual(result.result.isError, true, result.text)
  assert.ok(Buffer.byteLength(result.text) < 10000)
  const receipt = await getDB().collection<{ _id: string }>("command_receipts").findOne({ _id: result.json().receiptId })
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 10000)
  const response = await fetch(new URL(`/api/v1/tasks/${id}`, url), { method: "PATCH", headers: { "Content-Type": "application/json", "x-internal-api-secret": "mcp-test-secret", "x-user-id": "alice", "x-user-email": "alice@example.test" }, body: JSON.stringify({ operationId: randomUUID(), revision: 2, title: "REST still works", assigneeId: "bob", assigneeName: "Forged display name", assigneeAvatar: "forged-avatar" }) })
  assert.equal(response.status, 200)
  const stored = await response.json() as Record<string, unknown>
  assert.equal(stored.description, large)
  assert.equal(stored.assigneeName, "Bob")
  assert.equal(stored.assigneeAvatar, "illustration:dev-02")
  assert.equal(stored.revision, 3)
})

const newDocument = (kind = "notebook", extras: Record<string, unknown> = {}) => ({ type: "document.create", projectId, operationId: randomUUID(), kind, name: `Native ${kind}`, ...extras })

test("document create/rename/preferences are reviewed, bounded and retry-safe", async () => {
  const value = await taskTeam(), command = newDocument()
  const preview = await call(value, "preview_document_command", { command })
  assert.notEqual(preview.result.isError, true, preview.text)
  assert.equal(await getDB().collection("documents").countDocuments(), 0)
  const results = await Promise.all(Array.from({ length: 3 }, () => call(value, "execute_document_command", { command })))
  for (const result of results) assert.notEqual(result.result.isError, true, result.text)
  assert.equal(results.filter(result => !result.json().replayed).length, 1)
  assert.equal(await getDB().collection("documents").countDocuments(), 1)
  const doc = results[0].json().document
  assert.equal(doc.revision, 1)
  const rename = { type: "document.rename", projectId, id: doc._id, revision: 1, operationId: randomUUID(), name: "Connected notebook" }
  assert.equal((await call(value, "execute_document_command", { command: rename })).json().document.revision, 2)
  assert.equal((await call(value, "execute_document_command", { command: rename })).json().replayed, true)
  assert.equal((await call(value, "execute_document_command", { command: { ...rename, operationId: randomUUID(), name: "Stale" } })).result.isError, true)
  for (const [type, field] of [["document.star", "starred"], ["document.save", "saved"], ["document.pin", "pinned"]]) {
    const operation = { type, projectId, id: doc._id, operationId: randomUUID(), [field]: true, ...(type === "document.pin" ? { revision: 2 } : {}) }
    assert.notEqual((await call(value, "execute_document_command", { command: operation })).result.isError, true)
    assert.equal((await call(value, "execute_document_command", { command: operation })).json().replayed, true)
  }
  const read = (await call(value, "read_document", { id: doc._id })).json()
  assert.equal(read.name, "Connected notebook")
  assert.equal(read.revision, 3)
  assert.equal(read.starred, true)
  assert.equal(read.pinned, true)
  // Identical names are allowed for distinct intents; no five-second heuristic.
  assert.notEqual((await call(value, "execute_document_command", { command: newDocument() })).result.isError, true)
  assert.equal(await getDB().collection("documents").countDocuments(), 2)
})

test("document sharing derives members, protects private receipts, and denies viewer/cross-project writes", async () => {
  const alice = await taskTeam(), bob = await client("bob"), viewer = await client("viewer")
  const createdCommand = newDocument()
  const doc = (await call(alice, "execute_document_command", { command: createdCommand })).json().document
  assert.equal((await call(bob, "read_document", { id: doc._id })).result.isError, true)
  const share = { type: "document.sharing", projectId, id: doc._id, revision: 1, operationId: randomUUID(), visibility: "private", collaborators: [{ userId: "bob", access: "edit" }] }
  assert.notEqual((await call(alice, "execute_document_command", { command: share })).result.isError, true)
  assert.equal((await call(bob, "read_document", { id: doc._id })).json().collaborators.find(member => member.userId === "bob").name, "Bob")
  const rename = { type: "document.rename", projectId, id: doc._id, revision: 2, operationId: randomUUID(), name: "Ben edited" }
  assert.notEqual((await call(bob, "execute_document_command", { command: rename })).result.isError, true)
  assert.equal((await call(bob, "execute_document_command", { command: { ...share, revision: 3, operationId: randomUUID() } })).result.isError, true)
  assert.equal((await call(alice, "execute_document_command", { command: { ...share, revision: 3, operationId: randomUUID(), collaborators: [{ userId: "outsider", access: "admin" }] } })).result.isError, true)
  assert.notEqual((await call(alice, "execute_document_command", { command: { ...share, revision: 3, operationId: randomUUID(), collaborators: [] } })).result.isError, true)
  assert.equal((await call(bob, "execute_document_command", { command: rename })).result.isError, true, "receipts do not retain revoked private access")
  assert.equal((await call(viewer, "execute_document_command", { command: newDocument() })).result.isError, true)
  const wrongProject = await getDB().collection("projects").insertOne({ members: [{ userId: "alice", role: "owner" }], status: "active" })
  assert.equal((await call(alice, "execute_document_command", { command: { ...rename, projectId: wrongProject.insertedId.toString(), operationId: randomUUID() } })).result.isError, true)
})

test("BlockNote commands preserve native structure, append/replace/remove, and reject stale sequences", async () => {
  const value = await taskTeam()
  const doc = (await call(value, "execute_document_command", { command: newDocument("notebook", { content: { blocks: [{ id: "original", type: "paragraph", content: "Original", children: [] }] } }) })).json().document
  const command = { type: "document.content", projectId, id: doc._id, operationId: randomUUID(), baseSequence: 0, revision: 1, edit: { kind: "blocks", append: [{ id: "appended", type: "heading", level: 2, text: "New heading" }] } }
  const preview = await call(value, "preview_document_command", { command })
  assert.notEqual(preview.result.isError, true, preview.text)
  assert.equal(await getDB().collection("collab_meta").countDocuments(), 0)
  const first = await call(value, "execute_document_command", { command })
  assert.notEqual(first.result.isError, true, first.text)
  assert.equal(first.json().sequence, 1)
  let current = await call(value, "read_document", { id: doc._id })
  assert.match(current.json().content.value, /Original/)
  assert.match(current.json().content.value, /New heading/)
  assert.equal(current.json().revision, 1)
  const replace = { ...command, operationId: randomUUID(), baseSequence: 1, edit: { kind: "blocks", replace: [{ id: "original", text: "Replaced body" }], append: [{ id: "third", type: "paragraph", text: "Third" }] } }
  assert.equal((await call(value, "execute_document_command", { command: replace })).json().sequence, 2)
  current = await call(value, "read_document", { id: doc._id })
  assert.match(current.json().content.value, /Replaced body/)
  assert.ok(!current.text.includes("Original"))
  assert.equal((await call(value, "execute_document_command", { command })).json().replayed, true)
  assert.equal((await call(value, "execute_document_command", { command: { ...command, operationId: randomUUID() } })).result.isError, true)
  const remove = { ...command, operationId: randomUUID(), baseSequence: 2, edit: { kind: "blocks", removeIds: ["appended"] } }
  assert.equal((await call(value, "execute_document_command", { command: remove })).json().sequence, 3)
  assert.ok(!(await call(value, "read_document", { id: doc._id })).text.includes("New heading"))
  const { stateFor } = await import("../src/collab/notebookCollab.js")
  resetCollabCache()
  assert.equal((await stateFor(doc._id))?.seq, 3, "commands survive a cache restart")
  const response = await fetch(new URL(`/api/v1/documents/${doc._id}`, url), { headers: { "x-internal-api-secret": "mcp-test-secret", "x-user-id": "alice", "x-user-email": "alice@example.test" } })
  assert.equal(response.status, 200)
  assert.equal((await response.json() as { content: { blocks: { content: { text: string }[] }[] } }).content.blocks[0].content[0].text, "Replaced body")
})

test("Excalidraw-native design and workflow draft commands preserve unrelated content", async () => {
  const value = await taskTeam()
  const design = (await call(value, "execute_document_command", { command: newDocument("design") })).json().document
  const add = { type: "document.content", projectId, id: design._id, operationId: randomUUID(), baseSequence: 0, revision: 1, edit: { kind: "design", add: [{ id: "shape-one", type: "rectangle", x: 10, y: 20 }, { id: "text-one", type: "text", x: 240, y: 20, text: "Native text" }] } }
  assert.notEqual((await call(value, "execute_document_command", { command: add })).result.isError, true)
  const patch = { ...add, operationId: randomUUID(), baseSequence: 1, edit: { kind: "design", patch: [{ id: "shape-one", backgroundColor: "#a5b4fc" }] } }
  assert.equal((await call(value, "execute_document_command", { command: patch })).json().sequence, 2)
  const shapes = (await call(value, "read_document", { id: design._id })).json().content.elements
  assert.equal(shapes.length, 2)
  assert.equal(shapes[0].backgroundColor, "#a5b4fc")
  assert.equal(shapes[1].text, "Native text")
  assert.equal(shapes[0].version, 2)
  const workflow = (await call(value, "execute_document_command", { command: newDocument("workflow") })).json().document
  const graph = { ...add, id: workflow._id, operationId: randomUUID(), edit: { kind: "workflow", nodes: [{ id: "one", type: "default", position: { x: 0, y: 0 }, data: { label: "Draft start" } }, { id: "two", type: "default", position: { x: 300, y: 0 }, data: { label: "Draft end" } }], edges: [{ id: "edge", source: "one", target: "two" }] } }
  assert.equal((await call(value, "execute_document_command", { command: graph })).json().sequence, 1)
  const invalid = { ...graph, operationId: randomUUID(), baseSequence: 1, edit: { kind: "workflow", edges: [{ id: "broken", source: "missing", target: "two" }] } }
  assert.equal((await call(value, "execute_document_command", { command: invalid })).result.isError, true)
  const remove = { ...graph, operationId: randomUUID(), baseSequence: 1, edit: { kind: "workflow", removeNodeIds: ["one"] } }
  assert.equal((await call(value, "execute_document_command", { command: remove })).json().sequence, 2)
  const result = (await call(value, "read_document", { id: workflow._id })).json()
  assert.equal(result.content.nodes.length, 1)
  assert.equal(result.content.edges.length, 0)
  assert.equal(result.enabled, undefined, "draft edits never activate an automation")
})

test("content transaction rollback preserves the collaboration log and task descriptions use their own stream", async () => {
  const value = await taskTeam()
  const task = (await call(value, "execute_task_command", { command: taskCreate({ description: [{ id: "task-body", type: "paragraph", content: "Task body" }] }) })).json().task
  const command = { type: "document.content", target: "task", projectId, id: task._id, baseSequence: 0, revision: 1, operationId: randomUUID(), edit: { kind: "blocks", append: [{ text: "Shared description" }] } }
  const original = Collection.prototype.insertOne
  const failure = mock.method(Collection.prototype, "insertOne", async function (this: Collection, ...args: Parameters<typeof original>) {
    if (this.collectionName === "audit_events") throw new Error("private-document-connection")
    return original.apply(this, args)
  })
  try {
    const failed = await call(value, "execute_document_command", { command })
    assert.equal(failed.result.isError, true)
    assert.ok(!failed.text.includes("private-document-connection"))
    assert.equal(await getDB().collection("collab_updates").countDocuments(), 0)
    assert.equal(await getDB().collection("collab_meta").countDocuments(), 0)
    assert.equal((await getDB().collection("tasks").findOne({ _id: new ObjectId(task._id) }))!.descriptionCollab, undefined)
  } finally { failure.mock.restore() }
  const accepted = await call(value, "execute_document_command", { command })
  assert.notEqual(accepted.result.isError, true, accepted.text)
  assert.equal(accepted.json().sequence, 1)
  const read = (await call(value, "read_task", { id: task._id })).json()
  assert.match(read.description.value, /Shared description/)
  assert.equal(read.revision, 1)
  assert.ok(await getDB().collection("collab_meta").findOne({ _id: `task:${task._id}` as never }))
  assert.equal((await call(await client("client"), "execute_document_command", { command: { ...command, operationId: randomUUID(), baseSequence: 1 } })).result.isError, true)
})

test("legacy REST content/name changes share receipts and structured commands reject malformed IDs", async () => {
  const value = await taskTeam()
  const headers = { "Content-Type": "application/json", "x-internal-api-secret": "mcp-test-secret", "x-user-id": "alice", "x-user-email": "alice@example.test" }
  const create = { projectId, type: "notebook", name: "Local notebook", clientId: "stable-local-draft", content: { blocks: [] } }
  const createUrl = new URL("/api/v1/documents", url)
  const first = await fetch(createUrl, { method: "POST", headers, body: JSON.stringify(create) })
  assert.equal(first.status, 201)
  const doc = await first.json() as { _id: string }
  const retry = await fetch(createUrl, { method: "POST", headers, body: JSON.stringify(create) })
  assert.equal((await retry.json() as { _id: string })._id, doc._id)
  assert.equal(await getDB().collection("documents").countDocuments(), 1)
  const body = { name: "Renamed with content", content: { blocks: [{ id: "local", type: "paragraph", content: "Saved locally" }] }, operationId: randomUUID(), revision: 1 }
  for (let attempt = 0; attempt < 2; attempt++) {
    const saved = await fetch(new URL(`/api/v1/documents/${doc._id}`, url), { method: "PATCH", headers, body: JSON.stringify(body) })
    assert.equal(saved.status, 200, await saved.text())
  }
  const record = await getDB().collection("documents").findOne({ _id: new ObjectId(doc._id) })
  assert.equal(record?.name, body.name)
  assert.deepEqual(record?.content, body.content)
  assert.equal(record?.revision, 2)
  const invalid = await fetch(new URL(`/api/v1/documents/${doc._id}/commands`, url), { method: "POST", headers, body: JSON.stringify({ command: { id: 42 } }) })
  assert.equal(invalid.status, 400)
  assert.equal((await call(value, "read_document", { id: doc._id })).json().name, body.name)
})

test("native updates share the command transaction and reject foreign roots", async () => {
  const value = await taskTeam()
  const doc = (await call(value, "execute_document_command", { command: newDocument("design") })).json().document
  const native = new Y.Doc()
  const initialize = { type: "document.content", projectId, id: doc._id, baseSequence: 0, revision: 1, operationId: randomUUID(), edit: { kind: "design", add: [{ id: "existing-element", type: "rectangle", x: 0, y: 0 }] } }
  const premature = { ...initialize, operationId: randomUUID(), edit: { kind: "native-update", schemaVersion: 1, update: Buffer.from(Y.encodeStateAsUpdate(native)).toString("base64") } }
  assert.equal((await call(value, "execute_document_command", { command: premature })).result.isError, true)
  assert.equal((await call(value, "execute_document_command", { command: initialize })).json().sequence, 1)
  const { stateFor } = await import("../src/collab/notebookCollab.js")
  Y.applyUpdate(native, (await stateFor(doc._id, undefined, "design"))!.update)
  const vector = Y.encodeStateVector(native)
  const { materializeScene } = await import("../src/collab/scene.js")
  const before = materializeScene(native, "design")
  applySceneChange(native, { ...before, elements: [...before.elements!, { id: "free-native-element", type: "rectangle", x: 1, y: 2 }] }, before)
  const command = { ...initialize, baseSequence: 1, operationId: randomUUID(), edit: { kind: "native-update", schemaVersion: 1, update: Buffer.from(Y.encodeStateAsUpdate(native, vector)).toString("base64") } }
  assert.equal((await call(value, "execute_document_command", { command })).json().sequence, 2)
  assert.equal((await call(value, "execute_document_command", { command })).json().replayed, true)
  assert.deepEqual((await call(value, "read_document", { id: doc._id })).json().content.elements.map((item: { id: string }) => item.id), ["existing-element", "free-native-element"])
  const foreign = new Y.Doc()
  foreign.getMap("secrets").set("wrong-root", true)
  const rejected = await call(value, "execute_document_command", { command: { ...command, baseSequence: 2, operationId: randomUUID(), edit: { ...command.edit, update: Buffer.from(Y.encodeStateAsUpdate(foreign)).toString("base64") } } })
  assert.equal(rejected.result.isError, true)
  assert.equal((await call(value, "read_document", { id: doc._id })).json().sequence, 2)
  native.destroy(); foreign.destroy()
})

test("sharing updates preserve omitted collaborators and REST reports the effective project grant", async () => {
  const value = await taskTeam()
  const doc = (await call(value, "execute_document_command", { command: newDocument() })).json().document
  const share = { type: "document.sharing", projectId, id: doc._id, revision: 1, operationId: randomUUID(), visibility: "private", collaborators: [{ userId: "bob", access: "view" }] }
  assert.notEqual((await call(value, "execute_document_command", { command: share })).result.isError, true)
  const wider = { type: "document.sharing", projectId, id: doc._id, revision: 2, operationId: randomUUID(), visibility: "project", generalAccess: "edit" }
  assert.notEqual((await call(value, "execute_document_command", { command: wider })).result.isError, true)
  const read = await fetch(new URL(`/api/v1/documents/${doc._id}`, url), { headers: { "x-internal-api-secret": "mcp-test-secret", "x-user-id": "bob", "x-user-email": "bob@example.test" } })
  assert.equal(read.status, 200)
  const record = await read.json() as { userAccess: string; collaborators: { userId: string; access: string }[] }
  assert.equal(record.userAccess, "edit", "REST and command permissions take the strongest applicable grant")
  assert.equal(record.collaborators.find(item => item.userId === "bob")?.access, "view", "omitted collaborators remain unchanged")
  const bob = await client("bob")
  assert.notEqual((await call(bob, "execute_document_command", { command: { type: "document.rename", projectId, id: doc._id, revision: 3, operationId: randomUUID(), name: "Project edit grant" } })).result.isError, true)
})

test("structured REST deletion replays after deletion and expiry but never after membership removal", async () => {
  const value = await taskTeam()
  const doc = (await call(value, "execute_document_command", { command: newDocument() })).json().document
  const headers = { "Content-Type": "application/json", "x-internal-api-secret": "mcp-test-secret", "x-user-id": "alice", "x-user-email": "alice@example.test" }
  const command = { type: "document.delete", projectId, id: doc._id, revision: 1, operationId: randomUUID() }
  const submit = () => fetch(new URL(`/api/v1/documents/${doc._id}/commands`, url), { method: "POST", headers, body: JSON.stringify({ command }) })
  const first = await submit()
  assert.equal(first.status, 200)
  assert.equal((await first.json() as { replayed: boolean }).replayed, false)
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $set: { accessExpiresAt: new Date(Date.now() - 1000).toISOString() } })
  const replay = await submit()
  assert.equal(replay.status, 200)
  assert.equal((await replay.json() as { replayed: boolean }).replayed, true)
  await getDB().collection("projects").updateOne({ _id: new ObjectId(projectId) }, { $pull: { members: { userId: "alice" } } } as never)
  assert.equal((await submit()).status, 403)
})
