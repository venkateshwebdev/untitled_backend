import * as Y from "yjs"
import { createHash } from "node:crypto"
import { Binary, ObjectId, type Document, type ClientSession } from "mongodb"
import { getDB, withTransaction } from "../config/db.js"
import { ApiError } from "../utils/apiError.js"

/*
 * Live BlockNote collaboration: one authoritative Yjs document per notebook or
 * task description. Task documents are stored under a `task:` key, so the two
 * kinds never share state, rooms or operation IDs.
 *
 * Updates are validated by decoding, before they touch accepted state: they may
 * only write BlockNote's fragment, may only reference content the server has,
 * and may not leave gaps. Accepted updates are appended to `collab_updates`
 * with a per-document sequence; checkpoints (chunked, so inline images cannot
 * hit Mongo's 16 MiB document limit) compact the log.
 */

export const NOTEBOOK_FRAGMENT = "document-store"
export type CollabKind = "notebook" | "task" | "design" | "workflow"
export const isCollabKind = (value: unknown): value is CollabKind => value === "notebook" || value === "task" || value === "design" || value === "workflow"
/** Storage and room key. Notebooks keep their bare ID, which existing data uses. */
export const collabKey = (kind: CollabKind, id: string) => (kind === "notebook" ? id : `${kind}:${id}`)
/** Data-URL images are still stored inline, so single updates can be large. Base64 over HTTP must fit the 10 MB body limit. */
export const MAX_UPDATE_BYTES = 7 * 1024 * 1024
const CHECKPOINT_PART_BYTES = 4 * 1024 * 1024
const COMPACT_AFTER_UPDATES = 300
const IDLE_EVICT_MS = 60_000

export type SubmitResult =
  | { status: "accepted"; seq: number; duplicate: boolean }
  | { status: "rejected"; code: "SCHEMA_INVALID" | "HASH_MISMATCH" | "UPGRADE_REQUIRED" | "LIMIT_EXCEEDED"; reason: string }
  | { status: "retryable"; code: "DEPENDENCY_MISSING" | "NOT_INITIALIZED" | "TRANSIENT"; reason: string }

interface Entry {
  doc: Y.Doc
  seq: number
  checkpointSeq: number
  schemaVersion: number
  evictTimer: ReturnType<typeof setTimeout> | null
}

const meta = () => getDB().collection("collab_meta")
const updates = () => getDB().collection("collab_updates")
const parts = () => getDB().collection("collab_checkpoint_parts")

const cache = new Map<string, Promise<Entry | null>>()
const locks = new Map<string, Promise<unknown>>()

export async function ensureCollabIndexes() {
  await Promise.all([
    updates().createIndex({ documentId: 1, seq: 1 }, { unique: true }),
    updates().createIndex({ documentId: 1, operationId: 1 }, { unique: true }),
    parts().createIndex({ documentId: 1, version: 1, index: 1 }, { unique: true }),
  ])
}

/** Serializes work per document within this process; unique indexes guard across processes. */
function withLock<T>(documentId: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(documentId) ?? Promise.resolve()
  const next = previous.then(work, work)
  const settled = next.catch(() => undefined)
  locks.set(documentId, settled)
  void settled.then(() => {
    if (locks.get(documentId) === settled) locks.delete(documentId)
  })
  return next
}

const bytes = (value: unknown) => (value instanceof Binary ? value.buffer : (value as Uint8Array))
const sha256 = (update: Uint8Array) => createHash("sha256").update(update).digest("hex")

/** Transactional native-editor command bridge. Work happens on a fresh clone,
 * never the shared cache. Receipt/audit and this log append share one session.
 * Unique sequence indexes also fence writers in another API process. */
