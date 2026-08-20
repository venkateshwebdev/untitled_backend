import { Request, Response } from "express"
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

export async function createProject(req: Request, res: Response) {
  const body: CreateProjectPayload = req.body

  if (!body.name || !body.identifier || !body.icon) {
    throw ApiError.badRequest("Name, identifier, and icon are required")
  }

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
  const page = Math.max(1, parseInt(req.query.page as string ?? "1", 10))
  const pageSize = Math.min(
    100,
    Math.max(1, parseInt(req.query.pageSize as string ?? "15", 10)),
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
    dueDate: 1,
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

  const allowedFields = [
    "name", "description", "icon", "color", "status",
    "visibility", "projectType", "client", "budget",
    "startDate", "dueDate", "tags", "category", "settings",
  ]
  const updates: Record<string, unknown> = {}
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      updates[field] = req.body[field]
    }
  }
  updates.updatedAt = new Date().toISOString()

  await projectsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: updates },
  )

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
