import type { Request, Response } from "express"
import { ObjectId, type ClientSession, type Document } from "mongodb"
import { getDB, withTransaction } from "../config/db.js"
import { getIO } from "../config/socket.js"
import { collabRoom } from "../collab/socketHandlers.js"
import { validateObjectId } from "../middleware/validate.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import {
  CLOSED_TASK_STATUSES,
  RECIPIENT_ROLES,
  assertCanRemove,
  assertRecipient,
  parseRemovalOptions,
  type MemberRecord,
  type RemovalOptions,
} from "../utils/memberPolicy.js"

/*
 * Removing a project member. Access ends immediately, nothing is deleted,
 * nothing becomes unreachable, and attribution is preserved. See
 * docs/implementation/08-member-removal.md in the frontend repository.
 */

const db = () => getDB()

async function loadProject(projectId: string, session?: ClientSession) {
  validateObjectId(projectId, "project ID")
  const project = await db().collection("projects").findOne({ _id: new ObjectId(projectId), deletedAt: null }, { session })
  if (!project) throw ApiError.notFound("Project not found")
  return project
}

function memberOf(project: Document, userId: string): MemberRecord | undefined {
  return (project.members as MemberRecord[] | undefined)?.find((member) => member.userId === userId)
}

/** Filters shared by the impact preview and the removal itself. */
function scopes(projectId: string, userId: string, now: string) {
  const referencesUser = [
    { "collaborators.userId": userId },
    { savedBy: userId },
    { "accessRequests.userId": userId },
  ]
  return {
    ownedDocuments: { projectId, ownerId: userId },
    sharedDocuments: { projectId, ownerId: { $ne: userId }, $or: referencesUser },
    openTasks: { projectId, assigneeId: userId, deletedAt: null, status: { $nin: [...CLOSED_TASK_STATUSES] } },
    closedTasks: { projectId, assigneeId: userId, deletedAt: null, status: { $in: [...CLOSED_TASK_STATUSES] } },
    privateChannels: { projectId, type: "private", members: userId },
    directConversations: { projectId, type: "direct", "participants.userId": userId },
    groupConversations: { projectId, type: "group", "participants.userId": userId },
    organizedEvents: { projectId, deletedAt: null, organizerId: userId, searchEnd: { $gt: now } },
    attendingEvents: { projectId, deletedAt: null, organizerId: { $ne: userId }, "attendees.userId": userId, searchEnd: { $gt: now } },
    sentInvitations: { projectId, status: "pending", "invitedBy.userId": userId },
    referencingAutomations: {
      projectId,
      $or: [{ "actions.config.userId": userId }, { "actions.config.recipientId": userId }],
    },
  }
}

async function countImpact(projectId: string, userId: string, now: string) {
  const s = scopes(projectId, userId, now)
  const count = (collection: string, filter: Document) => db().collection(collection).countDocuments(filter)
  const [
    ownedDocuments, privateDocuments, sharedDocuments, openTasks, closedTasks, privateChannels, soleMemberChannels,
    directConversations, groupConversations, organizedEvents, attendingEvents, sentInvitations, referencingAutomations,
  ] = await Promise.all([
    count("documents", s.ownedDocuments),
    count("documents", { ...s.ownedDocuments, deletedAt: null, "sharing.visibility": { $nin: ["project", "public"] } }),
    count("documents", s.sharedDocuments),
    count("tasks", s.openTasks),
    count("tasks", s.closedTasks),
    count("channels", s.privateChannels),
    count("channels", { ...s.privateChannels, members: [userId] }),
    count("conversations", s.directConversations),
    count("conversations", s.groupConversations),
    count("calendar_events", s.organizedEvents),
    count("calendar_events", s.attendingEvents),
    count("invitations", s.sentInvitations),
    count("automations", s.referencingAutomations),
  ])
  return {
    ownedDocuments, privateDocuments, sharedDocuments, openTasks, closedTasks, privateChannels, soleMemberChannels,
    directConversations, groupConversations, organizedEvents, attendingEvents, sentInvitations, referencingAutomations,
  }
}

export type RemovalImpact = Awaited<ReturnType<typeof countImpact>>

