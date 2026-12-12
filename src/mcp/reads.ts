import { ObjectId, type Document, type Filter } from "mongodb"
import * as Y from "yjs"
import { getDB } from "../config/db.js"
import { assertActiveProject } from "../middleware/projectAccess.js"
import { assertDocumentAccess } from "../utils/documentAccess.js"
import { assertCollabAccess } from "../collab/access.js"
import { NOTEBOOK_FRAGMENT, stateFor, type CollabKind } from "../collab/notebookCollab.js"
import { materializeScene } from "../collab/scene.js"
import { ApiError } from "../utils/apiError.js"
import { listTaskComments } from "../commands/task.js"
import { documentSummary } from "../commands/document.js"

export interface PageInput { after?: string; limit?: number }

// Explicit projections keep internal fields, access requests and credentials out
// of model context. Every collection page uses stable, bounded keyset pagination.
const projectFields = { name: 1, identifier: 1, description: 1, status: 1, createdAt: 1, updatedAt: 1 }
const taskFields = { projectId: 1, identifier: 1, title: 1, status: 1, priority: 1, assigneeId: 1, assigneeName: 1, dueDate: 1, labelIds: 1, cycleId: 1, parentId: 1, estimate: 1, revision: 1, commentsRevision: 1, createdAt: 1, updatedAt: 1 }
const documentFields = { projectId: 1, name: 1, type: 1, updatedAt: 1, createdAt: 1 }

export async function page(collection: string, filter: Filter<Document>, projection: Record<string, number>, input: PageInput) {
  const limit = input.limit ?? 25
  const records = await getDB().collection(collection).find({
    ...filter,
    ...(input.after ? { _id: { $gt: new ObjectId(input.after) } } : {}),
  }, { projection }).sort({ _id: 1 }).limit(limit + 1).toArray()
  const more = records.length > limit
  const data = records.slice(0, limit)
  return { data, nextCursor: more ? data.at(-1)!._id.toString() : null }
}

async function liveContent(record: Document, kind: CollabKind) {
  const enabled = kind === "task" ? record.descriptionCollab?.enabled : record.collab?.enabled
  if (!enabled) return { content: kind === "task" ? record.description ?? null : record.content ?? null, sequence: null }
  const state = await stateFor(record._id.toString(), undefined, kind)
  if (!state) throw ApiError.conflict("Live content is not initialized; retry after the editor finishes migration")
  const shared = new Y.Doc()
  try {
    Y.applyUpdate(shared, state.update)
    const content = kind === "design" || kind === "workflow"
      ? materializeScene(shared, kind)
      : { format: "yjs-xml", value: shared.getXmlFragment(NOTEBOOK_FRAGMENT).toString() }
    return { content, sequence: state.seq }
  } finally {
    shared.destroy()
  }
}

export function createWorkspaceReads(userId: string) {
  return {
    listProjects: (input: PageInput) => page("projects", { deletedAt: null, "members.userId": userId }, projectFields, input),
    async listTasks(input: PageInput & { projectId: string }) {
      await assertActiveProject(input.projectId, userId)
      return page("tasks", { projectId: input.projectId, deletedAt: null }, taskFields, input)
    },
    async listTaskOptions(input: PageInput & { projectId: string; kind: "labels" | "cycles" }) {
      await assertActiveProject(input.projectId, userId)
      return page(input.kind === "labels" ? "task_labels" : "task_cycles", { projectId: input.projectId, deletedAt: null }, { projectId: 1, name: 1, description: 1, ...(input.kind === "labels" ? { color: 1 } : { status: 1, startDate: 1, endDate: 1 }) }, input)
    },
    async readTask(input: { id: string }) {
      const record = await assertCollabAccess("task", input.id, userId)
      const { content, sequence } = await liveContent(record, "task")
      const comments = await listTaskComments(input.id, userId)
      return { _id: record._id, ...Object.fromEntries(Object.keys(taskFields).map(key => [key, record[key]])), revision: record.revision ?? 0, description: content, comments: comments.data, legacyComments: comments.legacy, commentsNextCursor: comments.nextCursor, activity: record.activity ?? [], sequence }
    },
    async listDocuments(input: PageInput & { projectId: string }) {
      await assertActiveProject(input.projectId, userId)
      return page("documents", {
        projectId: input.projectId, deletedAt: null,
        $or: [{ ownerId: userId }, { "collaborators.userId": userId }, { "sharing.visibility": { $in: ["project", "public"] } }],
      }, documentFields, input)
    },
    async readDocument(input: { id: string }) {
      const metadata = await getDB().collection("documents").findOne({ _id: new ObjectId(input.id), deletedAt: null }, { projection: { type: 1 } })
      if (!metadata || !["notebook", "design", "workflow"].includes(metadata.type)) throw ApiError.notFound("Document not found")
      const record = await assertDocumentAccess({ docId: input.id, docType: metadata.type }, userId)
      return { ...documentSummary(record, userId), sharing: record.sharing, collaborators: (record.collaborators ?? []).map((member: { userId: string; name?: string; access: string }) => ({ userId: member.userId, name: member.name, access: member.access })), ...await liveContent(record, metadata.type) }
    },
  }
}
