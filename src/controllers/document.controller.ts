import { Request, Response } from "express"
import { ObjectId } from "mongodb"
import { getDB } from "../config/db.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { validateObjectId } from "../middleware/validate.js"
import { processEvent } from "../automation/engine.js"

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

  if (!projectId || !type || !name) {
    throw ApiError.badRequest("projectId, type, and name are required")
  }

  if (!["notebook", "design", "workflow"].includes(type)) {
    throw ApiError.badRequest("type must be notebook, design, or workflow")
  }
  await assertProjectMembership(projectId, req.user.id)

  if (clientId) {
    const existing = await documentsCollection().findOne({
      clientId,
      ownerId: req.user.id,
      deletedAt: null,
    })
    if (existing) {
      return ApiResponse.success(res, { ...existing, _id: existing._id.toString() })
    }
  }

  const trimmedName = name.trim()
  const recentDuplicate = await documentsCollection().findOne({
    projectId,
    type,
    name: trimmedName,
    ownerId: req.user.id,
    deletedAt: null,
    createdAt: { $gte: new Date(Date.now() - 5000).toISOString() },
  })

  if (recentDuplicate) {
    return ApiResponse.success(res, { ...recentDuplicate, _id: recentDuplicate._id.toString() })
  }

  const now = new Date().toISOString()

  const doc: Record<string, unknown> = {
    projectId,
    type,
    name: trimmedName,
    content: content ?? {},
    ownerId: req.user.id,
    ownerName: req.user.name,
    collaborators: [
      { userId: req.user.id, name: req.user.name, email: req.user.email, access: "admin" },
    ],
    sharing: { visibility: "private" },
    savedBy: [req.user.id],
    versions: [
      { id: new ObjectId().toString(), timestamp: now, userId: req.user.id, userName: req.user.name, action: "created" },
    ],
    pinned: false,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }

  if (clientId) doc.clientId = clientId

  const result = await documentsCollection().insertOne(doc)
  return ApiResponse.created(res, { ...doc, _id: result.insertedId.toString() })
}

export async function getDocument(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")

  const { isOwner, collab, isPublic, isProjectVisible, allowed } = await canAccessDocument(doc, req.user.id)
  if (!allowed) {
    throw ApiError.forbidden("You do not have access to this document")
  }

  let userAccess: "admin" | "edit" | "view" = "view"
  if (isOwner) {
    userAccess = "admin"
  } else if (collab) {
    userAccess = collab.access
  } else if (isProjectVisible || isPublic) {
    userAccess = doc.sharing?.generalAccess === "edit" ? "edit" : "view"
  }

  return ApiResponse.success(res, { ...doc, _id: doc._id.toString(), userAccess })
}

export async function listDocuments(req: Request, res: Response) {
  const projectId = req.query.projectId as string
  const type = req.query.type as string
  const tab = req.query.tab as string | undefined

  if (!projectId) throw ApiError.badRequest("projectId is required")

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
        { savedBy: req.user.id },
      ],
    }
  }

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
    isSavedByMe: d.ownerId === userId || (d.savedBy ?? []).includes(userId),
  }))
  return ApiResponse.success(res, { data })
}