export async function getRemovalImpact(req: Request, res: Response) {
  const { id, userId } = req.params
  const project = await loadProject(id)
  const actor = memberOf(project, req.user.id)
  const target = memberOf(project, userId)
  assertCanRemove(actor, target)
  const recipients = (project.members as MemberRecord[])
    .filter((member) => member.userId !== userId && RECIPIENT_ROLES.includes(member.role))
    .map(({ userId, name, email, avatar, role }) => ({ userId, name, email, avatar, role }))
  const self = req.user.id === userId
  const owner = (project.members as MemberRecord[]).find((member) => member.role === "owner")
  return ApiResponse.success(res, {
    member: { userId: target!.userId, name: target!.name, email: target!.email, role: target!.role },
    self,
    impact: await countImpact(id, userId, new Date().toISOString()),
    recipients: self ? recipients.filter((member) => member.role === "owner") : recipients,
    defaultRecipient: self || !recipients.some((member) => member.userId === req.user.id) ? owner?.userId ?? null : req.user.id,
  })
}

interface RemovalResult {
  projectId: string
  userId: string
  transferTo: string
  applied: Record<string, number>
}

async function applyRemoval(
  session: ClientSession,
  project: Document,
  actor: { id: string; name: string },
  target: MemberRecord,
  recipient: MemberRecord,
  options: RemovalOptions,
): Promise<RemovalResult> {
  const projectId = project._id.toString()
  const userId = target.userId
  const now = new Date().toISOString()
  const s = scopes(projectId, userId, now)
  const reason = actor.id === userId ? "left" : "removed"
  const collection = (name: string) => db().collection(name)

  // 1. Membership. Conditional on the role that was authorized, so a concurrent
  //    role change or a second removal cannot interleave.
  const membership = await collection("projects").updateOne(
    { _id: project._id, deletedAt: null, members: { $elemMatch: { userId, role: target.role } }, "members.userId": recipient.userId },
    {
      $pull: { members: { userId } },
      $push: {
        formerMembers: {
          userId, name: target.name ?? null, email: target.email ?? null, avatar: target.avatar ?? null,
          role: target.role, joinedAt: target.joinedAt ?? null, removedAt: now, removedBy: actor.id, reason,
        },
      },
      $set: { updatedAt: now },
    } as Document,
    { session },
  )
  if (!membership.matchedCount) throw ApiError.conflict("Project membership changed. Refresh and try again.")

  // 2. Documents they own move to the recipient; visibility and other shares stay.
  const owned = await collection("documents").find(s.ownedDocuments, { session, projection: { _id: 1 } }).toArray()
  if (owned.length) {
    const ids = owned.map((doc) => doc._id)
    await collection("documents").updateMany(
      { _id: { $in: ids } },
      { $pull: { collaborators: { userId: { $in: [userId, recipient.userId] } } } } as Document,
      { session },
    )
    await collection("documents").updateMany(
      { _id: { $in: ids } },
      {
        $set: { ownerId: recipient.userId, ownerName: recipient.name ?? null, updatedAt: now },
        $pull: { savedBy: userId },
        $push: {
          collaborators: { userId: recipient.userId, name: recipient.name ?? null, email: recipient.email ?? null, access: "admin" },
          versions: {
            id: new ObjectId().toString(), timestamp: now, userId: actor.id, userName: actor.name,
            action: "ownership-transferred", from: userId, to: recipient.userId,
          },
        },
      } as Document,
      { session },
    )
  }

  // 3. Shares with them are revoked; nobody else's access changes.
  const shared = await collection("documents").updateMany(
    s.sharedDocuments,
    {
      $pull: { collaborators: { userId }, savedBy: userId, accessRequests: { userId } },
      $set: { updatedAt: now },
    } as Document,
    { session },
  )

  // 4. Open tasks are reassigned or unassigned with history; closed tasks keep their assignee.
  const openTasks = await collection("tasks").find(s.openTasks, { session, projection: { _id: 1 } }).toArray()
  if (openTasks.length) {
    const reassign = options.openTasks === "reassign"
    await collection("tasks").updateMany(
      { _id: { $in: openTasks.map((task) => task._id) } },
      {
        $set: {
          assigneeId: reassign ? recipient.userId : null,
          assigneeName: reassign ? recipient.name ?? null : null,
          assigneeAvatar: reassign ? recipient.avatar ?? null : null,
          updatedAt: now,
        },
        $inc: { revision: 1 },
        $push: {
          activity: {
            $each: [{
              userId: actor.id, userName: actor.name, action: "updated", field: "assigneeId",
              from: userId, to: reassign ? recipient.userId : null, reason: `member-${reason}`, timestamp: now,
            }],
            $slice: -100,
          },
        },
      } as Document,
      { session },
    )
  }

  // 5. Private channels: leave; a channel left empty goes to the recipient so its history stays reachable.
  const soleChannels = await collection("channels").updateMany(
    { ...s.privateChannels, members: [userId] },
    { $set: { members: [recipient.userId], createdBy: recipient.userId, updatedAt: now } },
    { session },
  )
  const channels = await collection("channels").updateMany(
    s.privateChannels,
    { $pull: { members: userId }, $set: { updatedAt: now } } as Document,
    { session },
  )

  // 6. Conversations: direct messages become read-only history; groups continue without them.
  const direct = await collection("conversations").updateMany(
    s.directConversations,
    { $set: { readOnly: true, readOnlyReason: `member-${reason}`, updatedAt: now } },
    { session },
  )
  const groupDocs = await collection("conversations").find(s.groupConversations, { session }).toArray()
  for (const conversation of groupDocs) {
    const participant = (conversation.participants as { userId: string }[]).find((entry) => entry.userId === userId)
    await collection("conversations").updateOne(
      { _id: conversation._id },
      {
        $pull: { participants: { userId } },
        $push: { formerParticipants: { ...participant, leftAt: now, reason } },
        $set: { updatedAt: now },
      } as Document,
      { session },
    )
  }

  // 7. Upcoming events: the recipient organizes theirs; they leave others' attendee lists.
  const organized = await collection("calendar_events").find(s.organizedEvents, { session }).toArray()
  for (const event of organized) {
    const attendees = (event.attendees as { userId: string }[]).filter(
      (attendee) => attendee.userId !== userId && attendee.userId !== recipient.userId,
    )
    await collection("calendar_events").updateOne(
      { _id: event._id },
      {
        $set: {
          organizerId: recipient.userId,
          organizerName: recipient.name ?? null,
          attendees: [
            { userId: recipient.userId, name: recipient.name ?? "", email: recipient.email ?? "", response: "accepted", respondedAt: now },
            ...attendees,
          ],
          updatedAt: now,
        },
      },
      { session },
    )
  }
  const attending = await collection("calendar_events").updateMany(
    s.attendingEvents,
    { $pull: { attendees: { userId } }, $set: { updatedAt: now } } as Document,
    { session },
  )

  // 8. Invitations they sent and that nobody has answered.
  const invitations = options.cancelInvitations
    ? await collection("invitations").updateMany(
      s.sentInvitations,
      { $set: { status: "cancelled", respondedAt: now, updatedAt: now, cancelReason: `inviter-${reason}` } },
      { session },
    )
    : { modifiedCount: 0 }

  const applied = {
    documentsTransferred: owned.length,
    documentSharesRevoked: shared.modifiedCount,
    tasksReassigned: options.openTasks === "reassign" ? openTasks.length : 0,
    tasksUnassigned: options.openTasks === "unassign" ? openTasks.length : 0,
    privateChannelsLeft: channels.modifiedCount + soleChannels.modifiedCount,
    privateChannelsTransferred: soleChannels.modifiedCount,
    directConversationsClosed: direct.modifiedCount,
    groupConversationsLeft: groupDocs.length,
    eventsReorganized: organized.length,
    eventsLeft: attending.modifiedCount,
    invitationsCancelled: invitations.modifiedCount,
  }

  // 9. One audit record; its unique operationId makes retries safe.
  await collection("audit_events").insertOne(
    {
      type: `project.member-${reason}`,
      projectId,
      operationId: options.operationId,
      actorId: actor.id,
      actorName: actor.name,
      subject: { userId, name: target.name ?? null, email: target.email ?? null, role: target.role },
      transferTo: recipient.userId,
      options: { openTasks: options.openTasks, cancelInvitations: options.cancelInvitations },
      applied,
      createdAt: now,
    },
    { session },
  )
  return { projectId, userId, transferTo: recipient.userId, applied }
}

