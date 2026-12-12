import { ObjectId } from "mongodb"
import { getDB } from "../config/db.js"
import type { Request, Response } from "express"
import { getIO } from "../config/socket.js"
import { validateObjectId } from "../middleware/validate.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { assertCollabAccess } from "../collab/access.js"
import { seedDocument, stateFor, type CollabKind } from "../collab/notebookCollab.js"
import { acceptAndBroadcast } from "../collab/socketHandlers.js"

/*
 * HTTP side of live editing (native documents and task descriptions), for payloads too
 * large for a socket message (initial conversion, pasted images, large catch-up
 * states). Uses the same acceptance service and broadcast as the socket path.
 */

function decode(value: unknown, label: string): Uint8Array {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0)
    throw ApiError.badRequest(`${label} must be base64`)
  return new Uint8Array(Buffer.from(value, "base64"))
}

function schemaVersionOf(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw ApiError.badRequest("schemaVersion is required")
  return value as number
}

const getState = (kind: CollabKind) => async (req: Request, res: Response) => {
  const { id } = req.params
  validateObjectId(id, `${kind} ID`)
  await assertCollabAccess(kind, id, req.user.id)
  const vector = typeof req.query.stateVector === "string" ? decode(req.query.stateVector, "stateVector") : undefined
  const state = await stateFor(id, vector, kind)
  if (!state) return ApiResponse.success(res, { status: "needs-seed" })
  return ApiResponse.success(res, {
    status: "ready",
    update: Buffer.from(state.update).toString("base64"),
    stateVector: Buffer.from(state.stateVector).toString("base64"),
    seq: state.seq,
    schemaVersion: state.schemaVersion,
  })
}

const seed = (kind: CollabKind) => async (req: Request, res: Response) => {
  const { id } = req.params
  validateObjectId(id, `${kind} ID`)
  await assertCollabAccess(kind, id, req.user.id, true)
  const result = await seedDocument({
    kind,
    documentId: id,
    update: decode(req.body?.update, "update"),
    userId: req.user.id,
    schemaVersion: schemaVersionOf(req.body?.schemaVersion),
  })
  if (result.status === "rejected") throw ApiError.badRequest(result.reason)
  return ApiResponse.success(res, result)
}

const submit = (kind: CollabKind) => async (req: Request, res: Response) => {
  const { id } = req.params
  validateObjectId(id, `${kind} ID`)
  const operationId = req.body?.operationId
  if (typeof operationId !== "string" || !/^[0-9a-f-]{36}$/.test(operationId))
    throw ApiError.badRequest("operationId must be a UUID")
  await assertCollabAccess(kind, id, req.user.id, true)
  const result = await acceptAndBroadcast(getIO(), {
    kind,
    documentId: id,
    operationId,
    update: decode(req.body?.update, "update"),
    userId: req.user.id,
    schemaVersion: schemaVersionOf(req.body?.schemaVersion),
  })
  return ApiResponse.success(res, result)
}

const documentHandler = (factory: (kind: CollabKind) => (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response) => {
  validateObjectId(req.params.id, "document ID")
  const document = await getDB().collection("documents").findOne({ _id: new ObjectId(req.params.id), deletedAt: null }, { projection: { type: 1 } })
  if (!document || !["notebook", "design", "workflow"].includes(document.type)) throw ApiError.notFound("Document not found")
  return factory(document.type)(req, res)
}
export const getCollabState = documentHandler(getState)
export const seedCollab = documentHandler(seed)
export const submitCollabUpdate = documentHandler(submit)
export const getTaskCollabState = getState("task")
export const seedTaskCollab = seed("task")
export const submitTaskCollabUpdate = submit("task")