export function withCollabCommand<T>(id: string, kind: CollabKind, work: (state: {
  doc: Y.Doc; seq: number; schemaVersion: number; reset: () => void;
  persist: (session: ClientSession, actorId: string, operationId: string) => Promise<{ seq: number; update: Uint8Array }>;
}) => Promise<T>) {
  const key = collabKey(kind, id)
  return withLock(key, async () => {
    const original = await load(key)
    let doc = new Y.Doc()
    let touched = false
    if (original) Y.applyUpdate(doc, Y.encodeStateAsUpdate(original.doc))
    const vector = Y.encodeStateVector(doc)
    const seq = original?.seq ?? 0
    try {
      if (doc.store.pendingDs || doc.store.pendingStructs) throw ApiError.conflict("Live document dependencies are incomplete")
      return await work({ get doc() { return doc }, seq, schemaVersion: original?.schemaVersion ?? 1,
        reset: () => { doc.destroy(); doc = new Y.Doc(); if (original) Y.applyUpdate(doc, Y.encodeStateAsUpdate(original.doc)) },
        persist: async (session, actorId, operationId) => {
          touched = true
          const update = Y.encodeStateAsUpdate(doc, vector)
          if (update.byteLength > MAX_UPDATE_BYTES) throw ApiError.badRequest("Document change exceeds the collaboration limit")
          const now = new Date().toISOString()
          if (!original) await meta().insertOne({ _id: key as unknown as Document["_id"], schemaVersion: 1, checkpointSeq: 0, checkpointVersion: 0, checkpointParts: 0, seededBy: actorId, createdAt: now }, { session })
          await updates().insertOne({ documentId: key, seq: seq + 1, operationId, hash: sha256(update), userId: actorId, update: new Binary(update), createdAt: now }, { session })
          await getDB().collection(kind === "task" ? "tasks" : "documents").updateOne({ _id: new ObjectId(id), deletedAt: null }, { $set: kind === "task" ? { "descriptionCollab.enabled": true, "descriptionCollab.since": now } : { "collab.enabled": true, "collab.since": now } }, { session })
          return { seq: seq + 1, update }
        },
      })
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw ApiError.conflict("Document content changed. Read the current sequence and retry")
      throw error
    } finally {
      // Also discard after an ambiguous transaction outcome; replay rebuilds
      // durable state and checks the command receipt before changing anything.
      if (touched) evict(key)
      original?.doc.destroy()
      doc.destroy()
    }
  })
}

async function load(documentId: string): Promise<Entry | null> {
  const record = await meta().findOne({ _id: documentId as unknown as Document["_id"] })
  if (!record) return null
  const doc = new Y.Doc()
  if (record.checkpointVersion) {
    const chunks = await parts()
      .find({ documentId, version: record.checkpointVersion })
      .sort({ index: 1 })
      .toArray()
    if (chunks.length !== record.checkpointParts) throw new Error(`Checkpoint for ${documentId} is incomplete`)
    Y.applyUpdate(doc, Buffer.concat(chunks.map((chunk) => Buffer.from(bytes(chunk.data)))))
  }
  let seq = record.checkpointSeq ?? 0
  for await (const entry of updates().find({ documentId, seq: { $gt: seq } }).sort({ seq: 1 })) {
    Y.applyUpdate(doc, bytes(entry.update))
    seq = entry.seq
  }
  if (doc.store.pendingStructs || doc.store.pendingDs)
    console.error(`[collab] ${documentId} has unresolved dependencies after load`)
  return { doc, seq, checkpointSeq: record.checkpointSeq ?? 0, schemaVersion: record.schemaVersion, evictTimer: null }
}

async function entryFor(documentId: string): Promise<Entry | null> {
  let pending = cache.get(documentId)
  if (!pending) {
    pending = load(documentId)
    cache.set(documentId, pending)
    pending.then((entry) => entry ?? cache.delete(documentId), () => cache.delete(documentId))
  }
  return pending
}

function evict(documentId: string) {
  void cache.get(documentId)?.then((entry) => {
    if (entry?.evictTimer) clearTimeout(entry.evictTimer)
    entry?.doc.destroy()
  })
  cache.delete(documentId)
}

type Check = { ok: true; empty: boolean } | { ok: false; code: "SCHEMA_INVALID" | "DEPENDENCY_MISSING"; reason: string }

/**
 * Structural validation without applying: decodable, writes only the notebook
 * fragment, contiguous per client, and every referenced item exists either on
 * the server or earlier in this update.
 */
