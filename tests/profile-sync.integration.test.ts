import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import type { Request, Response } from "express"
import { MongoMemoryReplSet } from "mongodb-memory-server"

// Disposable single-node replica set, never the configured DB.
const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
process.env.MONGODB_URI = mongo.getUri("profile-sync-tests")
process.env.NODE_ENV = "test"
process.env.INTERNAL_API_SECRET = "isolated-test-secret"
const { connectDB, disconnectDB, getDB } = await import("../src/config/db.js")
const { initSocket } = await import("../src/config/socket.js")
const { syncAvatar } = await import("../src/controllers/profile.controller.js")
const io = initSocket(createServer())
before(async () => { await connectDB() })
after(async () => { io.close(); await disconnectDB(); await mongo.stop() })

const member = (userId: string, avatar: string | null) => ({ userId, name: userId, email: `${userId}@example.test`, avatar, role: "member" })

test("a new avatar replaces every stored copy of the person's old one, and only theirs", async () => {
  const db = getDB()
  await db.collection("projects").insertMany([
    { name: "One", deletedAt: null, members: [member("alice", null), member("bob", "illustration:dev-02")] },
    { name: "Two", deletedAt: null, members: [member("alice", "https://old.example/a.png")] },
  ])
  await db.collection("messages").insertMany([
    { senderId: "alice", senderAvatar: null, content: "hi" },
    { senderId: "alice", senderAvatar: "https://old.example/a.png", content: "again" },
    { senderId: "bob", senderAvatar: "illustration:dev-02", content: "hey" },
  ])
  await db.collection("tasks").insertMany([
    { assigneeId: "alice", assigneeAvatar: null, title: "Ship it" },
    { assigneeId: "bob", assigneeAvatar: "illustration:dev-02", title: "Review" },
  ])

  let payload: unknown
  const res = { status() { return this }, json(value: unknown) { payload = value; return this } } as unknown as Response
  const user = { id: "alice", name: "Alice", email: "alice@example.test", image: "illustration:dev-07" }
  await syncAvatar({ body: {}, params: {}, query: {}, user } as unknown as Request, res)
  assert.deepEqual(payload, { avatar: "illustration:dev-07" })

  const projects = await db.collection("projects").find().toArray()
  const avatarOf = (userId: string) => projects.flatMap((p) => p.members).filter((m) => m.userId === userId).map((m) => m.avatar)
  assert.deepEqual(avatarOf("alice"), ["illustration:dev-07", "illustration:dev-07"])
  assert.deepEqual(avatarOf("bob"), ["illustration:dev-02"])

  const messages = await db.collection("messages").find().toArray()
  assert.deepEqual(messages.filter((m) => m.senderId === "alice").map((m) => m.senderAvatar), ["illustration:dev-07", "illustration:dev-07"])
  assert.equal(messages.find((m) => m.senderId === "bob")!.senderAvatar, "illustration:dev-02")

  const tasks = await db.collection("tasks").find().toArray()
  assert.equal(tasks.find((t) => t.assigneeId === "alice")!.assigneeAvatar, "illustration:dev-07")
  assert.equal(tasks.find((t) => t.assigneeId === "bob")!.assigneeAvatar, "illustration:dev-02")
})
