import { createHash } from "node:crypto"
import { ObjectId, type Document, type Filter } from "mongodb"
import { getDB } from "../config/db.js"
import { assertActiveProject } from "../middleware/projectAccess.js"
import { getAccessibleChannel, getAccessibleConversation, getAccessibleMessage } from "../utils/conversationAccess.js"
import { validateRange } from "../utils/calendarPolicy.js"
import { ApiError } from "../utils/apiError.js"
import { meetingReadScope, serializeMeeting } from "../halo/meetings.js"
import { createWorkspaceReads, page, type PageInput } from "./reads.js"

export const resourceKinds = ["project", "task", "document", "channel", "conversation", "message", "deliverable", "event"] as const
export type ResourceKind = typeof resourceKinds[number]
export const resourceUri = (kind: ResourceKind, id: unknown) => `workspace://${kind}/${id}`
const fields = (names: string) => Object.fromEntries(names.split(" ").map(name => [name, 1]))
const channelFields = fields("projectId name description type createdAt updatedAt")
const conversationFields = fields("projectId type participants.userId participants.name readOnly createdAt updatedAt")
const messageFields = fields("projectId channelId conversationId threadId senderId senderName content type replyCount attachments mentions editedAt createdAt")
const deliveryFields = fields("projectId title description dueDate status createdBy createdByName submittedBy revision createdAt updatedAt")
const eventFields = fields("projectId title description location allDay start end timeZone recurrence attendees.userId attendees.name attendees.response taskId organizerId organizerName revision createdAt updatedAt")
const collectionFor: Record<ResourceKind, string> = { project: "projects", task: "tasks", document: "documents", channel: "channels", conversation: "conversations", message: "messages", deliverable: "deliverables", event: "calendar_events" }
const projections: Record<ResourceKind, Record<string, number>> = {
  project: fields("name identifier description status members.userId members.name members.role"), task: fields("projectId title identifier status priority updatedAt"),
  document: fields("projectId name type updatedAt"), channel: channelFields, conversation: conversationFields,
  message: messageFields, deliverable: deliveryFields, event: eventFields,
}