/** After commit: end live access and tell everyone else. Failure here cannot undo the removal. */
async function announceRemoval(projectId: string, userId: string, reason: "left" | "removed") {
  try {
    const io = getIO()
    const [channels, conversations, documents, liveTasks] = await Promise.all([
      db().collection("channels").find({ projectId }, { projection: { _id: 1 } }).toArray(),
      db().collection("conversations").find({ projectId }, { projection: { _id: 1 } }).toArray(),
      db().collection("documents").find({ projectId }, { projection: { _id: 1, type: 1 } }).toArray(),
      db().collection("tasks").find({ projectId, "descriptionCollab.enabled": true }, { projection: { _id: 1 } }).toArray(),
    ])
    const rooms = [
      `project:${projectId}`,
      `task-board:${projectId}`,
      ...channels.flatMap((channel) => [`channel:${channel._id}`, `halo-channel:${channel._id}`]),
      ...conversations.flatMap((conversation) => [`conversation:${conversation._id}`, `halo-conversation:${conversation._id}`]),
      ...documents.flatMap((doc) => [`doc:${doc.type}:${doc._id}`, collabRoom(doc._id.toString())]),
      ...liveTasks.map((task) => collabRoom(task._id.toString(), "task")),
    ]
    io.in(`user:${userId}`).socketsLeave(rooms)
    io.to(`user:${userId}`).emit("project-access-revoked", { projectId, reason })
    io.to(`project:${projectId}`).emit("project-member-removed", { projectId, userId, reason })
  } catch (error) {
    console.error("[members] realtime eviction failed after commit:", error)
  }
}