export function checkUpdate(update: Uint8Array, known: Map<number, number>, kind: CollabKind = "notebook"): Check {
  let decoded: ReturnType<typeof Y.decodeUpdate>
  try {
    decoded = Y.decodeUpdate(update)
  } catch {
    return { ok: false, code: "SCHEMA_INVALID", reason: "Update bytes could not be decoded" }
  }
  // Permanent problems first, so a forbidden write is never reported as retryable.
  for (const struct of decoded.structs) {
    if (!(struct instanceof Y.Item)) continue
    const parent = struct.parent as unknown
    if (typeof parent === "string" && parent !== (kind === "design" || kind === "workflow" ? "scene" : NOTEBOOK_FRAGMENT))
      return { ok: false, code: "SCHEMA_INVALID", reason: "Update writes outside the shared document" }
    if (struct.content.constructor.name === "ContentDoc")
      return { ok: false, code: "SCHEMA_INVALID", reason: "Embedded documents are not supported" }
  }
  const ranges = new Map<number, { start: number; end: number }>()
  for (const struct of decoded.structs) {
    const { client, clock } = struct.id
    if (struct instanceof Y.Skip) return { ok: false, code: "DEPENDENCY_MISSING", reason: "Update has a gap" }
    const range = ranges.get(client)
    if (!range) {
      if (clock > (known.get(client) ?? 0)) return { ok: false, code: "DEPENDENCY_MISSING", reason: "Earlier changes are missing" }
      ranges.set(client, { start: clock, end: clock + struct.length })
    } else {
      if (clock !== range.end) return { ok: false, code: "DEPENDENCY_MISSING", reason: "Update has a gap" }
      range.end += struct.length
    }
  }
  const has = (id: { client: number; clock: number } | null) => {
    if (!id) return true
    if (id.clock < (known.get(id.client) ?? 0)) return true
    const range = ranges.get(id.client)
    return !!range && id.clock >= range.start && id.clock < range.end
  }
  for (const struct of decoded.structs) {
    if (!(struct instanceof Y.Item)) continue
    const parent = struct.parent as unknown
    const references = [struct.origin, struct.rightOrigin, parent && typeof parent === "object" ? (parent as Y.ID) : null]
    if (!references.every(has)) return { ok: false, code: "DEPENDENCY_MISSING", reason: "Update references missing content" }
  }
  for (const [client, deletes] of decoded.ds.clients)
    for (const item of deletes)
      if (!has({ client, clock: item.clock + item.len - 1 }))
        return { ok: false, code: "DEPENDENCY_MISSING", reason: "Update deletes missing content" }
  return { ok: true, empty: decoded.structs.length === 0 && decoded.ds.clients.size === 0 }
}

/** Accepts one client update. Idempotent per (document, operationId). */
export function submitUpdate(input: {
  kind?: CollabKind
  documentId: string
  operationId: string
  update: Uint8Array
  userId: string
  schemaVersion: number
}): Promise<SubmitResult> {
  const { operationId, update, userId, schemaVersion } = input
  const documentId = collabKey(input.kind ?? "notebook", input.documentId)
  if (update.byteLength > MAX_UPDATE_BYTES)
    return Promise.resolve({ status: "rejected", code: "LIMIT_EXCEEDED", reason: "Change is too large" })
  return withLock(documentId, async (): Promise<SubmitResult> => {
    const hash = sha256(update)
    const previous = await updates().findOne({ documentId, operationId }, { projection: { seq: 1, hash: 1 } })
    if (previous)
      return previous.hash === hash
        ? { status: "accepted", seq: previous.seq, duplicate: true }
        : { status: "rejected", code: "HASH_MISMATCH", reason: "Operation ID reused with different content" }

    const entry = await entryFor(documentId)
    if (!entry) return { status: "retryable", code: "NOT_INITIALIZED", reason: "Document is not ready for live editing" }
    if (schemaVersion < entry.schemaVersion)
      return { status: "rejected", code: "UPGRADE_REQUIRED", reason: "Refresh to keep editing" }

    const check = checkUpdate(update, Y.decodeStateVector(Y.encodeStateVector(entry.doc)), input.kind ?? "notebook")
    if (!check.ok)
      return check.code === "DEPENDENCY_MISSING"
        ? { status: "retryable", code: "DEPENDENCY_MISSING", reason: check.reason }
        : { status: "rejected", code: "SCHEMA_INVALID", reason: check.reason }
    if (check.empty) return { status: "accepted", seq: entry.seq, duplicate: false }

    Y.applyUpdate(entry.doc, update, "server")
    if (entry.doc.store.pendingStructs || entry.doc.store.pendingDs) {
      evict(documentId)
      return { status: "rejected", code: "SCHEMA_INVALID", reason: "Update could not be integrated" }
    }
    const seq = entry.seq + 1
    try {
      await updates().insertOne(
        { documentId, seq, operationId, hash, userId, update: new Binary(update), createdAt: new Date().toISOString() },
        { writeConcern: { w: "majority" } },
      )
    } catch (error) {
      // The cached state now holds an unpersisted update; rebuild from storage.
      evict(documentId)
      if ((error as { code?: number }).code === 11000)
        return { status: "retryable", code: "TRANSIENT", reason: "Another server accepted a change first" }
      throw error
    }
    entry.seq = seq
    if (schemaVersion > entry.schemaVersion) {
      entry.schemaVersion = schemaVersion
      await meta().updateOne({ _id: documentId as unknown as Document["_id"] }, { $max: { schemaVersion } })
    }
    if (seq - entry.checkpointSeq >= COMPACT_AFTER_UPDATES) void compactKey(documentId).catch((error) =>
      console.error(`[collab] compaction failed for ${documentId}:`, error))
    return { status: "accepted", seq, duplicate: false }
  })
}