export async function updateDocument(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")

  const isOwner = doc.ownerId === req.user.id
  const collab = (doc.collaborators ?? []).find((c: any) => c.userId === req.user.id)
  const projectMember = doc.sharing?.visibility === "project"
    ? !!(await getDB().collection("projects").findOne({
        _id: new ObjectId(doc.projectId),
        deletedAt: null,
        "members.userId": req.user.id,
      }))
    : false
  const projectGeneralEdit =
    doc.sharing?.generalAccess === "edit" &&
    doc.sharing?.visibility === "project" &&
    projectMember
  const publicGeneralEdit =
    doc.sharing?.generalAccess === "edit" &&
    doc.sharing?.visibility === "public"
  const hasEditAccess =
    isOwner ||
    collab?.access === "edit" ||
    collab?.access === "admin" ||
    projectGeneralEdit ||
    publicGeneralEdit

  if (!hasEditAccess) {
    throw ApiError.forbidden("You do not have edit access to this document")
  }

  const { name, content, snapshotSeq } = req.body
  const now = new Date().toISOString()
  const updates: Record<string, unknown> = { updatedAt: now }

  if (name !== undefined) updates.name = name.trim()
  // Live-edited notebooks keep their content in the collaboration log; `content`
  // is a derived snapshot for previews and export. Only a snapshot at least as
  // new as the stored one may replace it, and outdated tabs (no snapshotSeq) are refused.
  let snapshotFilter: Record<string, unknown> = {}
  if (content !== undefined && doc.collab?.enabled) {
    if (!Number.isSafeInteger(snapshotSeq) || snapshotSeq < 0) {
      throw ApiError.conflict("This notebook now uses live editing. Refresh the page to keep editing.")
    }
    updates.content = content
    updates["collab.snapshotSeq"] = snapshotSeq
    snapshotFilter = { $or: [{ "collab.snapshotSeq": { $exists: false } }, { "collab.snapshotSeq": { $lte: snapshotSeq } }] }
  } else if (content !== undefined) updates.content = content

  const versionEntry = {
    id: new ObjectId().toString(),
    timestamp: now,
    userId: req.user.id,
    userName: req.user.name,
    action: "edited",
  }

  const result = await documentsCollection().updateOne(
    { _id: new ObjectId(id), ...snapshotFilter },
    {
      $set: updates,
      $push: { versions: { $each: [versionEntry], $slice: -50 } } as any,
      $addToSet: { savedBy: req.user.id } as any,
    },
  )
  // An older snapshot than the stored one is simply not applied.
  if (!result.matchedCount && name !== undefined) {
    await documentsCollection().updateOne({ _id: new ObjectId(id) }, { $set: { name: updates.name, updatedAt: now } })
  }

  return ApiResponse.success(res, { success: true, versionId: versionEntry.id, updatedAt: now, applied: result.matchedCount > 0 })
}

export async function updateSharing(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")

  const isOwner = doc.ownerId === req.user.id
  const collab = (doc.collaborators ?? []).find((c: any) => c.userId === req.user.id)
  const hasAdminAccess = isOwner || collab?.access === "admin"

  if (!hasAdminAccess) {
    throw ApiError.forbidden("You do not have permission to manage sharing for this document")
  }

  const { visibility, collaborators, addToCollab, generalAccess } = req.body
  const now = new Date().toISOString()
  const updates: Record<string, unknown> = { updatedAt: now }

  if (visibility) updates["sharing.visibility"] = visibility
  if (typeof addToCollab === "boolean") updates["sharing.addToCollab"] = addToCollab
  if (generalAccess === "view" || generalAccess === "edit") updates["sharing.generalAccess"] = generalAccess

  // When switching to private, force generalAccess to view
  if (visibility === "private") {
    updates["sharing.generalAccess"] = "view"
  }

  const ownerEntry = (doc.collaborators ?? []).find((c: any) => c.userId === doc.ownerId)
  const ownerCollab = ownerEntry ?? {
    userId: doc.ownerId,
    name: doc.ownerName ?? "Owner",
    email: "",
    access: "admin",
  }

  if (collaborators && Array.isArray(collaborators)) {
    const merged = [ownerCollab, ...collaborators.filter((c: any) => c.userId !== doc.ownerId)]
    updates.collaborators = merged
  } else if (visibility === "project" || visibility === "public") {
    // When switching to project/public, reset collaborators to just the owner
    // so previously added private collaborators don't linger
    updates.collaborators = [ownerCollab]
  }

  // When switching to private, clean savedBy to only include allowed users
  if (visibility === "private") {
    const finalCollabs: any[] = (updates.collaborators as any[]) ?? doc.collaborators ?? []
    const allowedUserIds = new Set(finalCollabs.map((c: any) => c.userId))
    const currentSavedBy: string[] = doc.savedBy ?? []
    updates.savedBy = currentSavedBy.filter((uid: string) => allowedUserIds.has(uid))
  }

  await documentsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: updates },
  )

  const versionEntry = {
    id: new ObjectId().toString(),
    timestamp: now,
    userId: req.user.id,
    userName: req.user.name,
    action: "shared",
  }

  await documentsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $push: { versions: { $each: [versionEntry], $slice: -50 } } as any },
  )

  try {
    const { getIO } = await import("../config/socket.js")
    const io = getIO()
    const updatedDoc = await documentsCollection().findOne({ _id: new ObjectId(id) })
    if (updatedDoc) {
      const docType = updatedDoc.type || "design"
      const room = `doc:${docType}:${id}`

      const allowedUserIds = new Set<string>()
      allowedUserIds.add(updatedDoc.ownerId)
      for (const c of updatedDoc.collaborators ?? []) {
        allowedUserIds.add((c as any).userId)
      }

      io.to(room).emit("document-sharing-changed", {
        docType,
        docId: id,
        sharing: updatedDoc.sharing,
        allowedUserIds: [...allowedUserIds],
        visibility: updatedDoc.sharing?.visibility,
      })

      if (updatedDoc.sharing?.visibility === "private") {
        const roomSockets = io.sockets.adapter.rooms.get(room)
        if (roomSockets) {
          for (const socketId of roomSockets) {
            const s = io.sockets.sockets.get(socketId)
            if (!s) continue
            const uid = s.handshake.auth.userId as string
            if (uid && !allowedUserIds.has(uid)) {
              s.leave(room)
              s.emit("document-access-revoked", { docType, docId: id })
            }
          }
        }
      }
    }
  } catch (err) {
    console.error("[updateSharing] Failed to emit socket events:", err)
  }

  if (visibility && visibility !== "private" && doc.sharing?.visibility === "private") {
    processEvent({
      type: "document-shared",
      projectId: doc.projectId,
      data: { document: { name: doc.name, type: doc.type, id } },
      userId: req.user.id,
      userName: req.user.name,
    }).catch((err) => console.error("[automation] document-shared error:", err))
  }

  return ApiResponse.success(res, { success: true })
}

