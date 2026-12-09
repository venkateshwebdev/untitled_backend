import { ObjectId, type Document } from "mongodb"
import { getDB } from "../config/db.js"
import { assertActiveProject } from "../middleware/projectAccess.js"
import { ApiError } from "./apiError.js"

/**
 * One rule for document read/write access, used by sockets and HTTP. Writes
 * also require an active, writable project and a writing project role.
 */
export async function assertDocumentAccess(
  data: { docType: string; docId: string },
  userId: string,
  write = false,
): Promise<Document> {
  const doc = await getDB().collection("documents").findOne({
    _id: new ObjectId(data.docId), type: data.docType, deletedAt: null,
  })
  if (!doc) throw ApiError.notFound("Document not found")
  // Public visibility is only public to members of this paid project.
  await assertActiveProject(doc.projectId, userId, write)
  const owner = doc.ownerId === userId
  const collaborator = doc.collaborators?.find((member: { userId: string }) => member.userId === userId)
  const shared = ["project", "public"].includes(doc.sharing?.visibility)
  const allowed = write
    ? owner || ["edit", "admin"].includes(collaborator?.access) || (shared && doc.sharing?.generalAccess === "edit")
    : owner || !!collaborator || shared
  if (!allowed) throw ApiError.forbidden("No document access")
  return doc
}
