import { ObjectId } from "mongodb"
import { getDB } from "../config/db.js"
import { getIO } from "../config/socket.js"
import { messagesCollection, conversationsCollection, channelsCollection } from "../config/db.js"
import { assertActiveProject, isResourceId } from "../middleware/projectAccess.js"
import { ApiError } from "../utils/apiError.js"

// ─── Types ───────────────────────────────────────────────────────────────────

export type TriggerType =
  | "task-status-changed"
  | "task-created"
  | "task-assigned"
  | "task-overdue"
  | "document-shared"
  | "member-joined"
  | "cycle-completed"
  | "task-label-match"
  | "scheduled"
  | "task-priority-urgent"
  | "task-comment-added"

export type ActionType =
  | "send-channel-message"
  | "send-dm"
  | "update-task-status"
  | "auto-assign-task"

export const VALID_TRIGGER_TYPES: TriggerType[] = [
  "task-status-changed",
  "task-created",
  "task-assigned",
  "task-overdue",
  "document-shared",
  "member-joined",
  "cycle-completed",
  "task-label-match",
  "scheduled",
  "task-priority-urgent",
  "task-comment-added",
]

export const VALID_ACTION_TYPES: ActionType[] = [
  "send-channel-message",
  "send-dm",
  "update-task-status",
  "auto-assign-task",
]

export interface AutomationTrigger {
  type: TriggerType
  config: Record<string, any>
}

export interface AutomationAction {
  type: ActionType
  config: Record<string, any>
}

export interface Automation {
  _id: ObjectId
  projectId: string
  name: string
  description?: string
  enabled: boolean
  trigger: AutomationTrigger
  actions: AutomationAction[]
  createdBy: string
  createdByName: string
  createdAt: string
  updatedAt: string
  lastTriggeredAt: string | null
  triggerCount: number
}

export interface AutomationEvent {
  type: TriggerType
  projectId: string
  data: Record<string, any>
  userId: string
  userName: string
}

// ─── Collection ──────────────────────────────────────────────────────────────

export function automationsCollection() {
  return getDB().collection("automations")
}

// ─── Template Engine ─────────────────────────────────────────────────────────

export function resolveTemplate(template: string, context: Record<string, any>): string {
  return template.replace(/\{\{(\w+(?:\.\w+)*)\}\}/g, (_match, keyPath: string) => {
    const keys = keyPath.split(".")
    let value: any = context
    for (const key of keys) {
      if (value == null) return ""
      value = value[key]
    }
    return value != null ? String(value) : ""
  })
}

function buildTemplateContext(event: AutomationEvent): Record<string, any> {
  const { data } = event
  return {
    task: {
      title: data.task?.title ?? "",
      identifier: data.task?.identifier ?? "",
      status: data.task?.status ?? "",
      priority: data.task?.priority ?? "",
      assigneeName: data.task?.assigneeName ?? "",
      creatorName: data.task?.creatorName ?? "",
      description: data.task?.description ?? "",
      dueDate: data.task?.dueDate ?? "",
      oldStatus: data.oldStatus ?? "",
      newStatus: data.newStatus ?? "",
    },
    user: {
      name: event.userName,
      id: event.userId,
    },
    project: {
      name: data.project?.name ?? "",
      identifier: data.project?.identifier ?? "",
    },
    document: {
      name: data.document?.name ?? "",
      type: data.document?.type ?? "",
    },
    member: {
      name: data.member?.name ?? "",
      email: data.member?.email ?? "",
    },
    comment: {
      content: data.comment?.content ?? "",
    },
  }
}

// ─── Trigger Matching ────────────────────────────────────────────────────────

