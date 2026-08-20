import { Request, Response } from "express"
import { ObjectId } from "mongodb"
import {
  channelsCollection,
  projectsCollection,
} from "../config/db.js"
import { getIO } from "../config/socket.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { validateObjectId } from "../middleware/validate.js"

// ─── Create Channel ──────────────────────────────────────────────────────────

export async function createChannel(req: Request, res: Response) {
  const { projectId, name, description, type, memberIds } = req.body

  if (!projectId || !name?.trim()) {
    throw ApiError.badRequest("Project ID and channel name are required")
  }
  validateObjectId(projectId, "project ID")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(projectId),
    "members.userId": req.user.id,
    deletedAt: null,
  })
  if (!project) throw ApiError.notFound("Project not found")

  const member = project.members.find(
    (m: { userId: string; role: string }) => m.userId === req.user.id,
  )
  if (!member || !["owner", "admin", "member"].includes(member.role)) {
    throw ApiError.forbidden("You do not have permission to create channels")
  }

  const channelName = name.trim().toLowerCase().replace(/\s+/g, "-")

  const existing = await channelsCollection().findOne({
    projectId,
    name: channelName,
    isArchived: false,
  })
  if (existing) {
    throw ApiError.conflict("A channel with this name already exists")
  }

  const now = new Date().toISOString()

  const channel = {
    projectId,
    name: channelName,
    description: description?.trim() ?? "",
    type: type ?? "public",
    createdBy: req.user.id,
    isDefault: false,
    isArchived: false,
    members:
      type === "private"
        ? [...new Set([req.user.id, ...(memberIds ?? [])])]
        : [],
    createdAt: now,
    updatedAt: now,
  }

  const result = await channelsCollection().insertOne(channel)
  const savedChannel = { ...channel, _id: result.insertedId.toString() }

  getIO().to(`project:${projectId}`).emit("channel-created", savedChannel)

  return ApiResponse.created(res, savedChannel)
}

// ─── List Channels ───────────────────────────────────────────────────────────

export async function listChannels(req: Request, res: Response) {
  const projectId = req.query.projectId as string

  if (!projectId) {
    throw ApiError.badRequest("Project ID is required")
  }
  validateObjectId(projectId, "project ID")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(projectId),
    "members.userId": req.user.id,
    deletedAt: null,
  })
  if (!project) throw ApiError.notFound("Project not found")

  const channels = await channelsCollection()
    .find({
      projectId,
      isArchived: false,
      $or: [{ type: { $ne: "private" } }, { members: req.user.id }],
    })
    .sort({ isDefault: -1, name: 1 })
    .toArray()

  const data = channels.map((c) => ({ ...c, _id: c._id.toString() }))

  return ApiResponse.success(res, { data })
}

// ─── Update Channel ──────────────────────────────────────────────────────────

export async function updateChannel(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "channel ID")

  const channel = await channelsCollection().findOne({ _id: new ObjectId(id) })
  if (!channel) throw ApiError.notFound("Channel not found")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(channel.projectId),
    "members.userId": req.user.id,
    deletedAt: null,
  })
  if (!project) throw ApiError.notFound("Project not found")

  const member = project.members.find(
    (m: { userId: string; role: string }) => m.userId === req.user.id,
  )
  if (!member || !["owner", "admin"].includes(member.role)) {
    throw ApiError.forbidden("Only owners and admins can update channels")
  }

  if (channel.isDefault) {
    throw ApiError.forbidden("Cannot modify the default channel")
  }

  const allowedFields = ["name", "description", "type", "isArchived"]
  const updates: Record<string, unknown> = {}
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      updates[field] =
        field === "name"
          ? req.body[field].trim().toLowerCase().replace(/\s+/g, "-")
          : req.body[field]
    }
  }
  updates.updatedAt = new Date().toISOString()

  await channelsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: updates },
  )

  const updated = await channelsCollection().findOne({ _id: new ObjectId(id) })
  const payload = { ...updated, _id: updated!._id.toString() }

  const io = getIO()
  io.to(`project:${channel.projectId}`).emit("channel-updated", payload)
  io.to(`channel:${id}`).emit("channel-updated", payload)

  return ApiResponse.success(res, payload)
}

// ─── Delete (Archive) Channel ────────────────────────────────────────────────

