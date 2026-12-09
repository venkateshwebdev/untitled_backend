import { Request, Response } from "express"
import { validateWorkingHours } from "../utils/calendarPolicy.js"
import { ObjectId } from "mongodb"
import {
  projectsCollection,
  channelsCollection,
} from "../config/db.js"
import { getIO } from "../config/socket.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { validateObjectId } from "../middleware/validate.js"
import type { CreateProjectPayload } from "../types/index.js"
import { assertProjectWritable, validateAccessExpiry, validateSeatLimit } from "../utils/projectPolicy.js"

export async function createProject(req: Request, res: Response) {
  const body: CreateProjectPayload = req.body

  if (typeof body?.name !== "string" || !body.name.trim() || body.name.length > 120 ||
      typeof body.identifier !== "string" || !/^[a-zA-Z0-9]{1,5}$/.test(body.identifier) ||
      typeof body.icon !== "string" || !body.icon.trim()) {
    throw ApiError.badRequest("Name, identifier, and icon are required")
  }

  const seatLimit = validateSeatLimit(body.seatLimit ?? 3)
  const accessExpiresAt = validateAccessExpiry(body.accessExpiresAt ?? new Date(Date.now() + 30 * 86400000).toISOString())
  if (body.description !== undefined && (typeof body.description !== "string" || body.description.length > 10000)) throw ApiError.badRequest("Project description must be at most 10,000 characters")
  if (body.projectType && !["client", "internal", "freelance"].includes(body.projectType)) throw ApiError.badRequest("Invalid project type")

  const identifier = body.identifier.toUpperCase().slice(0, 5)

  const existing = await projectsCollection().findOne({
    identifier,
    deletedAt: null,
  })
  if (existing) {
    throw ApiError.conflict("Project identifier already in use")
  }

  const now = new Date().toISOString()

  const project = {
    name: body.name.trim(),
    identifier,
    description: body.description?.trim() ?? "",
    icon: body.icon,
    color: body.color || "#6366f1",
    status: "active" as const,
    visibility: body.visibility ?? "private",
    projectType: body.projectType ?? "internal",
    ownerId: req.user.id,
    seatLimit,
    accessExpiresAt,
    members: [
      {
        userId: req.user.id,
        name: req.user.name,
        email: req.user.email,
        avatar: req.user.image ?? null,
        role: "owner" as const,
        joinedAt: now,
      },
    ],
    client: body.client ?? null,
    budget: body.budget ?? null,
    startDate: body.startDate ?? null,
    dueDate: body.dueDate ?? null,
    completedAt: null,
    taskSequence: 0,
    taskPrefix: identifier,
    tags: body.tags ?? [],
    category: body.category ?? null,
    settings: {
      allowClientAccess: false,
      defaultPriority: "medium" as const,
      enableTimeTracking: true,
      enableBudgetTracking: body.budget ? true : false,
      ...body.settings,
    },
    stats: {
      totalTasks: 0,
      completedTasks: 0,
      openTasks: 0,
      overdueTasks: 0,
      totalTimeLogged: 0,
    },
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
  }

  const result = await projectsCollection().insertOne(project)
  const projectId = result.insertedId.toString()

  const channelNow = new Date().toISOString()
  await channelsCollection().insertOne({
    projectId,
    name: "general",
    description: "This is the default channel for project communication",
    type: "public",
    createdBy: req.user.id,
    isDefault: true,
    isArchived: false,
    members: [],
    createdAt: channelNow,
    updatedAt: channelNow,
  })

  return ApiResponse.created(res, { ...project, _id: projectId })
}

export async function listProjects(req: Request, res: Response) {
  const page = Math.max(1, parseInt(req.query.page as string ?? "1", 10) || 1)
  const pageSize = Math.min(
    100,
    Math.max(1, parseInt(req.query.pageSize as string ?? "15", 10) || 15),
  )

  const filter = {
    "members.userId": req.user.id,
    deletedAt: null,
  }

  const projection = {
    name: 1,
    identifier: 1,
    icon: 1,
    color: 1,
    status: 1,
    projectType: 1,
    stats: 1,
    members: 1,
    ownerId: 1,
    seatLimit: 1,
    accessExpiresAt: 1,
    dueDate: 1,
    workingHours: 1,
    createdAt: 1,
  }

  const [projects, totalCount] = await Promise.all([
    projectsCollection()
      .find(filter)
      .sort({ updatedAt: -1 })
      .project(projection)
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .toArray(),
    projectsCollection().countDocuments(filter),
  ])

  const data = projects.map((p) => ({ ...p, _id: p._id.toString() }))

  return ApiResponse.paginated(res, data, { page, pageSize, totalCount })
}

