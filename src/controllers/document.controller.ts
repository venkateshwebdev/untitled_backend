import { createHash, randomUUID } from "node:crypto"
import { authorizedDocument, executeDocumentCommand, saveDocumentSnapshot } from "../commands/document.js"
import { materializeNative } from "../commands/documentContent.js"
import { publishDocumentResult } from "../commands/documentEffects.js"
function localIntent(projectId: unknown, type: unknown, clientId: unknown) {
  const hash = createHash("sha256").update(JSON.stringify([projectId, type, clientId])).digest("hex")
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}
import { Request, Response } from "express"
import { ObjectId } from "mongodb"
import { getDB } from "../config/db.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { validateObjectId } from "../middleware/validate.js"
import * as Y from "yjs"
import { stateFor } from "../collab/notebookCollab.js"

function documentsCollection() {
  return getDB().collection("documents")
}

async function assertProjectMembership(projectId: string, userId: string) {
  if (!ObjectId.isValid(projectId)) throw ApiError.badRequest("Invalid project ID")
  const project = await getDB().collection("projects").findOne({
    _id: new ObjectId(projectId),
    deletedAt: null,
    "members.userId": userId,
  })
  if (!project) throw ApiError.forbidden("No access to this project")
}

async function canAccessDocument(doc: any, userId: string) {
  const isOwner = doc.ownerId === userId
  const collab = (doc.collaborators ?? []).find((c: any) => c.userId === userId)
  const isPublic = doc.sharing?.visibility === "public"
  const isProjectVisible = doc.sharing?.visibility === "project"
  const hasProjectVisibility = isProjectVisible
    ? !!(await getDB().collection("projects").findOne({
        _id: new ObjectId(doc.projectId),
        deletedAt: null,
        "members.userId": userId,
      }))
    : false
  return { isOwner, collab, isPublic, isProjectVisible, allowed: isOwner || !!collab || isPublic || hasProjectVisibility }
}

export async function createDocument(req: Request, res: Response) {
  const { projectId, type, name, content, clientId } = req.body
  const operationId = req.body.operationId ?? (clientId ? localIntent(projectId, type, clientId) : randomUUID())
  const result = await executeDocumentCommand({ type: "document.create", projectId, kind: type, name, ...(content !== undefined ? { content } : {}), ...(clientId ? { clientId } : {}), operationId }, req.user)
  await publishDocumentResult(result, req.user)
  const doc = await authorizedDocument(result.document!._id, projectId, req.user.id)
  return ApiResponse.created(res, { ...doc, _id: doc._id.toString(), revision: doc.revision ?? 0 })
}

export async function getDocument(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")

  await authorizedDocument(id, undefined, req.user.id)
  const { isOwner, collab, isPublic, isProjectVisible, allowed } = await canAccessDocument(doc, req.user.id)
  if (!allowed) {
    throw ApiError.forbidden("You do not have access to this document")
  }

  let userAccess: "admin" | "edit" | "view" = "view"
  if (isOwner) {
    userAccess = "admin"
  } else if (collab?.access === "admin") {
    userAccess = "admin"
  } else if (collab?.access === "edit" || ((isProjectVisible || isPublic) && doc.sharing?.generalAccess === "edit")) {
    userAccess = "edit"
  }

  if (doc.collab?.enabled) {
    const live = await stateFor(id, undefined, doc.type)
    if (!live) throw ApiError.conflict("Live document state is unavailable")
    if (live) { const shared = new Y.Doc(); Y.applyUpdate(shared, live.update); doc.content = materializeNative(shared, doc.type); shared.destroy() }
  }
  return ApiResponse.success(res, { ...doc, _id: doc._id.toString(), userAccess, revision: doc.revision ?? 0 })
}

export async function listDocuments(req: Request, res: Response) {
  const projectId = req.query.projectId as string
  const type = req.query.type as string
  const tab = req.query.tab as string | undefined

  if (!projectId) throw ApiError.badRequest("projectId is required")

  await assertProjectMembership(projectId, req.user.id)
  let filter: Record<string, unknown>

  if (tab === "saved") {
    filter = {
      projectId,
      deletedAt: null,
      $or: [
        { ownerId: req.user.id },
        { savedBy: req.user.id },
      ],
    }
  } else {
    filter = {
      projectId,
      deletedAt: null,
      $or: [
        { ownerId: req.user.id },
        { "collaborators.userId": req.user.id },
        { "sharing.visibility": { $in: ["project", "public"] } },
      ],
    }
  }

  filter = { $and: [filter, { $or: [{ ownerId: req.user.id }, { "collaborators.userId": req.user.id }, { "sharing.visibility": { $in: ["project", "public"] } }] }] }
  if (type) filter.type = type

  const docs = await documentsCollection()
    .find(filter)
    .project({ content: 0, versions: 0 })
    .sort({ updatedAt: -1 })
    .limit(100)
    .toArray()

  const userId = req.user.id
  const data = docs.map((d) => ({
    ...d,
    _id: d._id.toString(),
    revision: d.revision ?? 0,
    isSavedByMe: d.ownerId === userId || (d.savedBy ?? []).includes(userId),
  }))
  return ApiResponse.success(res, { data })
}

