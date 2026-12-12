import { MongoClient, Db, Collection, type ClientSession } from "mongodb"
import { env } from "./env.js"

let client: MongoClient
let db: Db

export async function connectDB(): Promise<void> {
  client = new MongoClient(env.MONGODB_URI, {
    maxPoolSize: 50,
    minPoolSize: 5,
    maxIdleTimeMS: 30000,
    connectTimeoutMS: 10000,
    socketTimeoutMS: 45000,
    serverSelectionTimeoutMS: 10000,
    retryWrites: true,
    retryReads: true,
  })
  await client.connect()
  db = client.db()
  console.log(`MongoDB connected: ${db.databaseName}`)

  await ensureIndexes()
  await (await import("../collab/notebookCollab.js")).ensureCollabIndexes()
  // Idempotent removals depend on this index, so it is required rather than best effort.
  await getDB().collection("audit_events").createIndex(
    { projectId: 1, operationId: 1 },
    { unique: true, partialFilterExpression: { operationId: { $type: "string" } } },
  )
}

/**
 * Runs a multi-collection change atomically. Requires a replica set (Atlas, or
 * the local script's single-node set); there is no silent non-transactional fallback.
 */
export async function withTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = client.startSession()
  try {
    let result!: T
    await session.withTransaction(async () => {
      result = await work(session)
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } })
    return result
  } finally {
    await session.endSession()
  }
}

async function ensureIndexes(): Promise<void> {
  try {
    await Promise.all([
      // Immutable-ID cursors used by the MCP read service.
      projectsCollection().createIndex({ "members.userId": 1, deletedAt: 1, _id: 1 }),
      getDB().collection("tasks").createIndex({ projectId: 1, deletedAt: 1, _id: 1 }),
      getDB().collection("task_comments").createIndex({ taskId: 1, projectId: 1, deletedAt: 1, _id: -1 }),
      getDB().collection("documents").createIndex({ projectId: 1, deletedAt: 1, _id: 1 }),
      getDB().collection("channels").createIndex({ projectId: 1, isArchived: 1, deletedAt: 1, _id: 1 }),
      getDB().collection("conversations").createIndex({ projectId: 1, "participants.userId": 1, deletedAt: 1, _id: 1 }),
      getDB().collection("messages").createIndex({ channelId: 1, threadId: 1, deletedAt: 1, _id: 1 }),
      getDB().collection("messages").createIndex({ conversationId: 1, threadId: 1, deletedAt: 1, _id: 1 }),
      getDB().collection("deliverables").createIndex({ projectId: 1, deletedAt: 1, _id: 1 }),
      getDB().collection("calendar_events").createIndex({ projectId: 1, deletedAt: 1, _id: 1 }),
      getDB().collection("halo_transcripts").createIndex({ roomId: 1, sessionId: 1, groupId: 1, _id: 1 }),
      getDB().collection("halo_meeting_chat").createIndex({ roomId: 1, sessionId: 1, groupId: 1, _id: 1 }),
      getDB().collection("halo_transcripts").createIndex({ roomId: 1, sessionId: 1, groupId: 1, createdAt: -1, _id: -1 }),
      getDB().collection("halo_meeting_chat").createIndex({ roomId: 1, sessionId: 1, groupId: 1, createdAt: -1, _id: -1 }),
      getDB().collection("deliverables").createIndex({ projectId: 1, updatedAt: -1 }),
      getDB().collection("calendar_events").createIndex(
        { projectId: 1, deletedAt: 1, searchStart: 1, searchEnd: 1 },
        { background: true },
      ),
      getDB().collection("calendar_events").createIndex(
        { projectId: 1, operationId: 1 },
        { unique: true, partialFilterExpression: { operationId: { $type: "string" } }, background: true },
      ),
      projectsCollection().createIndex(
        { "members.userId": 1, deletedAt: 1, updatedAt: -1 },
        { background: true },
      ),
      projectsCollection().createIndex(
        { identifier: 1, deletedAt: 1 },
        { background: true },
      ),
      channelsCollection().createIndex(
        { projectId: 1, isArchived: 1 },
        { background: true },
      ),
      messagesCollection().createIndex(
        { channelId: 1, threadId: 1, deletedAt: 1, createdAt: -1, _id: -1 },
        { background: true },
      ),
      messagesCollection().createIndex(
        { conversationId: 1, threadId: 1, deletedAt: 1, createdAt: -1, _id: -1 },
        { background: true },
      ),
      messagesCollection().createIndex(
        { threadId: 1, deletedAt: 1, createdAt: -1, _id: -1 },
        { background: true },
      ),
      conversationsCollection().createIndex(
        { projectId: 1, "participants.userId": 1 },
        { background: true },
      ),
      invitationsCollection().createIndex(
        { "invitee.email": 1, status: 1, expiresAt: 1 },
        { background: true },
      ),
      invitationsCollection().createIndex(
        { projectId: 1, status: 1 },
        { background: true },
      ),
      getDB().collection("documents").createIndex(
        { projectId: 1, type: 1, deletedAt: 1, updatedAt: -1 },
        { background: true },
      ),
      getDB().collection("documents").createIndex(
        { "collaborators.userId": 1, deletedAt: 1 },
        { background: true },
      ),
      getDB().collection("documents").createIndex(
        { savedBy: 1, projectId: 1, deletedAt: 1 },
        { background: true },
      ),
      getDB().collection("documents").createIndex(
        { "sharing.addToCollab": 1, "sharing.visibility": 1, projectId: 1, deletedAt: 1 },
        { background: true },
      ),
      getDB().collection("tasks").createIndex(
        { projectId: 1, deletedAt: 1, sortOrder: 1, createdAt: -1 },
        { background: true },
      ),
      getDB().collection("tasks").createIndex(
        { projectId: 1, status: 1, deletedAt: 1 },
        { background: true },
      ),
      getDB().collection("task_labels").createIndex(
        { projectId: 1 },
        { background: true },
      ),
      getDB().collection("task_cycles").createIndex(
        { projectId: 1 },
        { background: true },
      ),
      readReceiptsCollection().createIndex(
        { userId: 1, targetId: 1 },
        { unique: true, background: true },
      ),
      readReceiptsCollection().createIndex(
        { userId: 1, projectId: 1 },
        { background: true },
      ),
      getDB().collection("automations").createIndex(
        { projectId: 1, enabled: 1, "trigger.type": 1 },
        { background: true },
      ),
    ])
    console.log("Database indexes ensured")
  } catch (err) {
    console.warn("Index creation warning:", err)
  }
}

export async function disconnectDB(): Promise<void> {
  if (client) {
    await client.close()
    console.log("MongoDB disconnected")
  }
}

export function getDB(): Db {
  if (!db) throw new Error("Database not initialized — call connectDB() first")
  return db
}

export function projectsCollection(): Collection {
  return getDB().collection("projects")
}

export function channelsCollection(): Collection {
  return getDB().collection("channels")
}

export function messagesCollection(): Collection {
  return getDB().collection("messages")
}

export function conversationsCollection(): Collection {
  return getDB().collection("conversations")
}

export function invitationsCollection(): Collection {
  return getDB().collection("invitations")
}

export function usersCollection(): Collection {
  return getDB().collection("user")
}

export function readReceiptsCollection(): Collection {
  return getDB().collection("readReceipts")
}