export async function getProject(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "project ID")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(id),
    "members.userId": req.user.id,
    deletedAt: null,
  })

  if (!project) {
    throw ApiError.notFound("Project not found")
  }

  return ApiResponse.success(res, { ...project, _id: project._id.toString() })
}

export async function updateProject(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "project ID")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(id),
    "members.userId": req.user.id,
    deletedAt: null,
  })

  if (!project) {
    throw ApiError.notFound("Project not found")
  }

  const member = project.members.find(
    (m: { userId: string; role: string }) => m.userId === req.user.id,
  )
  if (!member || !["owner", "admin"].includes(member.role)) {
    throw ApiError.forbidden("Only owners and admins can update the project")
  }

  const lifecycleChange = ["seatLimit", "accessExpiresAt", "status"].some((field) => req.body[field] !== undefined)
  if (lifecycleChange && member.role !== "owner") throw ApiError.forbidden("Only the owner can change project capacity or lifecycle")
  if (Object.keys(req.body).some((field) => !["seatLimit", "accessExpiresAt", "status"].includes(field))) {
    assertProjectWritable({ status: project.status, accessExpiresAt: project.accessExpiresAt })
  }
  if (req.body.projectType !== undefined && !["client", "internal", "freelance"].includes(req.body.projectType)) throw ApiError.badRequest("Invalid project type")
  for (const field of ["startDate", "dueDate"]) {
    const value = req.body[field]
    if (value !== undefined && value !== "" && (typeof value !== "string" || !Number.isFinite(Date.parse(value)))) throw ApiError.badRequest(`Invalid ${field}`)
  }
  if (req.body.seatLimit !== undefined) validateSeatLimit(req.body.seatLimit, project.members.length)
  if (req.body.accessExpiresAt !== undefined) req.body.accessExpiresAt = validateAccessExpiry(req.body.accessExpiresAt)
  if (req.body.status !== undefined && !["active", "on_hold", "completed", "archived"].includes(req.body.status)) throw ApiError.badRequest("Invalid project status")
  if (req.body.name !== undefined && (typeof req.body.name !== "string" || !req.body.name.trim() || req.body.name.length > 120)) throw ApiError.badRequest("Project name must be 1–120 characters")
  if (req.body.description !== undefined && (typeof req.body.description !== "string" || req.body.description.length > 10000)) throw ApiError.badRequest("Project description is too long")
  if (req.body.workingHours !== undefined) req.body.workingHours = validateWorkingHours(req.body.workingHours)

  const allowedFields = [
    "name", "description", "icon", "color", "status",
    "visibility", "projectType", "client", "budget",
    "startDate", "dueDate", "tags", "category", "settings",
    "seatLimit", "accessExpiresAt", "workingHours",
  ]
  const updates: Record<string, unknown> = {}
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      updates[field] = req.body[field]
    }
  }
  updates.updatedAt = new Date().toISOString()
  if (updates.status !== undefined) {
    updates.completedAt = updates.status === "completed" ? updates.updatedAt : null
    updates.archivedAt = updates.status === "archived" ? updates.updatedAt : null
  }
  if (typeof updates.name === "string") updates.name = updates.name.trim()

  const result = await projectsCollection().updateOne(
    { _id: new ObjectId(id), deletedAt: null, ...(req.body.seatLimit !== undefined ? { $expr: { $lte: [{ $size: "$members" }, req.body.seatLimit] } } : {}) },
    { $set: updates },
  )
  if (!result.matchedCount) throw ApiError.conflict("Project membership changed; refresh before changing capacity")

  const updated = await projectsCollection().findOne({ _id: new ObjectId(id) })
  const payload = { ...updated, _id: updated!._id.toString() }

  getIO().to(`project:${id}`).emit("project-updated", payload)

  return ApiResponse.success(res, payload)
}

export async function deleteProject(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "project ID")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(id),
    "members.userId": req.user.id,
    deletedAt: null,
  })

  if (!project) {
    throw ApiError.notFound("Project not found")
  }

  const member = project.members.find(
    (m: { userId: string; role: string }) => m.userId === req.user.id,
  )
  if (member?.role !== "owner") {
    throw ApiError.forbidden("Only the owner can delete the project")
  }

  await projectsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: { deletedAt: new Date().toISOString() } },
  )

  getIO().to(`project:${id}`).emit("project-deleted", { _id: id })

  return ApiResponse.success(res, { success: true })
}