export function withSource<T extends { _id: unknown }>(kind: ResourceKind, row: T) {
  return { ...row, uri: resourceUri(kind, row._id) }
}
export function sourcePage(kind: ResourceKind, result: { data: Document[]; nextCursor: string | null }) {
  return { ...result, data: result.data.map(row => withSource(kind, row as Document & { _id: unknown })) }
}
export function createContextReads(userId: string) {
  const basic = createWorkspaceReads(userId)
  const channelFilter = (projectId: string): Filter<Document> => ({ projectId, deletedAt: null, isArchived: false, $or: [{ type: { $ne: "private" } }, { members: userId }] })
  const conversationFilter = (projectId: string): Filter<Document> => ({ projectId, deletedAt: null, "participants.userId": userId })
  const documentFilter = (projectId: string): Filter<Document> => ({ projectId, deletedAt: null, $or: [{ ownerId: userId }, { "collaborators.userId": userId }, { "sharing.visibility": { $in: ["project", "public"] } }] })

  async function projected(kind: ResourceKind, id: string) {
    const row = await getDB().collection(collectionFor[kind]).findOne({ _id: new ObjectId(id), deletedAt: null }, { projection: { ...projections[kind], ...(["event", "deliverable"].includes(kind) ? { history: 1 } : {}) } })
    if (!row) throw ApiError.notFound("Resource not found")
    await assertActiveProject(kind === "project" ? id : row.projectId, userId)
    return withSource(kind, row)
  }
  async function read(kind: ResourceKind, id: string): Promise<Document> {
    if (kind === "document") return withSource(kind, await basic.readDocument({ id }))
    if (kind === "task") return withSource(kind, await basic.readTask({ id }))
    if (kind === "channel") await getAccessibleChannel(id, userId)
    if (kind === "conversation") await getAccessibleConversation(id, userId)
    if (kind === "message") await getAccessibleMessage(id, userId)
    return projected(kind, id)
  }
  async function list(kind: "channel" | "conversation" | "deliverable" | "event", input: PageInput & { projectId: string; from?: string; to?: string }) {
    await assertActiveProject(input.projectId, userId)
    let filter: Filter<Document> = { projectId: input.projectId, deletedAt: null }
    if (kind === "channel") filter = channelFilter(input.projectId)
    if (kind === "conversation") filter = conversationFilter(input.projectId)
    if (kind === "event") {
      const { from, to } = validateRange(input.from, input.to)
      filter = { ...filter, searchStart: { $lt: to }, searchEnd: { $gt: from } }
    }
    return sourcePage(kind, await page(collectionFor[kind], filter, projections[kind], input))
  }
  async function messages(input: PageInput & { channelId?: string; conversationId?: string; threadId?: string }) {
    if (!!input.channelId === !!input.conversationId) throw ApiError.badRequest("Choose exactly one channel or conversation")
    const destination = input.channelId
      ? await getAccessibleChannel(input.channelId, userId)
      : await getAccessibleConversation(input.conversationId!, userId)
    if (input.threadId) {
      const parent = await getAccessibleMessage(input.threadId, userId)
      if ((input.channelId && parent.channelId !== input.channelId) || (input.conversationId && parent.conversationId !== input.conversationId)) throw ApiError.badRequest("Thread belongs to a different destination")
    }
    return sourcePage("message", await page("messages", {
      projectId: destination.projectId, deletedAt: null, threadId: input.threadId ?? null,
      ...(input.channelId ? { channelId: input.channelId } : { conversationId: input.conversationId }),
    }, messageFields, input))
  }
  async function selection(input: { kind: ResourceKind; id: string; offset?: number; length?: number; revision?: string }) {
    if ((input.offset ?? 0) > 0 && !input.revision) throw ApiError.badRequest("A revision is required to continue a content selection")
    const row = await read(input.kind, input.id)
    const serialized = JSON.stringify(row)
    const revision = createHash("sha256").update(serialized).digest("hex")
    if (input.revision && input.revision !== revision) throw ApiError.conflict("Content changed; restart selection from offset 0")
    // Code points avoid splitting emoji/surrogate pairs between selections.
    const points = Array.from(serialized)
    const offset = input.offset ?? 0, length = input.length ?? 16000
    if (offset > points.length) throw ApiError.badRequest("Offset exceeds content length")
    return { uri: resourceUri(input.kind, input.id), revision, format: "json-text", offset, totalLength: points.length,
      text: points.slice(offset, offset + length).join(""), nextOffset: offset + length < points.length ? offset + length : null }
  }
  async function search(input: PageInput & { projectId: string; kind: ResourceKind; query: string; channelId?: string; conversationId?: string }) {
    await assertActiveProject(input.projectId, userId)
    const kind = input.kind
    let filter: Filter<Document> = { projectId: input.projectId, deletedAt: null }
    if (kind === "project") filter = { _id: new ObjectId(input.projectId), deletedAt: null, "members.userId": userId }
    if (kind === "channel") filter = channelFilter(input.projectId)
    if (kind === "conversation") filter = conversationFilter(input.projectId)
    if (kind === "document") filter = documentFilter(input.projectId)
    if (kind === "message") {
      if (!!input.channelId === !!input.conversationId) throw ApiError.badRequest("Message search requires exactly one destination")
      if (input.channelId) await getAccessibleChannel(input.channelId, userId, input.projectId)
      else await getAccessibleConversation(input.conversationId!, userId, input.projectId)
      filter = { ...filter, ...(input.channelId ? { channelId: input.channelId } : { conversationId: input.conversationId }) }
    }
    const keys: Record<ResourceKind, string[]> = { project: ["name", "description"], task: ["title", "identifier"], document: ["name"], channel: ["name", "description"], conversation: ["participants.name"], message: ["content"], deliverable: ["title", "description"], event: ["title", "description", "location"] }
    const regex = input.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return sourcePage(kind, await page(collectionFor[kind], { $and: [filter, { $or: keys[kind].map(key => ({ [key]: { $regex: regex, $options: "i" } })) }] }, projections[kind], input))
  }
  async function meeting(input: { roomId: string; sessionId: string; stream: "chat" | "transcript"; after?: string; limit?: number; entryId?: string }) {
    const match = /^halo-(channel|conversation):([a-f0-9]{24})$/.exec(input.roomId)
    if (!match) throw ApiError.badRequest("Invalid meeting room")
    if (match[1] === "channel") await getAccessibleChannel(match[2], userId)
    else await getAccessibleConversation(match[2], userId)
    // Share the meeting queue with membership/breakout changes. A read cannot
    // observe a group transfer halfway through its asynchronous DB query.
    return serializeMeeting(input.roomId, async () => {
      const scope = meetingReadScope(input.roomId, userId)
      if (scope.sessionId !== input.sessionId) throw ApiError.conflict("Meeting session changed; use the current session ID")
      const limit = input.limit ?? 25
      const records = await getDB().collection<Document & { _id: string }>(input.stream === "chat" ? "halo_meeting_chat" : "halo_transcripts")
        .find({ roomId: scope.roomId, sessionId: scope.sessionId, groupId: scope.groupId,
          ...(input.after ? { _id: { $gt: input.after } } : {}), ...(input.entryId ? { _id: input.entryId } : {}) }, { projection: fields("roomId sessionId groupId userId userName text createdAt") })
        .sort({ _id: 1 }).limit(limit + 1).toArray()
      if (input.entryId && !records.length) throw ApiError.notFound("Meeting entry not found in your current scope")
      return { ...scope, stream: input.stream, data: records.slice(0, limit).map(row => ({ ...row, uri: `workspace://meeting/${scope.roomId}/${scope.sessionId}/${input.stream}/${row._id}` })), nextCursor: records.length > limit ? records[limit - 1]._id : null }
    })
  }
  async function meetingScope(roomId: string) {
    const match = /^halo-(channel|conversation):([a-f0-9]{24})$/.exec(roomId)
    if (!match) throw ApiError.badRequest("Invalid meeting room")
    if (match[1] === "channel") await getAccessibleChannel(match[2], userId)
    else await getAccessibleConversation(match[2], userId)
    return meetingReadScope(roomId, userId)
  }
  return { read, list, messages, selection, search, meeting, meetingScope }
}