export async function updateDocument(req: Request, res: Response) {
  validateObjectId(req.params.id, "document ID")
  const doc = await authorizedDocument(req.params.id, undefined, req.user.id, "write")
  const { name, content, snapshotSeq, operationId = randomUUID(), revision = doc.revision ?? 0 } = req.body
  if (content !== undefined && doc.collab?.enabled && (!Number.isSafeInteger(snapshotSeq) || snapshotSeq < 0)) throw ApiError.conflict("This file now uses live editing. Refresh the page to keep editing.")
  let result: Awaited<ReturnType<typeof executeDocumentCommand>> | undefined
  if (content !== undefined && !doc.collab?.enabled) result = await executeDocumentCommand({ type: "document.replace-content", projectId: doc.projectId, id: req.params.id, revision, operationId, content, ...(name !== undefined ? { name } : {}) }, req.user)
  else if (name !== undefined) result = await executeDocumentCommand({ type: "document.rename", projectId: doc.projectId, id: req.params.id, revision, operationId, name }, req.user)
  if (result) await publishDocumentResult(result, req.user)
  const snapshot = content !== undefined && doc.collab?.enabled ? await saveDocumentSnapshot(req.params.id, req.user, content, snapshotSeq) : null
  return ApiResponse.success(res, { success: true, applied: snapshot?.applied ?? true, updatedAt: snapshot?.updatedAt ?? result?.document?.updatedAt ?? doc.updatedAt, revision: result?.document?.revision ?? doc.revision ?? 0, versionId: result?.versionId })
}

export async function updateSharing(req: Request, res: Response) {
  const doc = await authorizedDocument(req.params.id, undefined, req.user.id, "admin")
  const { visibility, generalAccess, addToCollab, collaborators, operationId = randomUUID(), revision = doc.revision ?? 0 } = req.body
  const result = await executeDocumentCommand({ type: "document.sharing", projectId: doc.projectId, id: req.params.id, operationId, revision,
    ...(visibility !== undefined ? { visibility } : {}), ...(generalAccess !== undefined ? { generalAccess } : {}), ...(addToCollab !== undefined ? { addToCollab } : {}),
    ...(collaborators !== undefined ? { collaborators: Array.isArray(collaborators) ? collaborators.map(({ userId, access }: { userId: unknown; access: unknown }) => ({ userId, access })) : collaborators } : {}),
  }, req.user)
  await publishDocumentResult(result, req.user)
  return ApiResponse.success(res, { success: true, revision: result.document?.revision })
}

export async function deleteDocument(req: Request, res: Response) {
  const doc = await authorizedDocument(req.params.id, undefined, req.user.id, "read", undefined, true)
  const result = await executeDocumentCommand({ type: "document.delete", projectId: doc.projectId, id: req.params.id, revision: req.body?.revision ?? doc.revision ?? 0, operationId: req.body?.operationId ?? randomUUID() }, req.user)
  await publishDocumentResult(result, req.user)
  return ApiResponse.success(res, { success: true })
}

/** Structured editor/MCP commands also have a normal authenticated REST port. */
export async function documentCommand(req: Request, res: Response) {
  if (typeof req.body?.command?.id !== "string") throw ApiError.badRequest("A document command is required")
  if (req.body.command.id.toLowerCase() !== req.params.id.toLowerCase()) throw ApiError.badRequest("Command document does not match the URL")
  const result = await executeDocumentCommand(req.body.command, req.user)
  await publishDocumentResult(result, req.user)
  const { broadcast: _broadcast, ...response } = result as typeof result & { broadcast?: unknown }
  return ApiResponse.success(res, response)
}

export async function getVersions(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")

  await authorizedDocument(id, undefined, req.user.id)
  const access = await canAccessDocument(doc, req.user.id)
  if (!access.allowed) {
    throw ApiError.forbidden("You do not have access to this document")
  }

  return ApiResponse.success(res, { data: doc.versions ?? [] })
}

export async function requestAccess(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")

  const existingRequests: any[] = doc.accessRequests ?? []
  const alreadyRequested = existingRequests.some((r: any) => r.userId === req.user.id)
  if (alreadyRequested) {
    return ApiResponse.success(res, { success: true, alreadyRequested: true })
  }

  await documentsCollection().updateOne(
    { _id: new ObjectId(id) },
    {
      $push: {
        accessRequests: {
          userId: req.user.id,
          userName: req.user.name,
          userEmail: req.user.email,
          requestedAt: new Date().toISOString(),
          status: "pending",
        },
      } as any,
    },
  )

  return ApiResponse.success(res, { success: true })
}

async function personalSetting(req: Request, res: Response, type: "document.star" | "document.save" | "document.pin") {
  const doc = await authorizedDocument(req.params.id, undefined, req.user.id)
  const field = type === "document.star" ? "starred" : type === "document.save" ? "saved" : "pinned"
  const current = type === "document.star" ? (doc.starredBy ?? []).includes(req.user.id) : type === "document.save" ? (doc.savedBy ?? []).includes(req.user.id) : !!doc.pinned
  const result = await executeDocumentCommand({ type, projectId: doc.projectId, id: req.params.id, operationId: req.body?.operationId ?? randomUUID(), [field]: req.body?.[field] ?? !current, ...(type === "document.pin" ? { revision: req.body?.revision ?? doc.revision ?? 0 } : {}) }, req.user)
  await publishDocumentResult(result, req.user)
  return ApiResponse.success(res, { [field]: type === "document.star" ? result.document?.starred : type === "document.save" ? result.document?.isSavedByMe : result.document?.pinned, revision: result.document?.revision })
}
export const toggleStar = (req: Request, res: Response) => personalSetting(req, res, "document.star")
export const togglePin = (req: Request, res: Response) => personalSetting(req, res, "document.pin")
export const toggleSaveToLibrary = (req: Request, res: Response) => personalSetting(req, res, "document.save")
