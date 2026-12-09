import { Request, Response } from "express"
import { ObjectId } from "mongodb"
import {
  conversationsCollection,
  projectsCollection,
} from "../config/db.js"
import { getIO } from "../config/socket.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { validateObjectId } from "../middleware/validate.js"

// ─── Create Conversation ─────────────────────────────────────────────────────

export async function createConversation(req: Request, res: Response) {
  const { projectId, participantIds } = req.body

  if (!projectId || !participantIds?.length) {
    throw ApiError.badRequest("Project ID and participant IDs are required")
  }
  validateObjectId(projectId, "project ID")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(projectId),
    "members.userId": req.user.id,
    deletedAt: null,
  })
  if (!project) throw ApiError.notFound("Project not found")

  const allParticipantIds = [
    ...new Set([req.user.id, ...participantIds]),
  ] as string[]

  for (const pid of allParticipantIds) {
    const isMember = project.members.some(
      (m: { userId: string }) => m.userId === pid,
    )
    if (!isMember) {
      throw ApiError.badRequest(
        `User ${pid} is not a member of this project`,
      )
    }
  }

  const isDirectMessage = allParticipantIds.length === 2
  const conversationType = isDirectMessage ? "direct" : "group"

  if (isDirectMessage) {
    const existing = await conversationsCollection().findOne({
      projectId,
      type: "direct",
      "participants.userId": { $all: allParticipantIds },
      $expr: { $eq: [{ $size: "$participants" }, 2] },
    })
    if (existing) {
      // Both people are members again (checked above), so a DM closed by an
      // earlier removal reopens with its history.
      if (existing.readOnly) {
        await conversationsCollection().updateOne(
          { _id: existing._id },
          { $unset: { readOnly: "", readOnlyReason: "" }, $set: { updatedAt: new Date().toISOString() } },
        )
        delete existing.readOnly
        delete existing.readOnlyReason
      }
      return ApiResponse.success(res, {
        ...existing,
        _id: existing._id.toString(),
      })
    }
  }

  const participants = allParticipantIds.map((userId) => {
    const member = project.members.find(
      (m: { userId: string }) => m.userId === userId,
    )
    return {
      userId,
      name: member?.name ?? "Unknown",
      email: member?.email ?? "",
      avatar: member?.avatar ?? null,
    }
  })

  const now = new Date().toISOString()

  const conversation = {
    projectId,
    type: conversationType,
    participants,
    lastMessageAt: null,
    lastMessagePreview: null,
    createdAt: now,
    updatedAt: now,
  }

  const result = await conversationsCollection().insertOne(conversation)
  const savedConversation = { ...conversation, _id: result.insertedId.toString() }

  const io = getIO()
  for (const pid of allParticipantIds) {
    io.to(`user:${pid}`).emit("conversation-created", savedConversation)
  }

  return ApiResponse.created(res, savedConversation)
}

// ─── List Conversations ──────────────────────────────────────────────────────

export async function listConversations(req: Request, res: Response) {
  const projectId = req.query.projectId as string

  if (!projectId) {
    throw ApiError.badRequest("Project ID is required")
  }
  validateObjectId(projectId, "project ID")

  const conversations = await conversationsCollection()
    .find({
      projectId,
      "participants.userId": req.user.id,
    })
    .sort({ lastMessageAt: -1, createdAt: -1 })
    .toArray()

  const data = conversations.map((c) => ({ ...c, _id: c._id.toString() }))

  return ApiResponse.success(res, { data })
}