/** Returns the committed result for a retried request, or refuses a reused ID. */
async function committedResult(projectId: string, userId: string, actorId: string, options: RemovalOptions) {
  const previous = await db().collection("audit_events").findOne({ projectId, operationId: options.operationId })
  if (!previous) return null
  const same =
    previous.actorId === actorId && previous.subject?.userId === userId && previous.transferTo === options.transferTo &&
    previous.options?.openTasks === options.openTasks && previous.options?.cancelInvitations === options.cancelInvitations
  if (!same) throw ApiError.conflict("This request ID was already used for a different removal")
  return { projectId, userId, transferTo: previous.transferTo as string, applied: previous.applied as Record<string, number> }
}

export async function removeMember(req: Request, res: Response) {
  const { id, userId } = req.params
  const options = parseRemovalOptions(req.body)

  const replay = await committedResult(id, userId, req.user.id, options)
  if (replay) return ApiResponse.success(res, { ...replay, duplicate: true })

  let result: RemovalResult
  try {
    result = await withTransaction(async (session) => {
      const project = await loadProject(id, session)
      const target = memberOf(project, userId)
      assertCanRemove(memberOf(project, req.user.id), target)
      const recipient = memberOf(project, options.transferTo)
      assertRecipient(recipient, userId)
      if (req.user.id === userId && recipient!.role !== "owner") {
        throw ApiError.badRequest("When you leave, your files go to the project owner")
      }
      // Removal is an access-control action, so it is allowed on read-only
      // (completed, archived or expired) projects; content stays read-only.
      return applyRemoval(session, project, { id: req.user.id, name: req.user.name }, target!, recipient!, options)
    })
  } catch (error) {
    // A concurrent attempt with the same operationId may have committed first;
    // this attempt then saw the member already gone or hit the unique index.
    const committed = await committedResult(id, userId, req.user.id, options)
    if (committed) return ApiResponse.success(res, { ...committed, duplicate: true })
    throw error
  }

  await announceRemoval(id, userId, req.user.id === userId ? "left" : "removed")
  return ApiResponse.success(res, { ...result, duplicate: false })
}
