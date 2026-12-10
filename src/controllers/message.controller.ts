import { resolveMessageMentions, messagePreview } from "../utils/messageMentions.js"
import { Request, Response } from "express"
import { ObjectId } from "mongodb"
import {
  messagesCollection,
  channelsCollection,
  conversationsCollection,
  projectsCollection,
  readReceiptsCollection,
} from "../config/db.js"
import { getIO } from "../config/socket.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { validateObjectId } from "../middleware/validate.js"

async function assertProjectMembership(projectId: string, userId: string) {
  if (!ObjectId.isValid(projectId)) throw ApiError.badRequest("Invalid project ID")
  const project = await projectsCollection().findOne({
    _id: new ObjectId(projectId),
    "members.userId": userId,
    deletedAt: null,
  })
  if (!project) throw ApiError.forbidden("No access to this project")
  return project
}

async function getAccessibleChannel(
  channelId: string,
  userId: string,
  projectId?: string,
) {
  const channel = await channelsCollection().findOne({
    _id: new ObjectId(channelId),
    isArchived: false,
    ...(projectId ? { projectId } : {}),
  })
  if (!channel) throw ApiError.notFound("Channel not found")

  await assertProjectMembership(channel.projectId, userId)
  if (channel.type === "private" && !channel.members?.includes(userId)) {
    throw ApiError.forbidden("You are not a member of this private channel")
  }
  return channel
}

async function getAccessibleConversation(
  conversationId: string,
  userId: string,
  projectId?: string,
) {
  const conversation = await conversationsCollection().findOne({
    _id: new ObjectId(conversationId),
    "participants.userId": userId,
    ...(projectId ? { projectId } : {}),
  })
  if (!conversation) throw ApiError.notFound("Conversation not found")
  await assertProjectMembership(conversation.projectId, userId)
  return conversation
}

async function assertMessageScopeAccess(message: any, userId: string) {
  if (message.channelId) {
    await getAccessibleChannel(message.channelId, userId, message.projectId)
    return
  }
  if (message.conversationId) {
    await getAccessibleConversation(message.conversationId, userId, message.projectId)
    return
  }
  throw ApiError.forbidden("Message scope is invalid")
}

async function messageAudience(projectId: string, userId: string, channelId?: string | null, conversationId?: string | null): Promise<string[]> {
  const project = await assertProjectMembership(projectId, userId)
  const members = (project.members ?? []).map((member: { userId: string }) => member.userId) as string[]
  if (channelId) {
    const channel = await getAccessibleChannel(channelId, userId, projectId)
    return channel.type === "private" ? members.filter((id) => channel.members?.includes(id)) : members
  }
  if (conversationId) {
    const conversation = await getAccessibleConversation(conversationId, userId, projectId)
    if (conversation.readOnly) throw ApiError.forbidden("This person is no longer in the project")
    const participants = new Set((conversation.participants ?? []).map((person: { userId: string }) => person.userId))
    return members.filter((id) => participants.has(id))
  }
  throw ApiError.badRequest("A conversation is required")
}

function messageContent(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw ApiError.badRequest("Content is required")
  if (value.length > 10000) throw ApiError.badRequest("Messages can contain at most 10,000 characters")
  return value.trim()
}

// ─── Send Message ────────────────────────────────────────────────────────────