function triggerMatches(trigger: AutomationTrigger, event: AutomationEvent): boolean {
  const { config } = trigger

  switch (trigger.type) {
    case "task-status-changed": {
      if (config.status && config.status !== event.data.newStatus) return false
      if (config.fromStatus && config.fromStatus !== event.data.oldStatus) return false
      return true
    }

    case "task-created":
      return true

    case "task-assigned":
      return true

    case "task-overdue":
      return true

    case "document-shared":
      if (config.documentType && config.documentType !== event.data.document?.type) return false
      return true

    case "member-joined":
      return true

    case "cycle-completed":
      return true

    case "task-label-match": {
      const targetLabelId = config.labelId
      if (!targetLabelId) return true
      const taskLabelIds: string[] = event.data.task?.labelIds ?? []
      return taskLabelIds.includes(targetLabelId)
    }

    case "scheduled":
      return true

    case "task-priority-urgent":
      return event.data.task?.priority === "urgent"

    case "task-comment-added":
      return true

    default:
      return false
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function buildTaskShareCard(event: AutomationEvent): string | null {
  const task = event.data?.task
  if (!task) return null

  const taskId = task._id?.toString?.() ?? task._id
  if (!taskId) return null

  return JSON.stringify({
    _shareCard: true,
    entityType: "task",
    entityTitle: task.title ?? "Task",
    entityId: taskId,
    url: `/tasks?task=${taskId}`,
    sharedBy: `${event.userName} (automation)`,
    taskIdentifier: task.identifier ?? "",
    taskStatus: task.status ?? "",
    taskPriority: task.priority ?? "",
  })
}

// ─── Action Executors ────────────────────────────────────────────────────────

async function executeSendChannelMessage(
  config: Record<string, any>,
  context: Record<string, any>,
  event: AutomationEvent,
) {
  const { channelId, messageTemplate } = config
  if (!isResourceId(channelId) || typeof messageTemplate !== "string" || !messageTemplate) return

  const channel = await channelsCollection().findOne({
    _id: new ObjectId(channelId),
    projectId: event.projectId,
    isArchived: false,
  })
  if (!channel) return

  const content = resolveTemplate(messageTemplate, context)
  const now = new Date().toISOString()

  const message = {
    projectId: event.projectId,
    channelId,
    conversationId: null,
    senderId: event.userId,
    senderName: event.userName,
    senderEmail: "",
    senderAvatar: null,
    content,
    type: "system",
    threadId: null,
    replyCount: 0,
    reactions: [],
    attachments: [],
    editedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  }

  await assertActiveProject(event.projectId, undefined, true)
  const result = await messagesCollection().insertOne(message)
  const saved = { ...message, _id: result.insertedId.toString() }

  try {
    const io = getIO()
    io.to(`channel:${channelId}`).emit("new-message", saved)
  } catch { /* socket not critical */ }

  const cardJson = buildTaskShareCard(event)
  if (cardJson) {
    const cardNow = new Date().toISOString()
    const cardMessage = {
      projectId: event.projectId,
      channelId,
      conversationId: null,
      senderId: event.userId,
      senderName: event.userName,
      senderEmail: "",
      senderAvatar: null,
      content: cardJson,
      type: "system",
      threadId: null,
      replyCount: 0,
      reactions: [],
      attachments: [],
      editedAt: null,
      deletedAt: null,
      createdAt: cardNow,
      updatedAt: cardNow,
    }
    await assertActiveProject(event.projectId, undefined, true)
    const cardResult = await messagesCollection().insertOne(cardMessage)
    const savedCard = { ...cardMessage, _id: cardResult.insertedId.toString() }
    try {
      const io = getIO()
      io.to(`channel:${channelId}`).emit("new-message", savedCard)
    } catch { /* socket not critical */ }
  }
}

async function executeSendDM(
  config: Record<string, any>,
  context: Record<string, any>,
  event: AutomationEvent,
) {
  let recipientId = config.recipientId
  const messageTemplate = config.messageTemplate
  if (typeof messageTemplate !== "string" || !messageTemplate) return

  if (recipientId === "__assignee__") {
    recipientId = event.data.task?.assigneeId
  } else if (recipientId === "__creator__") {
    recipientId = event.data.task?.creatorId
  }

  if (typeof recipientId !== "string" || !recipientId.trim() || recipientId === event.userId) return

  const project = await assertActiveProject(event.projectId, event.userId, true)
  if (!project.members?.some((member: { userId: string }) => member.userId === recipientId)) {
    throw ApiError.forbidden("Automation recipient must belong to this project")
  }

  const participantIds = [event.userId, recipientId].sort()

  let conversation = await conversationsCollection().findOne({
    projectId: event.projectId,
    type: "direct",
    "participants.userId": { $all: participantIds },
    $expr: { $eq: [{ $size: "$participants" }, 2] },
  })

  const now = new Date().toISOString()

  if (!conversation) {
    const participants = participantIds.map((uid) => {
      const member = project?.members?.find((m: any) => m.userId === uid)
      return {
        userId: uid,
        name: member?.name ?? "Unknown",
        email: member?.email ?? "",
        avatar: member?.avatar ?? null,
      }
    })

    const newConv = {
      projectId: event.projectId,
      type: "direct",
      participants,
      lastMessageAt: null,
      lastMessagePreview: null,
      createdAt: now,
      updatedAt: now,
    }

    await assertActiveProject(event.projectId, undefined, true)
    const result = await conversationsCollection().insertOne(newConv)
    conversation = { ...newConv, _id: result.insertedId }
  }

  const content = resolveTemplate(messageTemplate, context)
  const conversationId = conversation._id.toString()

  const message = {
    projectId: event.projectId,
    channelId: null,
    conversationId,
    senderId: event.userId,
    senderName: event.userName,
    senderEmail: "",
    senderAvatar: null,
    content,
    type: "system",
    threadId: null,
    replyCount: 0,
    reactions: [],
    attachments: [],
    editedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  }

  await assertActiveProject(event.projectId, undefined, true)
  const msgResult = await messagesCollection().insertOne(message)
  const saved = { ...message, _id: msgResult.insertedId.toString() }

  const preview = content.slice(0, 100) + (content.length > 100 ? "..." : "")
  await assertActiveProject(event.projectId, undefined, true)
  await conversationsCollection().updateOne(
    { _id: conversation._id, projectId: event.projectId },
    { $set: { lastMessageAt: now, lastMessagePreview: preview, updatedAt: now } },
  )

  try {
    const io = getIO()
    io.to(`conversation:${conversationId}`).emit("new-message", saved)
    io.to(`user:${recipientId}`).emit("new-message", saved)
  } catch { /* socket not critical */ }

  const cardJson = buildTaskShareCard(event)
  if (cardJson) {
    const cardNow = new Date().toISOString()
    const cardMessage = {
      projectId: event.projectId,
      channelId: null,
      conversationId,
      senderId: event.userId,
      senderName: event.userName,
      senderEmail: "",
      senderAvatar: null,
      content: cardJson,
      type: "system",
      threadId: null,
      replyCount: 0,
      reactions: [],
      attachments: [],
      editedAt: null,
      deletedAt: null,
      createdAt: cardNow,
      updatedAt: cardNow,
    }
    await assertActiveProject(event.projectId, undefined, true)
    const cardResult = await messagesCollection().insertOne(cardMessage)
    const savedCard = { ...cardMessage, _id: cardResult.insertedId.toString() }

    await assertActiveProject(event.projectId, undefined, true)
    await conversationsCollection().updateOne(
      { _id: conversation._id, projectId: event.projectId },
      { $set: { lastMessageAt: cardNow, lastMessagePreview: "Shared a task", updatedAt: cardNow } },
    )

    try {
      const io = getIO()
      io.to(`conversation:${conversationId}`).emit("new-message", savedCard)
      io.to(`user:${recipientId}`).emit("new-message", savedCard)
    } catch { /* socket not critical */ }
  }
}

async function executeUpdateTaskStatus(
  config: Record<string, any>,
  _context: Record<string, any>,
  event: AutomationEvent,
) {
  let targetTaskId = config.targetTaskId
  const status = config.status
  if (!["backlog", "todo", "in_progress", "in_review", "done", "cancelled"].includes(status)) return

  if (targetTaskId === "__parent__") {
    targetTaskId = event.data.task?.parentId
  }

  if (!isResourceId(targetTaskId)) return

  const now = new Date().toISOString()
  const updates: Record<string, unknown> = { status, updatedAt: now }
  if (status === "done") updates.completedAt = now
  if (status === "cancelled") updates.cancelledAt = now

  await assertActiveProject(event.projectId, undefined, true)
  const result = await getDB().collection("tasks").updateOne(
    { _id: new ObjectId(targetTaskId), projectId: event.projectId, deletedAt: null },
    {
      $set: updates,
      $inc: { revision: 1 },
      $push: {
        activity: {
          $each: [{
            userId: event.userId,
            userName: `${event.userName} (automation)`,
            action: "updated",
            field: "status",
            from: null,
            to: status,
            timestamp: now,
          }],
          $slice: -100,
        },
      },
    } as any,
  )
  if (!result.matchedCount) return

  try {
    const io = getIO()
    const payload = { taskId: targetTaskId, updates, updatedBy: "automation" }
    io.to(`project:${event.projectId}`).emit("task-updated", payload)
    io.to(`task-board:${event.projectId}`).emit("task-updated", payload)
  } catch { /* socket not critical */ }
}

async function executeAutoAssignTask(
  config: Record<string, any>,
  _context: Record<string, any>,
  event: AutomationEvent,
) {
  const { userId, userName } = config
  if (typeof userId !== "string" || !userId.trim()) return

  const taskId = event.data.task?._id?.toString() ?? event.data.task?._id
  if (!isResourceId(taskId)) return

  const now = new Date().toISOString()

  const project = await assertActiveProject(event.projectId, undefined, true)
  if (!project.members?.some((member: { userId: string }) => member.userId === userId)) {
    throw ApiError.forbidden("Automation assignee must belong to this project")
  }
  const result = await getDB().collection("tasks").updateOne(
    { _id: new ObjectId(taskId), projectId: event.projectId, deletedAt: null },
    {
      $set: {
        assigneeId: userId,
        assigneeName: project.members?.find(member => member.userId === userId)?.name ?? null,
        assigneeAvatar: project.members?.find(member => member.userId === userId)?.avatar ?? null,
        updatedAt: now,
      },
      $inc: { revision: 1 },
      $push: {
        activity: {
          $each: [{
            userId: event.userId,
            userName: `${event.userName} (automation)`,
            action: "updated",
            field: "assigneeId",
            from: null,
            to: userId,
            timestamp: now,
          }],
          $slice: -100,
        },
      },
    } as any,
  )
  if (!result.matchedCount) return

  try {
    const io = getIO()
    const payload = {
      taskId,
      updates: { assigneeId: userId, assigneeName: userName, updatedAt: now },
      updatedBy: "automation",
    }
    io.to(`project:${event.projectId}`).emit("task-updated", payload)
    io.to(`task-board:${event.projectId}`).emit("task-updated", payload)
  } catch { /* socket not critical */ }
}

async function executeAction(
  action: AutomationAction,
  context: Record<string, any>,
  event: AutomationEvent,
) {
  // Re-read at each action boundary: a queued event must not keep writing after
  // project completion, expiry, or deletion while earlier actions were running.
  await assertActiveProject(event.projectId, undefined, true)
  switch (action.type) {
    case "send-channel-message":
      await executeSendChannelMessage(action.config, context, event)
      break
    case "send-dm":
      await executeSendDM(action.config, context, event)
      break
    case "update-task-status":
      await executeUpdateTaskStatus(action.config, context, event)
      break
    case "auto-assign-task":
      await executeAutoAssignTask(action.config, context, event)
      break
  }
}

// ─── Deduplication ───────────────────────────────────────────────────────────

const recentExecutions = new Map<string, number>()
const DEDUP_WINDOW_MS = 3000

function cleanupRecentExecutions() {
  const cutoff = Date.now() - DEDUP_WINDOW_MS * 2
  for (const [key, ts] of recentExecutions) {
    if (ts < cutoff) recentExecutions.delete(key)
  }
}

// ─── Main Entry Point ────────────────────────────────────────────────────────

export async function processEvent(event: AutomationEvent): Promise<void> {
  await assertActiveProject(event.projectId, undefined, true)
  // Trigger resources must be from the event's project, not just its targets.
  for (const [key, collection] of [["task", "tasks"], ["document", "documents"], ["cycle", "task_cycles"]]) {
    const resource = event.data?.[key]
    if (!resource) continue
    const rawId = resource._id ?? resource.id
    const id = rawId instanceof ObjectId ? rawId.toHexString() : rawId
    if (resource.projectId !== undefined && resource.projectId !== event.projectId) {
      throw ApiError.forbidden("Cross-project automation resource")
    }
    if (!isResourceId(id) || !(await getDB().collection(collection).findOne({
      _id: new ObjectId(id), projectId: event.projectId, deletedAt: null,
    }))) {
      throw ApiError.forbidden("Automation resource does not belong to this project")
    }
  }
  const automations = await automationsCollection()
    .find({
      projectId: event.projectId,
      enabled: true,
      "trigger.type": event.type,
    })
    .toArray()

  if (automations.length === 0) return

  if (recentExecutions.size > 500) cleanupRecentExecutions()

  const context = buildTemplateContext(event)

  const taskId = event.data?.task?._id?.toString?.() ?? event.data?.task?._id ?? ""
  const eventFingerprint = `${event.type}:${taskId}`

  for (const automation of automations) {
    try {
      if (!triggerMatches(automation.trigger, event)) continue

      const dedupKey = `${automation._id}:${eventFingerprint}`
      const lastRun = recentExecutions.get(dedupKey)
      if (lastRun && Date.now() - lastRun < DEDUP_WINDOW_MS) {
        continue
      }
      recentExecutions.set(dedupKey, Date.now())

      for (const action of automation.actions) {
        await executeAction(action as AutomationAction, context, event)
      }

      await assertActiveProject(event.projectId, undefined, true)
      await automationsCollection().updateOne(
        { _id: automation._id, projectId: event.projectId },
        {
          $set: { lastTriggeredAt: new Date().toISOString() },
          $inc: { triggerCount: 1 },
        },
      )
    } catch (err) {
      console.error(`[automation] Failed to execute automation ${automation._id}:`, err)
    }
  }
}
