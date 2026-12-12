import { type Document } from "mongodb"
import { authorizedDocument } from "../commands/document.js"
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
  const doc = await authorizedDocument(data.docId, undefined, userId, write ? "write" : "read")
  if (doc.type !== data.docType) throw ApiError.notFound("Document not found")
  return doc
}