export async function sendMessage(req: Request, res: Response) {
  const { projectId, channelId, conversationId, content, type, threadId, clientId } =
    req.body

  const text = messageContent(content)
  if (!projectId) {
    throw ApiError.badRequest("Project ID and content are required")
  }
  if (!channelId && !conversationId) {
    throw ApiError.badRequest("Either channelId or conversationId is required")
  }
  if (channelId && conversationId) {
    throw ApiError.badRequest("Use either channelId or conversationId, not both")
  }

  validateObjectId(projectId, "project ID")
  if (channelId) validateObjectId(channelId, "channel ID")
  if (conversationId) validateObjectId(conversationId, "conversation ID")
  if (threadId) validateObjectId(threadId, "thread ID")
  if (clientId && typeof clientId !== "string") {
    throw ApiError.badRequest("clientId must be a string")
  }

  const audience = await messageAudience(projectId, req.user.id, channelId, conversationId)

  if (clientId) {
    const existing = await messagesCollection().findOne({
      projectId,
      senderId: req.user.id,
      clientId,
      deletedAt: null,
    })
    if (existing) {
      const payload = { ...existing, _id: existing._id.toString() }
      return ApiResponse.success(res, payload)
    }
  }

  if (threadId) {
    const parent = await messagesCollection().findOne({
      _id: new ObjectId(threadId),
      deletedAt: null,
      projectId,
    })
    if (!parent) throw ApiError.notFound("Thread parent message not found")
    if (parent.threadId) {
      throw ApiError.badRequest("threadId must reference a parent message")
    }
    if (channelId && parent.channelId !== channelId) {
      throw ApiError.badRequest("Thread parent does not belong to this channel")
    }
    if (conversationId && parent.conversationId !== conversationId) {
      throw ApiError.badRequest("Thread parent does not belong to this conversation")
    }
  }

  const now = new Date().toISOString()

  const message = {
    clientId: clientId ?? null,
    projectId,
    channelId: channelId ?? null,
    conversationId: conversationId ?? null,
    senderId: req.user.id,
    senderName: req.user.name,
    senderEmail: req.user.email,
    senderAvatar: req.user.image ?? null,
    content: text,
    mentions: resolveMessageMentions(text, audience, req.user.id),
    type: type ?? "text",
    threadId: threadId ?? null,
    replyCount: 0,
    reactions: [],
    attachments: [],
    editedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  }

  const result = await messagesCollection().insertOne(message)
  const savedMessage = { ...message, _id: result.insertedId.toString() }

  if (threadId) {
    await messagesCollection().updateOne(
      { _id: new ObjectId(threadId) },
      { $inc: { replyCount: 1 } },
    )
  }

  if (conversationId) {
    const preview = messagePreview(text)
    await conversationsCollection().updateOne(
      { _id: new ObjectId(conversationId) },
      {
        $set: {
          lastMessageAt: now,
          lastMessagePreview: preview,
          updatedAt: now,
        },
      },
    )
  }

  const io = getIO()

  if (threadId) {
    const parentRoom = channelId
      ? `channel:${channelId}`
      : `conversation:${conversationId}`
    io.to(parentRoom).emit("thread-reply", { threadId, message: savedMessage })
    io.to(`thread:${threadId}`).emit("new-message", savedMessage)
  } else if (channelId) {
    io.to(`channel:${channelId}`).emit("new-message", savedMessage)
  } else if (conversationId) {
    io.to(`conversation:${conversationId}`).emit("new-message", savedMessage)
  }

  return ApiResponse.created(res, savedMessage)
}

// ─── List Messages ───────────────────────────────────────────────────────────

export async function listMessages(req: Request, res: Response) {
  const channelId = req.query.channelId as string | undefined
  const conversationId = req.query.conversationId as string | undefined
  const threadId = req.query.threadId as string | undefined
  const before = req.query.before as string | undefined
  const limit = Math.min(
    50,
    Math.max(1, parseInt((req.query.limit as string) ?? "50", 10)),
  )

  if (!channelId && !conversationId) {
    throw ApiError.badRequest("channelId or conversationId is required")
  }
  if (channelId && conversationId) {
    throw ApiError.badRequest("Use either channelId or conversationId, not both")
  }
  if (channelId) validateObjectId(channelId, "channel ID")
  if (conversationId) validateObjectId(conversationId, "conversation ID")
  if (threadId) validateObjectId(threadId, "thread ID")

  const filter: Record<string, unknown> = { deletedAt: null }

  if (channelId) {
    await getAccessibleChannel(channelId, req.user.id)
    filter.channelId = channelId
    filter.threadId = threadId ?? null
  }

  if (conversationId) {
    await getAccessibleConversation(conversationId, req.user.id)
    filter.conversationId = conversationId
    filter.threadId = threadId ?? null
  }
  if (threadId) {
    const parent = await messagesCollection().findOne({
      _id: new ObjectId(threadId),
      deletedAt: null,
    })
    if (!parent) throw ApiError.notFound("Thread parent message not found")
    if (channelId && parent.channelId !== channelId) {
      throw ApiError.badRequest("Thread parent does not belong to this channel")
    }
    if (conversationId && parent.conversationId !== conversationId) {
      throw ApiError.badRequest("Thread parent does not belong to this conversation")
    }
  }

  if (req.query.limit !== undefined && (!/^\d+$/.test(String(req.query.limit)) || !Number.isFinite(limit))) {
    throw ApiError.badRequest("Invalid message limit")
  }
  if (before) {
    if (typeof before !== "string") throw ApiError.badRequest("Invalid message cursor")
    const [createdAt, id, ...extra] = before.split("|")
    if (extra.length || !Number.isFinite(Date.parse(createdAt)) || (id && !/^[a-f\d]{24}$/i.test(id))) {
      throw ApiError.badRequest("Invalid message cursor")
    }
    // Timestamp + ID keeps messages with identical timestamps on adjacent pages.
    filter.$or = id ? [
      { createdAt: { $lt: createdAt } },
      { createdAt, _id: { $lt: new ObjectId(id) } },
    ] : [{ createdAt: { $lt: createdAt } }]
  }

  const messages = await messagesCollection()
    .find(filter)
    .project({
      clientId: 1,
      projectId: 1,
      channelId: 1,
      conversationId: 1,
      senderId: 1,
      senderName: 1,
      senderEmail: 1,
      senderAvatar: 1,
      content: 1,
      mentions: 1,
      type: 1,
      threadId: 1,
      replyCount: 1,
      reactions: 1,
      attachments: 1,
      editedAt: 1,
      pinnedAt: 1,
      pinnedBy: 1,
      createdAt: 1,
    })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .toArray()

  const hasMore = messages.length > limit
  const page = messages.slice(0, limit)
  const oldest = page.at(-1)
  const data = page
    .map((m) => ({ ...m, _id: m._id.toString() }))
    .reverse()

  return ApiResponse.success(res, { data, pagination: { hasMore, nextCursor: hasMore && oldest ? `${oldest.createdAt}|${oldest._id}` : null } })
}

