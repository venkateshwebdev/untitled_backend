import { ObjectId } from "mongodb"
import { getDB } from "../config/db.js"
import { assertActiveProject, isResourceId } from "../middleware/projectAccess.js"
import { ApiError } from "./apiError.js"

/** Shared HTTP/MCP chat authorization. Project visibility never grants a DM or
 * private channel; archived/deleted destinations cannot be traversed. */
export async function getAccessibleChannel(channelId: string, userId: string, projectId?: string) {
  if (!isResourceId(channelId)) throw ApiError.badRequest("Invalid channel ID")
  const channel = await getDB().collection("channels").findOne({
    _id: new ObjectId(channelId), isArchived: false, deletedAt: null,
    ...(projectId ? { projectId } : {}),
  })
  if (!channel) throw ApiError.notFound("Channel not found")
  await assertActiveProject(channel.projectId, userId)
  if (channel.type === "private" && !channel.members?.includes(userId)) throw ApiError.forbidden("You are not a member of this private channel")
  return channel
}

export async function getAccessibleConversation(conversationId: string, userId: string, projectId?: string) {
  if (!isResourceId(conversationId)) throw ApiError.badRequest("Invalid conversation ID")
  const conversation = await getDB().collection("conversations").findOne({
    _id: new ObjectId(conversationId), "participants.userId": userId, deletedAt: null,
    ...(projectId ? { projectId } : {}),
  })
  if (!conversation) throw ApiError.notFound("Conversation not found")
  await assertActiveProject(conversation.projectId, userId)
  return conversation
}

export async function getAccessibleMessage(id: string, userId: string) {
  if (!isResourceId(id)) throw ApiError.badRequest("Invalid message ID")
  const message = await getDB().collection("messages").findOne({ _id: new ObjectId(id), deletedAt: null })
  if (!message) throw ApiError.notFound("Message not found")
  if (!!message.channelId === !!message.conversationId) throw ApiError.forbidden("Message scope is invalid")
  if (message.channelId) await getAccessibleChannel(message.channelId, userId, message.projectId)
  else await getAccessibleConversation(message.conversationId, userId, message.projectId)
  return message
}
