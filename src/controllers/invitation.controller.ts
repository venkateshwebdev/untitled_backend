import { Request, Response } from "express"
import { ObjectId } from "mongodb"
import {
  invitationsCollection,
  projectsCollection,
  usersCollection,
} from "../config/db.js"
import { getIO } from "../config/socket.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { validateObjectId } from "../middleware/validate.js"
import { processEvent } from "../automation/engine.js"

// ─── Send Invitation ─────────────────────────────────────────────────────────

export async function sendInvitation(req: Request, res: Response) {
  const { projectId, email, role, message } = req.body

  if (!projectId || !email?.trim()) {
    throw ApiError.badRequest("Project ID and email are required")
  }
  validateObjectId(projectId, "project ID")

  const normalizedEmail = email.trim().toLowerCase()

  if (normalizedEmail === req.user.email.toLowerCase()) {
    throw ApiError.badRequest("You cannot invite yourself")
  }

  const project = await projectsCollection().findOne({
    _id: new ObjectId(projectId),
    "members.userId": req.user.id,
    deletedAt: null,
  })
  if (!project) throw ApiError.notFound("Project not found")

  const inviterMember = project.members.find(
    (m: { userId: string; role: string }) => m.userId === req.user.id,
  )
  if (!inviterMember || !["owner", "admin"].includes(inviterMember.role)) {
    throw ApiError.forbidden("Only owners and admins can invite members")
  }

  const isAlreadyMember = project.members.some(
    (m: { email: string }) => m.email.toLowerCase() === normalizedEmail,
  )
  if (isAlreadyMember) {
    throw ApiError.conflict("This user is already a member of the project")
  }

  const existingInvitation = await invitationsCollection().findOne({
    projectId,
    "invitee.email": normalizedEmail,
    status: "pending",
    expiresAt: { $gt: new Date().toISOString() },
  })
  if (existingInvitation) {
    throw ApiError.conflict(
      "An active invitation already exists for this email",
    )
  }

  const inviteeUser = await usersCollection().findOne({
    email: { $regex: new RegExp(`^${normalizedEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
  })

  const now = new Date()
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)

  const invitation = {
    projectId,
    projectName: project.name,
    projectColor: project.color,
    projectIcon: project.icon,
    invitedBy: {
      userId: req.user.id,
      name: req.user.name,
      email: req.user.email,
    },
    invitee: {
      email: normalizedEmail,
      userId:
        inviteeUser?.id ?? inviteeUser?._id?.toString() ?? null,
    },
    role: role ?? "member",
    status: "pending" as const,
    message: message?.trim() ?? null,
    expiresAt: expiresAt.toISOString(),
    respondedAt: null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  }

  const result = await invitationsCollection().insertOne(invitation)
  const savedInvitation = { ...invitation, _id: result.insertedId.toString() }

  const io = getIO()
  if (invitation.invitee.userId) {
    io.to(`user:${invitation.invitee.userId}`).emit("invitation-received", savedInvitation)
  }
  io.to(`email:${invitation.invitee.email}`).emit("invitation-received", savedInvitation)
  io.to(`project:${projectId}`).emit("invitation-sent", savedInvitation)

  return ApiResponse.created(res, savedInvitation)
}

// ─── List Invitations ────────────────────────────────────────────────────────

export async function listInvitations(req: Request, res: Response) {
  const projectId = req.query.projectId as string | undefined
  const type = req.query.type as string | undefined

  if (type === "received") {
    const invitations = await invitationsCollection()
      .find({
        "invitee.email": req.user.email.toLowerCase(),
        status: "pending",
        expiresAt: { $gt: new Date().toISOString() },
      })
      .sort({ createdAt: -1 })
      .toArray()

    const data = invitations.map((i) => ({ ...i, _id: i._id.toString() }))
    return ApiResponse.success(res, { data })
  }

  if (!projectId) {
    throw ApiError.badRequest(
      "Project ID is required for sent invitations",
    )
  }
  validateObjectId(projectId, "project ID")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(projectId),
    "members.userId": req.user.id,
    deletedAt: null,
  })
  if (!project) throw ApiError.notFound("Project not found")

  const invitations = await invitationsCollection()
    .find({ projectId })
    .sort({ createdAt: -1 })
    .toArray()

  const data = invitations.map((i) => ({ ...i, _id: i._id.toString() }))

  return ApiResponse.success(res, { data })
}

// ─── Respond to Invitation (Accept / Decline) ───────────────────────────────

export async function respondToInvitation(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "invitation ID")

  const invitation = await invitationsCollection().findOne({
    _id: new ObjectId(id),
  })
  if (!invitation) throw ApiError.notFound("Invitation not found")

  if (invitation.status !== "pending") {
    throw ApiError.badRequest(
      `Invitation has already been ${invitation.status}`,
    )
  }

  if (new Date(invitation.expiresAt) < new Date()) {
    await invitationsCollection().updateOne(
      { _id: new ObjectId(id) },
      { $set: { status: "expired", updatedAt: new Date().toISOString() } },
    )
    throw ApiError.gone("Invitation has expired")
  }

  const { action } = req.body
  if (!action || !["accept", "decline"].includes(action)) {
    throw ApiError.badRequest("Action must be 'accept' or 'decline'")
  }

  const isInvitee =
    req.user.email.toLowerCase() === invitation.invitee.email

  const isProjectAdmin = await (async () => {
    const project = await projectsCollection().findOne({
      _id: new ObjectId(invitation.projectId),
      "members.userId": req.user.id,
      deletedAt: null,
    })
    if (!project) return false
    const member = project.members.find(
      (m: { userId: string }) => m.userId === req.user.id,
    )
    return member && ["owner", "admin"].includes(member.role)
  })()

  if (action === "accept" && !isInvitee) {
    throw ApiError.forbidden("Only the invitee can accept the invitation")
  }

  if (action === "decline" && !isInvitee && !isProjectAdmin) {
    throw ApiError.forbidden(
      "Only the invitee or project admins can decline",
    )
  }

  const now = new Date().toISOString()

  await invitationsCollection().updateOne(
    { _id: new ObjectId(id) },
    {
      $set: {
        status: action === "accept" ? "accepted" : "declined",
        "invitee.userId": req.user.id,
        respondedAt: now,
        updatedAt: now,
      },
    },
  )

  if (action === "accept") {
    const project = await projectsCollection().findOne({
      _id: new ObjectId(invitation.projectId),
      deletedAt: null,
    })

    if (project) {
      const alreadyMember = project.members.some(
        (m: { userId: string }) => m.userId === req.user.id,
      )

      if (!alreadyMember) {
        const newMember = {
          userId: req.user.id,
          name: req.user.name,
          email: req.user.email,
          avatar: req.user.image ?? null,
          role: invitation.role,
          joinedAt: now,
        }

        await projectsCollection().updateOne(
          { _id: new ObjectId(invitation.projectId) },
          {
            $push: { members: newMember },
            $set: { updatedAt: now },
          } as any,
        )

        getIO()
          .to(`project:${invitation.projectId}`)
          .emit("member-joined", { projectId: invitation.projectId, member: newMember })

        processEvent({
          type: "member-joined",
          projectId: invitation.projectId,
          data: { member: newMember, project: { name: project.name } },
          userId: req.user.id,
          userName: req.user.name,
        }).catch((err) => console.error("[automation] member-joined error:", err))
      }
    }
  }

  const updated = await invitationsCollection().findOne({
    _id: new ObjectId(id),
  })
  const payload = { ...updated, _id: updated!._id.toString() }

  const io = getIO()
  io.to(`user:${req.user.id}`).emit("invitation-response", payload)
  io.to(`email:${invitation.invitee.email}`).emit("invitation-response", payload)
  io.to(`user:${invitation.invitedBy.userId}`).emit("invitation-response", payload)
  io.to(`project:${invitation.projectId}`).emit("invitation-response", payload)

  return ApiResponse.success(res, payload)
}

// ─── Cancel Invitation ───────────────────────────────────────────────────────

export async function cancelInvitation(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "invitation ID")

  const invitation = await invitationsCollection().findOne({
    _id: new ObjectId(id),
  })
  if (!invitation) throw ApiError.notFound("Invitation not found")

  if (invitation.status !== "pending") {
    throw ApiError.badRequest("Can only cancel pending invitations")
  }

  if (invitation.invitedBy.userId !== req.user.id) {
    const project = await projectsCollection().findOne({
      _id: new ObjectId(invitation.projectId),
      "members.userId": req.user.id,
      deletedAt: null,
    })
    const member = project?.members.find(
      (m: { userId: string }) => m.userId === req.user.id,
    )
    if (!member || !["owner", "admin"].includes(member.role)) {
      throw ApiError.forbidden(
        "Only the inviter or project admins can cancel",
      )
    }
  }

  await invitationsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: { status: "cancelled", updatedAt: new Date().toISOString() } },
  )

  const io = getIO()
  if (invitation.invitee.userId) {
    io.to(`user:${invitation.invitee.userId}`).emit("invitation-cancelled", { _id: id, projectId: invitation.projectId })
  }
  io.to(`email:${invitation.invitee.email}`).emit("invitation-cancelled", { _id: id, projectId: invitation.projectId })
  io.to(`project:${invitation.projectId}`).emit("invitation-cancelled", { _id: id })

  return ApiResponse.success(res, { success: true })
}