export async function deleteChannel(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "channel ID")

  const channel = await channelsCollection().findOne({ _id: new ObjectId(id) })
  if (!channel) throw ApiError.notFound("Channel not found")

  if (channel.isDefault) {
    throw ApiError.forbidden("Cannot delete the default channel")
  }

  const project = await projectsCollection().findOne({
    _id: new ObjectId(channel.projectId),
    "members.userId": req.user.id,
    deletedAt: null,
  })
  if (!project) throw ApiError.notFound("Project not found")

  const member = project.members.find(
    (m: { userId: string; role: string }) => m.userId === req.user.id,
  )
  if (!member || !["owner", "admin"].includes(member.role)) {
    throw ApiError.forbidden("Only owners and admins can delete channels")
  }

  await channelsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: { isArchived: true, updatedAt: new Date().toISOString() } },
  )

  const io = getIO()
  io.to(`project:${channel.projectId}`).emit("channel-archived", { _id: id })
  io.to(`channel:${id}`).emit("channel-archived", { _id: id })

  return ApiResponse.success(res, { success: true })
}

// ─── Add Channel Member ──────────────────────────────────────────────────────

export async function addChannelMember(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "channel ID")

  const { userId } = req.body
  if (!userId) {
    throw ApiError.badRequest("userId is required")
  }

  const channel = await channelsCollection().findOne({
    _id: new ObjectId(id),
    isArchived: false,
  })
  if (!channel) throw ApiError.notFound("Channel not found")

  if (channel.type !== "private") {
    throw ApiError.badRequest("Only private channels have managed members")
  }

  const project = await projectsCollection().findOne({
    _id: new ObjectId(channel.projectId),
    "members.userId": req.user.id,
    deletedAt: null,
  })
  if (!project) throw ApiError.notFound("Project not found")

  const callerMember = project.members.find(
    (m: { userId: string; role: string }) => m.userId === req.user.id,
  )
  if (!callerMember || !["owner", "admin"].includes(callerMember.role)) {
    throw ApiError.forbidden(
      "Only owners and admins can manage private channel members",
    )
  }

  const targetMember = project.members.find(
    (m: { userId: string }) => m.userId === userId,
  )
  if (!targetMember) {
    throw ApiError.badRequest("User is not a member of this project")
  }

  if (channel.members?.includes(userId)) {
    throw ApiError.conflict("User is already a member of this channel")
  }

  await channelsCollection().updateOne(
    { _id: new ObjectId(id) },
    {
      $addToSet: { members: userId },
      $set: { updatedAt: new Date().toISOString() },
    } as any,
  )

  const updated = await channelsCollection().findOne({ _id: new ObjectId(id) })
  const payload = { ...updated, _id: updated!._id.toString() }

  const io = getIO()
  io.to(`channel:${id}`).emit("channel-member-added", { channelId: id, userId })
  io.to(`user:${userId}`).emit("channel-member-added", { channelId: id, channel: payload })

  return ApiResponse.success(res, payload)
}

// ─── Remove Channel Member ───────────────────────────────────────────────────

export async function removeChannelMember(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "channel ID")

  const userId = req.query.userId as string
  if (!userId) {
    throw ApiError.badRequest("userId is required")
  }

  const channel = await channelsCollection().findOne({
    _id: new ObjectId(id),
    isArchived: false,
  })
  if (!channel) throw ApiError.notFound("Channel not found")

  if (channel.type !== "private") {
    throw ApiError.badRequest("Only private channels have managed members")
  }

  if (channel.createdBy === userId) {
    throw ApiError.badRequest("Cannot remove the channel creator")
  }

  const project = await projectsCollection().findOne({
    _id: new ObjectId(channel.projectId),
    "members.userId": req.user.id,
    deletedAt: null,
  })
  if (!project) throw ApiError.notFound("Project not found")

  const callerMember = project.members.find(
    (m: { userId: string; role: string }) => m.userId === req.user.id,
  )
  const isSelf = userId === req.user.id
  if (
    !isSelf &&
    (!callerMember || !["owner", "admin"].includes(callerMember.role))
  ) {
    throw ApiError.forbidden(
      "Only owners and admins can remove channel members",
    )
  }

  await channelsCollection().updateOne(
    { _id: new ObjectId(id) },
    {
      $pull: { members: userId },
      $set: { updatedAt: new Date().toISOString() },
    } as any,
  )

  const io = getIO()
  io.to(`channel:${id}`).emit("channel-member-removed", { channelId: id, userId })
  io.to(`user:${userId}`).emit("channel-member-removed", { channelId: id })

  return ApiResponse.success(res, { success: true })
}
