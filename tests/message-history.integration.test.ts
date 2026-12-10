import assert from "node:assert/strict"
import { after, before, beforeEach, test } from "node:test"
import { createServer } from "node:http"
import type { Request, Response } from "express"
import { ObjectId } from "mongodb"
import { MongoMemoryServer } from "mongodb-memory-server"

const mongo = await MongoMemoryServer.create()
process.env.MONGODB_URI = mongo.getUri("message-history-tests")
process.env.NODE_ENV = "test"
const { connectDB, disconnectDB, getDB } = await import("../src/config/db.js")
const { initSocket } = await import("../src/config/socket.js")
const { listMessages } = await import("../src/controllers/message.controller.js")
const io = initSocket(createServer())
before(async () => { await connectDB() })
after(async () => { io.close(); await disconnectDB(); await mongo.stop() })
let projectId: string
let channelId: string
let conversationId: string
const user = { id: "alice", name: "Alice", email: "alice@test.invalid" }
const timestamp = "2026-12-10T00:00:00.000Z"

beforeEach(async () => {
  for (const name of ["projects", "channels", "messages", "conversations"]) await getDB().collection(name).deleteMany({})
  projectId = (await getDB().collection("projects").insertOne({ deletedAt: null, status: "active", members: [{ userId: "alice", role: "owner" }] })).insertedId.toString()
  channelId = (await getDB().collection("channels").insertOne({ projectId, type: "public", isArchived: false })).insertedId.toString()
  conversationId = (await getDB().collection("conversations").insertOne({ projectId, participants: [{ userId: "alice" }] })).insertedId.toString()
})
async function list(query: Record<string, unknown>, actor = user) {
  let result: any
  const response = { status() { return this }, json(value: unknown) { result = value; return this } } as unknown as Response
  await listMessages({ query, user: actor } as unknown as Request, response)
  return result
}

test("cursor pagination visits every tied timestamp once in channels, DMs and threads", async () => {
  for (const target of [{ channelId }, { conversationId }, { channelId, threadId: new ObjectId().toString() }]) {
    await getDB().collection("messages").deleteMany({})
    if (target.threadId) await getDB().collection("messages").insertOne({ _id: new ObjectId(target.threadId), projectId, channelId, threadId: null, deletedAt: null })
    const ids = Array.from({ length: 121 }, () => new ObjectId())
    await getDB().collection("messages").insertMany(ids.map((_id, index) => ({ _id, projectId, ...target, createdAt: timestamp, deletedAt: null, content: `message ${index}` })))
    let before: string | undefined
    const pages = []
    do {
      const page = await list({ ...target, ...(before ? { before } : {}), limit: "50" })
      pages.push(page)
      before = page.pagination.nextCursor
    } while (before)
    assert.deepEqual(pages.map((page) => page.data.length), [50, 50, 21])
    const visited = pages.flatMap((page) => page.data.map((message: any) => message._id))
    assert.equal(new Set(visited).size, 121)
    assert.deepEqual(new Set(visited), new Set(ids.map(String)))
    assert.equal(pages[0].data.at(-1)._id, ids.at(-1)!.toString())
  }
})

test("deleted rows, foreign channels and malformed pagination cannot leak history", async () => {
  await getDB().collection("messages").insertOne({ projectId, channelId, createdAt: timestamp, deletedAt: timestamp })
  assert.deepEqual((await list({ channelId })).data, [])
  await assert.rejects(list({ channelId }, { ...user, id: "outsider" }), { statusCode: 403 })
  for (const invalid of ["no-date", `${timestamp}|bad-id`, `${timestamp}|${new ObjectId()}|extra`, [timestamp]]) await assert.rejects(list({ channelId, before: invalid }), { statusCode: 400 })
  for (const invalid of ["NaN", "-1", "1.5"]) await assert.rejects(list({ channelId, limit: invalid }), { statusCode: 400 })
})
