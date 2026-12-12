import { authenticatedAwareness } from "./awareness.js"
import type { Server, Socket } from "socket.io"
import { isResourceId } from "../middleware/projectAccess.js"
import { ApiError } from "../utils/apiError.js"
import { assertCollabAccess } from "./access.js"
import {
  MAX_UPDATE_BYTES, collabKey, isCollabKind, stateFor, submitUpdate, type CollabKind, type SubmitResult,
} from "./notebookCollab.js"

/** Live-session messages above this size use the HTTP routes instead. */
export const SOCKET_STATE_BYTES = 512 * 1024
const AWARENESS_BYTES = 16 * 1024
const WRITE_CHECK_TTL_MS = 5_000

export const collabRoom = (documentId: string, kind: CollabKind = "notebook") => `collab:${collabKey(kind, documentId)}`

type Ack = (response: unknown) => void
const toBytes = (value: unknown): Uint8Array | null =>
  value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : null

/** Rechecks write access at most every few seconds per socket and document. */
const writeChecks = new WeakMap<Socket, Map<string, number>>()
export function clearCollabWriteCheck(socket: Socket, kind: CollabKind, documentId: string) {
  writeChecks.get(socket)?.delete(collabRoom(documentId, kind))
}
async function assertCanWrite(socket: Socket, kind: CollabKind, documentId: string, userId: string) {
  const checks = writeChecks.get(socket) ?? new Map<string, number>()
  writeChecks.set(socket, checks)
  const room = collabRoom(documentId, kind)
  if ((checks.get(room) ?? 0) > Date.now()) return
  checks.delete(room)
  await assertCollabAccess(kind, documentId, userId, true)
  checks.set(room, Date.now() + WRITE_CHECK_TTL_MS)
}

/** Shared by socket and HTTP submissions so both follow the same rules and broadcast. */
export async function acceptAndBroadcast(
  io: Server,
  input: { kind?: CollabKind; documentId: string; operationId: string; update: Uint8Array; userId: string; schemaVersion: number },
  except?: string,
): Promise<SubmitResult> {
  const kind = input.kind ?? "notebook"
  const result = await submitUpdate({ ...input, kind })
  if (result.status === "accepted" && !result.duplicate) {
    const room = collabRoom(input.documentId, kind)
    const target = except ? io.to(room).except(except) : io.to(room)
    target.emit("collab:update", { kind, documentId: input.documentId, update: input.update, seq: result.seq })
  }
  return result
}

export function registerCollabHandlers(io: Server, socket: Socket, userId: string) {
  /** Awareness client IDs per live room, so peers can drop this tab's cursor on leave. */
  const presenceReadChecks = new Map<string, number>()
  const awarenessIds = new Map<string, { kind: CollabKind; documentId: string; clientId: number }>()

  const handle = (
    event: string,
    handler: (data: Record<string, unknown>, target: { kind: CollabKind; documentId: string; room: string }) => Promise<unknown>,
  ) => {
    socket.on(event, (data: unknown, ack?: unknown) => {
      const reply: Ack = typeof ack === "function" ? (ack as Ack) : () => undefined
      const input = (data && typeof data === "object" ? data : {}) as Record<string, unknown>
      // Clients from before task descriptions went live send no kind.
      const kind = input.kind ?? "notebook"
      if (!isResourceId(input.documentId) || !isCollabKind(kind)) {
        reply({ status: "rejected", code: "INVALID_INPUT" })
        return
      }
      const target = { kind, documentId: input.documentId, room: collabRoom(input.documentId, kind) }
      handler(input, target).then(reply, (error: unknown) => {
        if (!(error instanceof ApiError)) console.error(`[collab] ${event} failed:`, error)
        const denied = error instanceof ApiError && [401, 403, 404].includes(error.statusCode)
        reply(denied ? { status: "denied" } : { status: "retryable", code: "TRANSIENT" })
      })
    })
  }

  const leave = (room: string) => {
    const joined = awarenessIds.get(room)
    awarenessIds.delete(room)
    presenceReadChecks.delete(room)
    void socket.leave(room)
    if (joined)
      socket.to(room).emit("collab:awareness-left", { kind: joined.kind, documentId: joined.documentId, clientIds: [joined.clientId] })
  }

  handle("collab:join", async (data, { kind, documentId, room }) => {
    clearCollabWriteCheck(socket, kind, documentId)
    const schemaVersion = Number(data.schemaVersion)
    try {
      await assertCollabAccess(kind, documentId, userId)
    } catch (error) {
      leave(room)
      throw error
    }
    const canWrite = await assertCollabAccess(kind, documentId, userId, true).then(() => true, () => false)
    const state = await stateFor(documentId, toBytes(data.stateVector) ?? undefined, kind)
    if (!state) return { status: "needs-seed", canWrite }
    await socket.join(room)
    presenceReadChecks.set(room, Date.now() + WRITE_CHECK_TTL_MS)
    if (Number.isSafeInteger(data.awarenessClientId) && Number(data.awarenessClientId) >= 0 && Number(data.awarenessClientId) <= 0xffffffff)
      awarenessIds.set(room, { kind, documentId, clientId: data.awarenessClientId as number })
    // Existing participants re-announce their cursors so the newcomer sees everyone.
    socket.to(room).emit("collab:peer-joined", { kind, documentId })
    const upgradeRequired = !Number.isSafeInteger(schemaVersion) || schemaVersion < state.schemaVersion
    const small = state.update.byteLength <= SOCKET_STATE_BYTES
    return {
      status: "ready",
      canWrite: canWrite && !upgradeRequired,
      upgradeRequired,
      seq: state.seq,
      stateVector: state.stateVector,
      // Large states are fetched over HTTP to stay under the socket message limit.
      ...(small ? { update: state.update } : { fetchState: true }),
    }
  })

  handle("collab:update", async (data, { kind, documentId, room }) => {
    const update = toBytes(data.update)
    if (!socket.rooms.has(room)) return { status: "rejected", code: "NOT_JOINED" }
    if (!update || typeof data.operationId !== "string" || !/^[0-9a-f-]{36}$/.test(data.operationId))
      return { status: "rejected", code: "INVALID_INPUT" }
    if (update.byteLength > MAX_UPDATE_BYTES) return { status: "rejected", code: "LIMIT_EXCEEDED" }
    await assertCanWrite(socket, kind, documentId, userId)
    return acceptAndBroadcast(
      io,
      { kind, documentId, operationId: data.operationId, update, userId, schemaVersion: Number(data.schemaVersion) },
      socket.id,
    )
  })

  handle("collab:awareness", async (data, { kind, documentId, room }) => {
    const update = toBytes(data.update)
    if (!update || update.byteLength > AWARENESS_BYTES || !socket.rooms.has(room)) return { status: "ignored" }
    const joined = awarenessIds.get(room)
    if (!joined) return { status: "ignored" }
    if ((presenceReadChecks.get(room) ?? 0) < Date.now()) {
      try { await assertCollabAccess(kind, documentId, userId) } catch (error) { leave(room); throw error }
      presenceReadChecks.set(room, Date.now() + WRITE_CHECK_TTL_MS)
    }
    const authenticated = authenticatedAwareness(update, joined.clientId, { id: userId, name: socket.data?.userName || userId })
    if (!authenticated) return { status: "ignored" }
    socket.to(room).volatile.emit("collab:awareness", { kind, documentId, update: authenticated })
    return { status: "ok" }
  })

  handle("collab:leave", async (_data, { room }) => {
    leave(room)
    return { status: "ok" }
  })

  socket.on("disconnecting", () => {
    for (const room of [...awarenessIds.keys()]) leave(room)
  })
}
