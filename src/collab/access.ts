import { ObjectId, type Document } from "mongodb"
import { getDB } from "../config/db.js"
import { assertActiveProject, assertProjectRole } from "../middleware/projectAccess.js"
import { ApiError } from "../utils/apiError.js"
import { assertDocumentAccess } from "../utils/documentAccess.js"
import type { CollabKind } from "./notebookCollab.js"

/**
 * Who may read or write a live document. Notebooks follow document sharing;
 * task descriptions follow the task rules: any project member reads, and
 * writing needs a writable project and a role that may change tasks.
 */
export async function assertCollabAccess(kind: CollabKind, id: string, userId: string, write = false): Promise<Document> {
  if (kind === "notebook") return assertDocumentAccess({ docType: "notebook", docId: id }, userId, write)
  const task = await getDB().collection("tasks").findOne({ _id: new ObjectId(id), deletedAt: null })
  if (!task) throw ApiError.notFound("Task not found")
  const project = await assertActiveProject(task.projectId, userId, write)
  if (write) assertProjectRole(project, userId, "tasks")
  return task
}