// ─── Edit Message ────────────────────────────────────────────────────────────

export async function updateMessage(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "message ID")

  const text = messageContent(req.body.content)
  const original = await messagesCollection().findOne({ _id: new ObjectId(id), deletedAt: null })
  if (!original) throw ApiError.notFound("Message not found")
  if (original.senderId !== req.user.id) throw ApiError.forbidden("You can only edit your own messages")
  const audience = await messageAudience(original.projectId, req.user.id, original.channelId, original.conversationId)
  const mentions = resolveMessageMentions(text, audience, req.user.id)

  const now = new Date().toISOString()
  const updated = await messagesCollection().findOneAndUpdate(
    { _id: new ObjectId(id), senderId: req.user.id, deletedAt: null },
    { $set: { content: text, mentions, editedAt: now, updatedAt: now } },
    { returnDocument: "after" },
  )

  if (!updated) {
    const exists = await messagesCollection().findOne({ _id: new ObjectId(id), deletedAt: null })
    if (!exists) throw ApiError.notFound("Message not found")
    throw ApiError.forbidden("You can only edit your own messages")
  }

  const payload = { ...updated, _id: updated._id.toString() }

  const io = getIO()
  if (updated.threadId) {
    io.to(`thread:${updated.threadId}`).emit("message-updated", payload)
  } else if (updated.channelId) {
    io.to(`channel:${updated.channelId}`).emit("message-updated", payload)
  } else if (updated.conversationId) {
    io.to(`conversation:${updated.conversationId}`).emit("message-updated", payload)
  }

  return ApiResponse.success(res, payload)
}

// ─── Delete Message ──────────────────────────────────────────────────────────

export async function deleteMessage(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "message ID")

  const message = await messagesCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })
  if (!message) throw ApiError.notFound("Message not found")

  if (message.senderId !== req.user.id) {
    throw ApiError.forbidden("You can only delete your own messages")
  }

  await messagesCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: { deletedAt: new Date().toISOString() } },
  )

  const io = getIO()
  const deletePayload = {
    _id: id,
    channelId: message.channelId,
    conversationId: message.conversationId,
    threadId: message.threadId,
  }
  if (message.threadId) {
    io.to(`thread:${message.threadId}`).emit("message-deleted", deletePayload)
  } else if (message.channelId) {
    io.to(`channel:${message.channelId}`).emit("message-deleted", deletePayload)
  } else if (message.conversationId) {
    io.to(`conversation:${message.conversationId}`).emit("message-deleted", deletePayload)
  }

  return ApiResponse.success(res, { success: true })
}

// ─── Toggle Reaction ─────────────────────────────────────────────────────────

export async function toggleReaction(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "message ID")

  if (!req.body.emoji) {
    throw ApiError.badRequest("Emoji is required")
  }

  const message = await messagesCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })
  if (!message) throw ApiError.notFound("Message not found")
  await assertMessageScopeAccess(message, req.user.id)

  const existingReaction = message.reactions?.find(
    (r: { emoji: string; userId: string }) =>
      r.emoji === req.body.emoji && r.userId === req.user.id,
  )

  if (existingReaction) {
    await messagesCollection().updateOne(
      { _id: new ObjectId(id) },
      {
        $pull: {
          reactions: { emoji: req.body.emoji, userId: req.user.id },
        },
      } as any,
    )
  } else {
    await messagesCollection().updateOne(
      { _id: new ObjectId(id) },
      {
        $push: {
          reactions: {
            emoji: req.body.emoji,
            userId: req.user.id,
            userName: req.user.name,
          },
        },
      } as any,
    )
  }

  const updated = await messagesCollection().findOne({ _id: new ObjectId(id) })
  const payload = { ...updated, _id: updated!._id.toString() }

  const io = getIO()
  if (message.threadId) {
    io.to(`thread:${message.threadId}`).emit("message-reaction-updated", payload)
  } else if (message.channelId) {
    io.to(`channel:${message.channelId}`).emit("message-reaction-updated", payload)
  } else if (message.conversationId) {
    io.to(`conversation:${message.conversationId}`).emit("message-reaction-updated", payload)
  }

  return ApiResponse.success(res, payload)
}

