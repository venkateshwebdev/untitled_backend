import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { after, before, beforeEach, test } from "node:test"
import type { Request, Response } from "express"
import { ObjectId } from "mongodb"
import { MongoMemoryReplSet } from "mongodb-memory-server"
import * as Y from "yjs"

// Disposable single-node replica set, never the configured database.
const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
process.env.MONGODB_URI = mongo.getUri("collab-tests")
process.env.NODE_ENV = "test"
const { connectDB, disconnectDB, getDB } = await import("../src/config/db.js")
const collab = await import("../src/collab/notebookCollab.js")
const { registerCollabHandlers } = await import("../src/collab/socketHandlers.js")
const { updateDocument } = await import("../src/controllers/document.controller.js")
const { updateTask } = await import("../src/controllers/task.controller.js")
const { initSocket } = await import("../src/config/socket.js")
const io = initSocket(createServer())
before(async () => { await connectDB() })
after(async () => { io.close(); await disconnectDB(); await mongo.stop() })
beforeEach(async () => {
  collab.resetCollabCache()
  for (const name of ["projects", "documents", "tasks", "collab_meta", "collab_updates", "collab_checkpoint_parts"])
    await getDB().collection(name).deleteMany({})
})

const FRAGMENT = collab.NOTEBOOK_FRAGMENT
const later = new Date(Date.now() + 86_400_000).toISOString()

async function notebook(extra: Record<string, unknown> = {}) {
  const project = await getDB().collection("projects").insertOne({
    name: "Acme", status: "active", deletedAt: null, accessExpiresAt: later, ownerId: "ana",
    members: [
      { userId: "ana", role: "owner" }, { userId: "ben", role: "member" }, { userId: "vic", role: "viewer" }, { userId: "cal", role: "client" },
    ],
  })
  const doc = await getDB().collection("documents").insertOne({
    projectId: project.insertedId.toString(), type: "notebook", name: "Plan", ownerId: "ana",
    collaborators: [{ userId: "ana", access: "admin" }, { userId: "ben", access: "edit" }, { userId: "vic", access: "view" }],
    sharing: { visibility: "private" }, content: { blocks: [] }, versions: [], deletedAt: null, ...extra,
  })
  return doc.insertedId.toString()
}

/** A replica holding the converted notebook, as the first client would build it. */
function paragraphDoc(text: string) {
  const doc = new Y.Doc()
  doc.transact(() => {
    const paragraph = new Y.XmlElement("paragraph")
    doc.getXmlFragment(FRAGMENT).insert(0, [paragraph])
    paragraph.insert(0, [new Y.XmlText(text)])
  })
  return doc
}
function textOf(doc: Y.Doc) {
  return (doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0).toString()
}
/** Captures one local edit as an update, like the client provider does. */
function edit(doc: Y.Doc, change: () => void) {
  let captured: Uint8Array | null = null
  const listener = (update: Uint8Array) => { captured = captured ? Y.mergeUpdates([captured, update]) : update }
  doc.on("update", listener)
  change()
  doc.off("update", listener)
  return captured!
}
const submit = (documentId: string, update: Uint8Array, extra: Record<string, unknown> = {}) =>
  collab.submitUpdate({ documentId, operationId: randomUUID(), update, userId: "ana", schemaVersion: 1, ...extra })
async function serverDoc(documentId: string) {
  const state = await collab.stateFor(documentId)
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state!.update)
  return doc
}
async function seeded(text = "Hello") {
  const documentId = await notebook()
  const source = paragraphDoc(text)
  assert.equal((await collab.seedDocument({ documentId, update: Y.encodeStateAsUpdate(source), userId: "ana", schemaVersion: 1 })).status, "seeded")
  return { documentId, source }
}

test("the first conversion wins and later converters load the server copy", async () => {
  const documentId = await notebook()
  const results = await Promise.all(["First", "Second", "Third"].map((text) =>
    collab.seedDocument({ documentId, update: Y.encodeStateAsUpdate(paragraphDoc(text)), userId: "ana", schemaVersion: 1 })))
  assert.deepEqual(results.map((r) => r.status).sort(), ["already-seeded", "already-seeded", "seeded"])
  assert.equal(await getDB().collection("collab_updates").countDocuments({ documentId }), 1, "content is never duplicated")
  const doc = (await getDB().collection("documents").findOne({ _id: new ObjectId(documentId) }))!
  assert.equal(doc.collab.enabled, true)
  const foreign = new Y.Doc()
  foreign.getMap("secrets").set("token", "x")
  assert.equal((await collab.seedDocument({ documentId: await notebook(), update: Y.encodeStateAsUpdate(foreign), userId: "ana", schemaVersion: 1 })).status, "rejected")
})