/**
 * First conversion of an existing notebook or task description. The unique meta
 * `_id` makes the first seed win; later seeders are told to load the server copy instead.
 */
export async function seedDocument(input: {
  kind?: CollabKind
  documentId: string
  update: Uint8Array
  userId: string
  schemaVersion: number
}): Promise<{ status: "seeded" | "already-seeded"; seq: number } | { status: "rejected"; reason: string }> {
  const { update, userId, schemaVersion } = input
  const kind = input.kind ?? "notebook"
  const documentId = collabKey(kind, input.documentId)
  if (update.byteLength > MAX_UPDATE_BYTES) return { status: "rejected", reason: "Content is too large for live editing" }
  const check = checkUpdate(update, new Map(), kind)
  if (!check.ok || check.empty) return { status: "rejected", reason: check.ok ? "Seed is empty" : check.reason }
  return withLock(documentId, async () => {
    const now = new Date().toISOString()
    try {
      await withTransaction(async (session) => {
        await meta().insertOne(
          { _id: documentId as unknown as Document["_id"], schemaVersion, checkpointSeq: 0, checkpointVersion: 0, checkpointParts: 0, seededBy: userId, createdAt: now },
          { session },
        )
        await updates().insertOne(
          { documentId, seq: 1, operationId: "seed", hash: sha256(update), userId, update: new Binary(update), createdAt: now },
          { session },
        )
        // Marks the JSON copy as a derived snapshot (see the document and task controllers).
        await getDB().collection(kind === "task" ? "tasks" : "documents").updateOne(
          { _id: new ObjectId(input.documentId) },
          { $set: kind === "task"
            ? { "descriptionCollab.enabled": true, "descriptionCollab.since": now }
            : { "collab.enabled": true, "collab.since": now } },
          { session },
        )
      })
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        const entry = await entryFor(documentId)
        return { status: "already-seeded" as const, seq: entry?.seq ?? 0 }
      }
      throw error
    }
    evict(documentId)
    return { status: "seeded" as const, seq: 1 }
  })
}

/** State a client is missing, plus what it needs to know about the document. */
export async function stateFor(id: string, stateVector?: Uint8Array, kind: CollabKind = "notebook") {
  const documentId = collabKey(kind, id)
  const entry = await entryFor(documentId)
  if (!entry) return null
  touch(documentId, entry)
  return {
    update: Y.encodeStateAsUpdate(entry.doc, stateVector),
    stateVector: Y.encodeStateVector(entry.doc),
    seq: entry.seq,
    schemaVersion: entry.schemaVersion,
  }
}

/** Keeps a document cached while it is in use; evicts it after an idle period. */
function touch(documentId: string, entry: Entry) {
  if (entry.evictTimer) clearTimeout(entry.evictTimer)
  entry.evictTimer = setTimeout(() => {
    void compactKey(documentId).catch(() => undefined).finally(() => evict(documentId))
  }, IDLE_EVICT_MS)
  entry.evictTimer.unref?.()
}

/** Writes a chunked checkpoint and drops the log it covers, atomically. */
export function compact(id: string, kind: CollabKind = "notebook") {
  return compactKey(collabKey(kind, id))
}

function compactKey(documentId: string) {
  return withLock(documentId, async () => {
    const entry = await entryFor(documentId)
    if (!entry || entry.seq <= entry.checkpointSeq) return
    const record = await meta().findOne({ _id: documentId as unknown as Document["_id"] })
    if (!record) return
    const state = Buffer.from(Y.encodeStateAsUpdate(entry.doc))
    const version = (record.checkpointVersion ?? 0) + 1
    const chunks: Buffer[] = []
    for (let offset = 0; offset < state.length; offset += CHECKPOINT_PART_BYTES)
      chunks.push(state.subarray(offset, offset + CHECKPOINT_PART_BYTES))
    const seq = entry.seq
    await withTransaction(async (session) => {
      await parts().insertMany(
        chunks.map((data, index) => ({ documentId, version, index, data: new Binary(data) })),
        { session },
      )
      await meta().updateOne(
        { _id: documentId as unknown as Document["_id"], checkpointVersion: record.checkpointVersion ?? 0 },
        { $set: { checkpointVersion: version, checkpointParts: chunks.length, checkpointSeq: seq, updatedAt: new Date().toISOString() } },
        { session },
      )
      await updates().deleteMany({ documentId, seq: { $lte: seq } }, { session })
      await parts().deleteMany({ documentId, version: { $lt: version } }, { session })
    })
    entry.checkpointSeq = seq
  })
}

/** Test hook: drop in-memory state so the next read comes from storage. */
export function resetCollabCache() {
  for (const id of [...cache.keys()]) evict(id)
}