export async function deleteDocument(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    ownerId: req.user.id,
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found or not owner")

  await documentsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: { deletedAt: new Date().toISOString() } },
  )

  return ApiResponse.success(res, { success: true })
}

export async function getVersions(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")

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

export async function toggleStar(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")
  const access = await canAccessDocument(doc, req.user.id)
  if (!access.allowed) {
    throw ApiError.forbidden("You do not have access to this document")
  }

  const starredBy: string[] = doc.starredBy ?? []
  const isStarred = starredBy.includes(req.user.id)

  if (isStarred) {
    await documentsCollection().updateOne(
      { _id: new ObjectId(id) },
      { $pull: { starredBy: req.user.id } as any },
    )
  } else {
    await documentsCollection().updateOne(
      { _id: new ObjectId(id) },
      { $addToSet: { starredBy: req.user.id } as any },
    )
  }

  return ApiResponse.success(res, { starred: !isStarred })
}

export async function togglePin(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")
  const isOwner = doc.ownerId === req.user.id
  const hasAdminCollab = (doc.collaborators ?? []).some(
    (c: any) => c.userId === req.user.id && c.access === "admin",
  )
  if (!isOwner && !hasAdminCollab) {
    throw ApiError.forbidden("Document not found or no admin access")
  }

  const pinned = !doc.pinned

  await documentsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: { pinned, updatedAt: new Date().toISOString() } },
  )

  return ApiResponse.success(res, { pinned })
}

export async function toggleSaveToLibrary(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "document ID")

  const doc = await documentsCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!doc) throw ApiError.notFound("Document not found")

  const access = await canAccessDocument(doc, req.user.id)
  if (!access.allowed) {
    throw ApiError.forbidden("You do not have access to this document")
  }

  const savedBy: string[] = doc.savedBy ?? []
  const alreadySaved = savedBy.includes(req.user.id)

  if (alreadySaved) {
    await documentsCollection().updateOne(
      { _id: new ObjectId(id) },
      { $pull: { savedBy: req.user.id } as any },
    )
  } else {
    await documentsCollection().updateOne(
      { _id: new ObjectId(id) },
      { $addToSet: { savedBy: req.user.id } as any },
    )
  }

  return ApiResponse.success(res, { saved: !alreadySaved })
}