// ─── Toggle Pin ─────────────────────────────────────────────────────────────

export async function togglePin(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "message ID")

  const message = await messagesCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })
  if (!message) throw ApiError.notFound("Message not found")
  await assertMessageScopeAccess(message, req.user.id)

  const now = new Date().toISOString()
  const isPinned = !!message.pinnedAt

  await messagesCollection().updateOne(
    { _id: new ObjectId(id) },
    isPinned
      ? { $set: { pinnedAt: null, pinnedBy: null, updatedAt: now } }
      : { $set: { pinnedAt: now, pinnedBy: req.user.id, updatedAt: now } },
  )

  const updated = await messagesCollection().findOne({ _id: new ObjectId(id) })
  const payload = { ...updated, _id: updated!._id.toString() }

  const io = getIO()
  if (message.channelId) {
    io.to(`channel:${message.channelId}`).emit("message-updated", payload)
  } else if (message.conversationId) {
    io.to(`conversation:${message.conversationId}`).emit("message-updated", payload)
  }

  return ApiResponse.success(res, payload)
}

// ─── Mark Read ──────────────────────────────────────────────────────────────

export async function markRead(req: Request, res: Response) {
  const { targetId, targetType, projectId } = req.body

  if (!targetId || !targetType || !projectId) {
    throw ApiError.badRequest("targetId, targetType, and projectId are required")
  }
  if (targetType !== "channel" && targetType !== "conversation") {
    throw ApiError.badRequest("targetType must be channel or conversation")
  }
  validateObjectId(projectId, "project ID")
  validateObjectId(targetId, `${targetType} ID`)

  await assertProjectMembership(projectId, req.user.id)
  if (targetType === "channel") {
    await getAccessibleChannel(targetId, req.user.id, projectId)
  } else {
    await getAccessibleConversation(targetId, req.user.id, projectId)
  }

  const now = new Date().toISOString()

  await readReceiptsCollection().updateOne(
    { userId: req.user.id, targetId },
    {
      $set: { readAt: now, targetType, projectId },
      $setOnInsert: { userId: req.user.id, targetId },
    },
    { upsert: true },
  )

  return ApiResponse.success(res, { success: true })
}

// ─── Unread Counts ──────────────────────────────────────────────────────────

export async function getUnreadCounts(req: Request, res: Response) {
  const projectId = req.query.projectId as string
  if (!projectId) throw ApiError.badRequest("projectId is required")
  validateObjectId(projectId, "project ID")
  await assertProjectMembership(projectId, req.user.id)

  const [channels, conversations] = await Promise.all([
    channelsCollection()
      .find({ projectId, isArchived: false })
      .project({ _id: 1, members: 1, type: 1 })
      .toArray(),
    conversationsCollection()
      .find({ projectId, "participants.userId": req.user.id })
      .project({ _id: 1 })
      .toArray(),
  ])

  const visibleChannels = channels.filter(
    (c) => c.type !== "private" || c.members?.includes(req.user.id),
  )

  const allTargetIds = [
    ...visibleChannels.map((c) => c._id.toString()),
    ...conversations.map((c) => c._id.toString()),
  ]

  const receipts = await readReceiptsCollection()
    .find({ userId: req.user.id, targetId: { $in: allTargetIds } })
    .toArray()

  const receiptMap = new Map(receipts.map((r) => [r.targetId, r.readAt as string]))

  const countPipelines = allTargetIds.map(async (targetId) => {
    const lastRead = receiptMap.get(targetId)
    const isChannel = visibleChannels.some((c) => c._id.toString() === targetId)

    const filter: Record<string, unknown> = {
      deletedAt: null,
      threadId: null,
      senderId: { $ne: req.user.id },
    }

    if (isChannel) {
      filter.channelId = targetId
    } else {
      filter.conversationId = targetId
    }

    if (lastRead) {
      filter.createdAt = { $gt: lastRead }
    }

    const count = await messagesCollection().countDocuments(filter)
    return { targetId, count, type: isChannel ? "channel" : "conversation" }
  })

  const counts = await Promise.all(countPipelines)

  const channelCounts: Record<string, number> = {}
  const conversationCounts: Record<string, number> = {}

  for (const { targetId, count, type } of counts) {
    if (count === 0) continue
    if (type === "channel") channelCounts[targetId] = count
    else conversationCounts[targetId] = count
  }

  return ApiResponse.success(res, {
    channels: channelCounts,
    conversations: conversationCounts,
  })
}