test("two authors converge through the server and survive a restart", async () => {
  const { documentId, source } = await seeded("Plan launch")
  const a = new Y.Doc(); Y.applyUpdate(a, Y.encodeStateAsUpdate(source))
  const b = new Y.Doc(); Y.applyUpdate(b, Y.encodeStateAsUpdate(source))
  const text = (doc: Y.Doc) => (doc.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText
  const fromA = edit(a, () => text(a).insert(0, "Draft: "))
  const fromB = edit(b, () => text(b).insert(11, " review"))
  assert.equal((await submit(documentId, fromA)).status, "accepted")
  assert.equal((await submit(documentId, fromB)).status, "accepted")
  collab.resetCollabCache()
  assert.equal(textOf(await serverDoc(documentId)), "Draft: Plan launch review")
})

test("retries are idempotent and a reused operation ID with other content is refused", async () => {
  const { documentId, source } = await seeded()
  const update = edit(source, () => ((source.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(5, "!"))
  const operationId = randomUUID()
  const first = await submit(documentId, update, { operationId })
  const again = await submit(documentId, update, { operationId })
  assert.deepEqual([first.status, again.status, (again as { duplicate: boolean }).duplicate], ["accepted", "accepted", true])
  assert.equal((first as { seq: number }).seq, (again as { seq: number }).seq)
  const other = await submit(documentId, edit(source, () => ((source.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x")), { operationId })
  assert.deepEqual([other.status, (other as { code: string }).code], ["rejected", "HASH_MISMATCH"])
})

test("missing dependencies wait; gaps, foreign roots and garbage never change state", async () => {
  const { documentId, source } = await seeded()
  const a = new Y.Doc(); Y.applyUpdate(a, Y.encodeStateAsUpdate(source))
  const first = edit(a, () => a.getXmlFragment(FRAGMENT).insert(1, [new Y.XmlElement("paragraph")]))
  const second = edit(a, () => (a.getXmlFragment(FRAGMENT).get(1) as Y.XmlElement).insert(0, [new Y.XmlText("later")]))
  const before = Y.encodeStateAsUpdate(await serverDoc(documentId))

  const waiting = await submit(documentId, second)
  assert.deepEqual([waiting.status, (waiting as { code: string }).code], ["retryable", "DEPENDENCY_MISSING"])

  // Another tab built on content the server never received.
  const b = new Y.Doc(); Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
  const dependent = edit(b, () => ((b.getXmlFragment(FRAGMENT).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x"))
  assert.equal((await submit(documentId, dependent)).status, "retryable")

  const foreign = edit(a, () => a.getMap("secrets").set("token", "x"))
  assert.deepEqual([(await submit(documentId, foreign)).status], ["rejected"])
  assert.equal((await submit(documentId, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]))).status, "rejected")
  assert.deepEqual(Y.encodeStateAsUpdate(await serverDoc(documentId)), before, "nothing was applied")

  assert.equal((await submit(documentId, first)).status, "accepted")
  assert.equal((await submit(documentId, second)).status, "accepted")
  assert.equal((await submit(documentId, dependent)).status, "accepted")
  const merged = await serverDoc(documentId)
  assert.equal(((merged.getXmlFragment(FRAGMENT).get(1) as Y.XmlElement).get(0) as Y.XmlText).toString(), "xlater")
})

test("an outdated app version cannot edit a notebook a newer version touched", async () => {
  const documentId = await notebook()
  await collab.seedDocument({ documentId, update: Y.encodeStateAsUpdate(paragraphDoc("v2 content")), userId: "ana", schemaVersion: 2 })
  const old = new Y.Doc(); Y.applyUpdate(old, (await collab.stateFor(documentId))!.update)
  const update = edit(old, () => old.getXmlFragment(FRAGMENT).delete(0, 1))
  const result = await submit(documentId, update, { schemaVersion: 1 })
  assert.deepEqual([result.status, (result as { code: string }).code], ["rejected", "UPGRADE_REQUIRED"])
  assert.equal(textOf(await serverDoc(documentId)), "v2 content")
})

test("compaction writes a chunked checkpoint, trims the log and reloads identically", async () => {
  const documentId = await notebook()
  const image = "data:image/png;base64," + "A".repeat(5 * 1024 * 1024)
  const source = paragraphDoc(image)
  await collab.seedDocument({ documentId, update: Y.encodeStateAsUpdate(source), userId: "ana", schemaVersion: 1 })
  const text = () => (source.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText
  for (let index = 0; index < 20; index++) assert.equal((await submit(documentId, edit(source, () => text().insert(0, "x")))).status, "accepted")
  await collab.compact(documentId)
  const meta = (await getDB().collection("collab_meta").findOne({ _id: documentId as never }))!
  assert.equal(meta.checkpointSeq, 21)
  assert.equal(meta.checkpointParts, 2, "a >4 MiB state is split across parts")
  assert.equal(await getDB().collection("collab_updates").countDocuments({ documentId }), 0)
  assert.equal((await submit(documentId, edit(source, () => text().insert(0, "y")))).status, "accepted")
  collab.resetCollabCache()
  assert.equal(textOf(await serverDoc(documentId)), text().toString())
})

/** Minimal socket and server for the collaboration handlers. */
function connect(userId: string) {
  const handlers = new Map<string, (data: unknown, ack: (value: unknown) => void) => void>()
  const sent: { room: string; event: string; data: any }[] = []
  const room = (name: string) => ({
    emit: (event: string, data: unknown) => sent.push({ room: name, event, data }),
    except: () => room(name),
    volatile: { emit: (event: string, data: unknown) => sent.push({ room: name, event, data }) },
  })
  const socket = {
    id: `socket-${userId}`,
    rooms: new Set<string>(),
    on: (event: string, handler: any) => handlers.set(event, handler),
    join: async (name: string) => { socket.rooms.add(name) },
    leave: async (name: string) => { socket.rooms.delete(name) },
    to: room,
  }
  const io = { to: room }
  registerCollabHandlers(io as never, socket as never, userId)
  const call = (event: string, data: unknown) =>
    new Promise<any>((resolve) => handlers.get(event)!(data, resolve))
  return { socket, sent, call }
}

test("live sessions enforce read and write access on join and on every update", async () => {
  const { documentId, source } = await seeded()
  const update = () => edit(source, () => ((source.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "!"))

  const ben = connect("ben")
  const joined = await ben.call("collab:join", { documentId, schemaVersion: 1, stateVector: Y.encodeStateVector(new Y.Doc()), awarenessClientId: 7 })
  assert.deepEqual([joined.status, joined.canWrite, joined.upgradeRequired], ["ready", true, false])
  const replica = new Y.Doc(); Y.applyUpdate(replica, joined.update)
  assert.equal(textOf(replica), "Hello")
  const accepted = await ben.call("collab:update", { documentId, operationId: randomUUID(), update: update(), schemaVersion: 1 })
  assert.equal(accepted.status, "accepted")
  assert.ok(ben.sent.some((m) => m.event === "collab:update" && m.room === `collab:${documentId}`), "peers receive the update")

  const vic = connect("vic")
  assert.equal((await vic.call("collab:join", { documentId, schemaVersion: 1 })).canWrite, false)
  assert.equal((await vic.call("collab:update", { documentId, operationId: randomUUID(), update: update(), schemaVersion: 1 })).status, "denied")

  const stranger = connect("eve")
  assert.equal((await stranger.call("collab:join", { documentId, schemaVersion: 1 })).status, "denied")
  assert.equal(stranger.socket.rooms.size, 0)

  const outdated = connect("ana")
  await getDB().collection("collab_meta").updateOne({ _id: documentId as never }, { $set: { schemaVersion: 3 } })
  collab.resetCollabCache()
  const stale = await outdated.call("collab:join", { documentId, schemaVersion: 1 })
  assert.deepEqual([stale.canWrite, stale.upgradeRequired], [false, true])

  await ben.call("collab:leave", { documentId })
  assert.ok(ben.sent.some((m) => m.event === "collab:awareness-left" && m.data.clientIds[0] === 7))
})

test("outdated tabs cannot overwrite a live notebook's snapshot", async () => {
  const { documentId } = await seeded()
  const call = async (body: Record<string, unknown>) => {
    let payload: any
    const res = { status() { return this }, json(value: unknown) { payload = value; return this } } as unknown as Response
    await updateDocument({ params: { id: documentId }, body, user: { id: "ana", name: "Ana" } } as unknown as Request, res)
    return payload
  }
  await assert.rejects(call({ content: { blocks: [{ type: "paragraph" }] } }), { statusCode: 409 })
  assert.equal((await call({ content: { blocks: ["new"] }, snapshotSeq: 5 })).applied, true)
  assert.equal((await call({ content: { blocks: ["old"] }, snapshotSeq: 3 })).applied, false)
  const doc = (await getDB().collection("documents").findOne({ _id: new ObjectId(documentId) }))!
  assert.deepEqual(doc.content.blocks, ["new"])
})

async function liveTask() {
  const documentId = await notebook()
  const { projectId } = (await getDB().collection("documents").findOne({ _id: new ObjectId(documentId) }))!
  const task = await getDB().collection("tasks").insertOne({
    projectId, identifier: "ACM-1", title: "Ship", status: "todo", description: null, activity: [], deletedAt: null,
  })
  const taskId = task.insertedId.toString()
  const source = paragraphDoc("Spec")
  const seed = await collab.seedDocument({ kind: "task", documentId: taskId, update: Y.encodeStateAsUpdate(source), userId: "ana", schemaVersion: 1 })
  assert.equal(seed.status, "seeded")
  return { taskId, source }
}

test("task descriptions are live documents with task permissions and their own storage", async () => {
  const { taskId, source } = await liveTask()
  const update = () => edit(source, () => ((source.getXmlFragment(FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(4, "!"))
  assert.ok(await getDB().collection("collab_meta").findOne({ _id: `task:${taskId}` as never }), "stored under a task key")
  assert.equal((await collab.stateFor(taskId)), null, "not visible as a notebook")
  assert.equal((await getDB().collection("tasks").findOne({ _id: new ObjectId(taskId) }))!.descriptionCollab.enabled, true)

  const ben = connect("ben")
  const joined = await ben.call("collab:join", { kind: "task", documentId: taskId, schemaVersion: 1 })
  assert.deepEqual([joined.status, joined.canWrite], ["ready", true])
  assert.ok(ben.socket.rooms.has(`collab:task:${taskId}`))
  const change = update()
  assert.equal((await ben.call("collab:update", { documentId: taskId, operationId: randomUUID(), update: change, schemaVersion: 1 })).code,
    "NOT_JOINED", "a notebook-kind update cannot reach the task room")
  const accepted = await ben.call("collab:update", { kind: "task", documentId: taskId, operationId: randomUUID(), update: change, schemaVersion: 1 })
  assert.equal(accepted.status, "accepted")
  const broadcast = ben.sent.find((m) => m.event === "collab:update")!
  assert.deepEqual([broadcast.room, broadcast.data.kind], [`collab:task:${taskId}`, "task"])
  assert.equal(textOf(await (async () => {
    const doc = new Y.Doc(); Y.applyUpdate(doc, (await collab.stateFor(taskId, undefined, "task"))!.update); return doc
  })()), "Spec!")

  // Clients and viewers read task descriptions but cannot change tasks.
  for (const reader of ["cal", "vic"]) {
    const socket = connect(reader)
    assert.equal((await socket.call("collab:join", { kind: "task", documentId: taskId, schemaVersion: 1 })).canWrite, false)
    assert.equal((await socket.call("collab:update", { kind: "task", documentId: taskId, operationId: randomUUID(), update: update(), schemaVersion: 1 })).status, "denied")
  }
  assert.equal((await connect("eve").call("collab:join", { kind: "task", documentId: taskId, schemaVersion: 1 })).status, "denied")
  assert.equal((await ben.call("collab:join", { kind: "page", documentId: taskId, schemaVersion: 1 })).code, "INVALID_INPUT")
})

test("outdated tabs cannot overwrite a live task description's snapshot", async () => {
  const { taskId } = await liveTask()
  const call = async (body: Record<string, unknown>) => {
    let payload: any
    const res = { status() { return this }, json(value: unknown) { payload = value; return this } } as unknown as Response
    await updateTask({ params: { id: taskId }, body, user: { id: "ana", name: "Ana" } } as unknown as Request, res)
    return payload.data ?? payload
  }
  await assert.rejects(call({ description: [{ type: "paragraph" }], title: "Ignored" }), { statusCode: 409 })
  await call({ description: ["new"], descriptionSeq: 5 })
  const stale = await call({ description: ["old"], descriptionSeq: 3, title: "Renamed" })
  assert.deepEqual(stale.description, ["new"], "the response reports the stored snapshot")
  const task = (await getDB().collection("tasks").findOne({ _id: new ObjectId(taskId) }))!
  assert.deepEqual([task.description, task.title, task.descriptionCollab.snapshotSeq], [["new"], "Renamed", 5])
  assert.equal(task.activity.filter((entry: { field: string }) => entry.field === "description").length, 1)
})
