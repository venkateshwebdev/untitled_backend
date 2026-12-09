import { Request, Response } from "express"
import { ObjectId, type Document } from "mongodb"
import { getDB } from "../config/db.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { validateObjectId } from "../middleware/validate.js"
import { getIO } from "../config/socket.js"
import { processEvent } from "../automation/engine.js"

function tasksCollection() {
  return getDB().collection("tasks")
}

function labelsCollection() {
  return getDB().collection("task_labels")
}

function cyclesCollection() {
  return getDB().collection("task_cycles")
}

function escapeRegex(input: string) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

async function assertProjectMembership(projectId: string, userId: string) {
  if (!ObjectId.isValid(projectId)) throw ApiError.badRequest("Invalid project ID")
  const project = await getDB().collection("projects").findOne({
    _id: new ObjectId(projectId),
    deletedAt: null,
    "members.userId": userId,
  })
  if (!project) throw ApiError.forbidden("No access to this project")
}

// ─── Tasks ──────────────────────────────────────────────────────────────────────

export async function createTask(req: Request, res: Response) {
  const {
    projectId, title, description, status, priority, assigneeId, assigneeName,
    assigneeAvatar, labelIds, cycleId, dueDate, estimate, parentId, sortOrder,
  } = req.body

  if (!projectId || !title) {
    throw ApiError.badRequest("projectId and title are required")
  }

  if (!ObjectId.isValid(projectId)) {
    throw ApiError.badRequest("Invalid project ID")
  }
  const project = await getDB().collection("projects").findOneAndUpdate(
    {
      _id: new ObjectId(projectId),
      deletedAt: null,
      "members.userId": req.user.id,
    },
    { $inc: { taskSequence: 1 } },
    { returnDocument: "after" },
  )

  if (!project) throw ApiError.notFound("Project not found or no access")

  const seq = project.taskSequence ?? 1
  const prefix = project.taskPrefix || project.identifier || "TSK"
  const identifier = `${prefix}-${seq}`

  const now = new Date().toISOString()

  const task: Record<string, unknown> = {
    projectId,
    identifier,
    title: title.trim(),
    description: description ?? null,
    status: status ?? "backlog",
    priority: priority ?? "none",
    assigneeId: assigneeId ?? null,
    assigneeName: assigneeName ?? null,
    assigneeAvatar: assigneeAvatar ?? null,
    labelIds: labelIds ?? [],
    cycleId: cycleId ?? null,
    dueDate: dueDate ?? null,
    estimate: estimate ?? null,
    parentId: parentId ?? null,
    starred: false,
    sortOrder: sortOrder ?? Date.now(),
    creatorId: req.user.id,
    creatorName: req.user.name,
    subscriberIds: [req.user.id],
    comments: [],
    activity: [
      { userId: req.user.id, userName: req.user.name, action: "created", timestamp: now },
    ],
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    cancelledAt: null,
    deletedAt: null,
  }

  const result = await tasksCollection().insertOne(task)
  const created = { ...task, _id: result.insertedId.toString() }

  const io = getIO()
  io.to(`project:${projectId}`).emit("task-created", created)
  io.to(`task-board:${projectId}`).emit("task-created", created)

  processEvent({
    type: "task-created",
    projectId,
    data: { task: created, project: { name: project.name, identifier: project.identifier } },
    userId: req.user.id,
    userName: req.user.name,
  }).catch((err) => console.error("[automation] task-created error:", err))

  if (task.priority === "urgent") {
    processEvent({
      type: "task-priority-urgent",
      projectId,
      data: { task: created, project: { name: project.name, identifier: project.identifier } },
      userId: req.user.id,
      userName: req.user.name,
    }).catch((err) => console.error("[automation] task-priority-urgent error:", err))
  }

  if (Array.isArray(labelIds) && labelIds.length > 0) {
    processEvent({
      type: "task-label-match",
      projectId,
      data: { task: created, project: { name: project.name, identifier: project.identifier } },
      userId: req.user.id,
      userName: req.user.name,
    }).catch((err) => console.error("[automation] task-label-match error:", err))
  }

  return ApiResponse.created(res, created)
}

export async function getTasks(req: Request, res: Response) {
  const projectId = req.query.projectId as string
  const status = req.query.status as string | undefined
  const cycleId = req.query.cycleId as string | undefined
  const assigneeId = req.query.assigneeId as string | undefined
  const priority = req.query.priority as string | undefined
  const labelId = req.query.labelId as string | undefined
  const parentId = req.query.parentId as string | undefined
  const search = req.query.search as string | undefined

  if (!projectId) throw ApiError.badRequest("projectId is required")
  await assertProjectMembership(projectId, req.user.id)

  const filter: Record<string, unknown> = { projectId, deletedAt: null }

  if (status) {
    filter.status = status.includes(",") ? { $in: status.split(",") } : status
  }
  if (cycleId) filter.cycleId = cycleId
  if (assigneeId) filter.assigneeId = assigneeId === "__me__" ? req.user.id : assigneeId
  if (priority) filter.priority = priority
  if (labelId) filter.labelIds = labelId
  if (parentId !== undefined) filter.parentId = parentId || null
  if (req.query.starred === "true") filter.starred = true

  if (search) {
    const safeSearch = escapeRegex(search)
    filter.$or = [
      { title: { $regex: safeSearch, $options: "i" } },
      { identifier: { $regex: safeSearch, $options: "i" } },
    ]
  }

  const tasks = await tasksCollection()
    .find(filter)
    .sort({ sortOrder: 1, createdAt: -1 })
    .limit(500)
    .toArray()

  const data = tasks.map((t) => ({ ...t, _id: t._id.toString() }))
  return ApiResponse.success(res, { data })
}

export async function getTask(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "task ID")

  const task = await tasksCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!task) throw ApiError.notFound("Task not found")
  await assertProjectMembership(task.projectId, req.user.id)

  return ApiResponse.success(res, { ...task, _id: task._id.toString() })
}

export async function updateTask(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "task ID")

  const task = await tasksCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!task) throw ApiError.notFound("Task not found")
  await assertProjectMembership(task.projectId, req.user.id)

  const allowedFields = [
    "title", "description", "status", "priority", "assigneeId",
    "assigneeName", "assigneeAvatar", "labelIds", "cycleId",
    "dueDate", "estimate", "parentId", "sortOrder", "starred",
  ]

  // Live descriptions sync through the collaboration log; `description` is a
  // derived snapshot. Only one at least as new as the stored one may replace it,
  // and outdated tabs (no descriptionSeq) are refused.
  const liveDescription = req.body.description !== undefined && !!task.descriptionCollab?.enabled
  const descriptionSeq = req.body.descriptionSeq
  if (liveDescription && (!Number.isSafeInteger(descriptionSeq) || descriptionSeq < 0)) {
    throw ApiError.conflict("This description now uses live editing. Refresh the page to keep editing.")
  }

  const now = new Date().toISOString()
  const updates: Record<string, unknown> = { updatedAt: now }
  const activityEntries: any[] = []

  for (const field of allowedFields) {
    if (field === "description" && liveDescription) continue
    if (req.body[field] !== undefined) {
      const oldVal = task[field]
      const newVal = req.body[field]
      updates[field] = newVal

      if (field === "sortOrder") continue

      let changed = false
      if (typeof oldVal === "object" && oldVal !== null || typeof newVal === "object" && newVal !== null) {
        changed = JSON.stringify(oldVal) !== JSON.stringify(newVal)
      } else {
        changed = oldVal !== newVal
      }

      if (changed) {
        activityEntries.push({
          userId: req.user.id,
          userName: req.user.name,
          action: "updated",
          field,
          from: field === "description" ? "(description)" : oldVal,
          to: field === "description" ? "(description)" : newVal,
          timestamp: now,
        })
      }
    }
  }

  if (updates.status === "done" && task.status !== "done") {
    updates.completedAt = now
  } else if (updates.status && updates.status !== "done") {
    updates.completedAt = null
  }

  if (updates.status === "cancelled" && task.status !== "cancelled") {
    updates.cancelledAt = now
  } else if (updates.status && updates.status !== "cancelled") {
    updates.cancelledAt = null
  }

  const updateOps: Record<string, any> = { $set: updates }
  if (activityEntries.length > 0) {
    updateOps.$push = { activity: { $each: activityEntries, $slice: -100 } }
  }

  await tasksCollection().updateOne({ _id: new ObjectId(id) }, updateOps)

  if (liveDescription) {
    const description = req.body.description
    const entry = {
      userId: req.user.id, userName: req.user.name, action: "updated", field: "description",
      from: "(description)", to: "(description)", timestamp: now,
    }
    const changed = JSON.stringify(task.description) !== JSON.stringify(description)
    const result = await tasksCollection().updateOne(
      {
        _id: new ObjectId(id),
        $or: [
          { "descriptionCollab.snapshotSeq": { $exists: false } },
          { "descriptionCollab.snapshotSeq": { $lte: descriptionSeq } },
        ],
      },
      {
        $set: { description, "descriptionCollab.snapshotSeq": descriptionSeq },
        ...(changed ? { $push: { activity: { $each: [entry], $slice: -100 } } } : {}),
      } as Document,
    )
    // An older snapshot than the stored one is simply not applied.
    if (result.matchedCount) {
      updates.description = description
      if (changed) activityEntries.push(entry)
    }
  }

  const updated = { ...task, ...updates, _id: id, activity: [...(task.activity ?? []), ...activityEntries] }

  const io = getIO()
  const taskUpdatePayload = { taskId: id, updates, updatedBy: req.user.id }
  io.to(`project:${task.projectId}`).emit("task-updated", taskUpdatePayload)
  io.to(`task-board:${task.projectId}`).emit("task-updated", taskUpdatePayload)

  const automationTaskData = { ...updated, _id: id }

  if (req.body.status !== undefined && req.body.status !== task.status) {
    processEvent({
      type: "task-status-changed",
      projectId: task.projectId,
      data: { task: automationTaskData, oldStatus: task.status, newStatus: req.body.status },
      userId: req.user.id,
      userName: req.user.name,
    }).catch((err) => console.error("[automation] task-status-changed error:", err))
  }

  if (req.body.assigneeId !== undefined && req.body.assigneeId !== task.assigneeId && req.body.assigneeId) {
    processEvent({
      type: "task-assigned",
      projectId: task.projectId,
      data: { task: automationTaskData },
      userId: req.user.id,
      userName: req.user.name,
    }).catch((err) => console.error("[automation] task-assigned error:", err))
  }

  if (req.body.priority === "urgent" && task.priority !== "urgent") {
    processEvent({
      type: "task-priority-urgent",
      projectId: task.projectId,
      data: { task: automationTaskData },
      userId: req.user.id,
      userName: req.user.name,
    }).catch((err) => console.error("[automation] task-priority-urgent error:", err))
  }

  if (req.body.labelIds !== undefined && JSON.stringify(req.body.labelIds) !== JSON.stringify(task.labelIds)) {
    processEvent({
      type: "task-label-match",
      projectId: task.projectId,
      data: { task: automationTaskData },
      userId: req.user.id,
      userName: req.user.name,
    }).catch((err) => console.error("[automation] task-label-match error:", err))
  }

  return ApiResponse.success(res, updated)
}

export async function deleteTask(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "task ID")

  const task = await tasksCollection().findOne({
    _id: new ObjectId(id),
    deletedAt: null,
  })

  if (!task) throw ApiError.notFound("Task not found")
  await assertProjectMembership(task.projectId, req.user.id)

  const now = new Date().toISOString()
  await tasksCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: { deletedAt: now } },
  )

  const io = getIO()
  const deletePayload = { taskId: id }
  io.to(`project:${task.projectId}`).emit("task-deleted", deletePayload)
  io.to(`task-board:${task.projectId}`).emit("task-deleted", deletePayload)

  return ApiResponse.success(res, { success: true })
}

export async function bulkUpdateTasks(req: Request, res: Response) {
  const { taskIds, updates: bulkUpdates } = req.body

  if (!Array.isArray(taskIds) || taskIds.length === 0) {
    throw ApiError.badRequest("taskIds array is required")
  }

  const allowedFields = [
    "status", "priority", "assigneeId", "assigneeName",
    "assigneeAvatar", "labelIds", "cycleId", "dueDate",
  ]

  const now = new Date().toISOString()
  const updates: Record<string, unknown> = { updatedAt: now }

  for (const field of allowedFields) {
    if (bulkUpdates[field] !== undefined) {
      updates[field] = bulkUpdates[field]
    }
  }

  if (updates.status === "done") updates.completedAt = now
  if (updates.status === "cancelled") updates.cancelledAt = now

  for (const id of taskIds) {
    if (!ObjectId.isValid(id)) {
      throw ApiError.badRequest(`Invalid task ID: ${id}`)
    }
  }
  const objectIds = taskIds.map((id: string) => new ObjectId(id))

  // Snapshot tasks BEFORE updating so we have correct old values for automation events
  const tasksBeforeUpdate = await tasksCollection()
    .find({ _id: { $in: objectIds }, deletedAt: null })
    .toArray()
  if (tasksBeforeUpdate.length === 0) {
    throw ApiError.notFound("No matching tasks found")
  }

  const projectIds = Array.from(new Set(tasksBeforeUpdate.map((t) => t.projectId)))
  if (projectIds.length !== 1) {
    throw ApiError.badRequest("All tasks must belong to the same project")
  }
  const projectId = projectIds[0]
  await assertProjectMembership(projectId, req.user.id)

  await tasksCollection().updateMany(
    { _id: { $in: objectIds }, deletedAt: null },
    { $set: updates },
  )

  if (projectId) {
    const io = getIO()
    const bulkPayload = { taskIds, updates, updatedBy: req.user.id }
    io.to(`project:${projectId}`).emit("tasks-bulk-updated", bulkPayload)
    io.to(`task-board:${projectId}`).emit("tasks-bulk-updated", bulkPayload)

    for (const oldTask of tasksBeforeUpdate) {
      const taskId = oldTask._id.toString()
      const taskData = { ...oldTask, ...updates, _id: taskId }

      if (bulkUpdates.status !== undefined && bulkUpdates.status !== oldTask.status) {
        processEvent({
          type: "task-status-changed",
          projectId,
          data: { task: taskData, oldStatus: oldTask.status, newStatus: bulkUpdates.status },
          userId: req.user.id,
          userName: req.user.name,
        }).catch((err) => console.error("[automation] bulk task-status-changed error:", err))
      }
      if (bulkUpdates.assigneeId !== undefined && bulkUpdates.assigneeId && bulkUpdates.assigneeId !== oldTask.assigneeId) {
        processEvent({
          type: "task-assigned",
          projectId,
          data: { task: taskData },
          userId: req.user.id,
          userName: req.user.name,
        }).catch((err) => console.error("[automation] bulk task-assigned error:", err))
      }
      if (bulkUpdates.priority === "urgent" && oldTask.priority !== "urgent") {
        processEvent({
          type: "task-priority-urgent",
          projectId,
          data: { task: taskData },
          userId: req.user.id,
          userName: req.user.name,
        }).catch((err) => console.error("[automation] bulk task-priority-urgent error:", err))
      }
      if (bulkUpdates.labelIds !== undefined && JSON.stringify(bulkUpdates.labelIds) !== JSON.stringify(oldTask.labelIds)) {
        processEvent({
          type: "task-label-match",
          projectId,
          data: { task: taskData },
          userId: req.user.id,
          userName: req.user.name,
        }).catch((err) => console.error("[automation] bulk task-label-match error:", err))
      }
    }
  }

  return ApiResponse.success(res, { success: true, updatedCount: taskIds.length })
}

// ─── Labels ─────────────────────────────────────────────────────────────────────

export async function createLabel(req: Request, res: Response) {
  const { projectId, name, color, description } = req.body

  if (!projectId || !name || !color) {
    throw ApiError.badRequest("projectId, name, and color are required")
  }
  await assertProjectMembership(projectId, req.user.id)

  const now = new Date().toISOString()
  const label = {
    projectId,
    name: name.trim(),
    color,
    description: description ?? "",
    createdAt: now,
    updatedAt: now,
  }

  const result = await labelsCollection().insertOne(label)
  const created = { ...label, _id: result.insertedId.toString() }

  const io = getIO()
  io.to(`project:${projectId}`).emit("label-created", created)
  io.to(`task-board:${projectId}`).emit("label-created", created)

  return ApiResponse.created(res, created)
}

export async function getLabels(req: Request, res: Response) {
  const projectId = req.query.projectId as string
  if (!projectId) throw ApiError.badRequest("projectId is required")
  await assertProjectMembership(projectId, req.user.id)

  const labels = await labelsCollection()
    .find({ projectId })
    .sort({ name: 1 })
    .toArray()

  const data = labels.map((l) => ({ ...l, _id: l._id.toString() }))
  return ApiResponse.success(res, { data })
}

export async function updateLabel(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "label ID")

  const { name, color, description } = req.body
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() }

  if (name !== undefined) updates.name = name.trim()
  if (color !== undefined) updates.color = color
  if (description !== undefined) updates.description = description

  const existing = await labelsCollection().findOne({ _id: new ObjectId(id) })
  if (!existing) throw ApiError.notFound("Label not found")
  await assertProjectMembership(existing.projectId, req.user.id)
  await labelsCollection().updateOne({ _id: new ObjectId(id) }, { $set: updates })

  const label = await labelsCollection().findOne({ _id: new ObjectId(id) })
  if (label) {
    const io = getIO()
    const labelPayload = { ...label, _id: id }
    io.to(`project:${label.projectId}`).emit("label-updated", labelPayload)
    io.to(`task-board:${label.projectId}`).emit("label-updated", labelPayload)
  }

  return ApiResponse.success(res, { success: true })
}

export async function deleteLabel(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "label ID")

  const label = await labelsCollection().findOne({ _id: new ObjectId(id) })
  if (!label) throw ApiError.notFound("Label not found")
  await assertProjectMembership(label.projectId, req.user.id)

  await labelsCollection().deleteOne({ _id: new ObjectId(id) })

  await tasksCollection().updateMany(
    { labelIds: id },
    { $pull: { labelIds: id } as any },
  )

  const io = getIO()
  const deleteLabelPayload = { labelId: id }
  io.to(`project:${label.projectId}`).emit("label-deleted", deleteLabelPayload)
  io.to(`task-board:${label.projectId}`).emit("label-deleted", deleteLabelPayload)

  return ApiResponse.success(res, { success: true })
}

// ─── Cycles ─────────────────────────────────────────────────────────────────────

export async function createCycle(req: Request, res: Response) {
  const { projectId, name, description, startDate, endDate } = req.body

  if (!projectId || !name) {
    throw ApiError.badRequest("projectId and name are required")
  }
  await assertProjectMembership(projectId, req.user.id)

  const now = new Date().toISOString()
  const cycle = {
    projectId,
    name: name.trim(),
    description: description ?? "",
    startDate: startDate ?? null,
    endDate: endDate ?? null,
    status: "active" as const,
    createdAt: now,
    updatedAt: now,
  }

  const result = await cyclesCollection().insertOne(cycle)
  const created = { ...cycle, _id: result.insertedId.toString() }

  const io = getIO()
  io.to(`project:${projectId}`).emit("cycle-created", created)
  io.to(`task-board:${projectId}`).emit("cycle-created", created)

  return ApiResponse.created(res, created)
}

export async function getCycles(req: Request, res: Response) {
  const projectId = req.query.projectId as string
  if (!projectId) throw ApiError.badRequest("projectId is required")
  await assertProjectMembership(projectId, req.user.id)

  const cycles = await cyclesCollection()
    .find({ projectId })
    .sort({ createdAt: -1 })
    .toArray()

  const data = cycles.map((c) => ({ ...c, _id: c._id.toString() }))
  return ApiResponse.success(res, { data })
}

export async function updateCycle(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "cycle ID")

  const { name, description, startDate, endDate, status } = req.body
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() }

  if (name !== undefined) updates.name = name.trim()
  if (description !== undefined) updates.description = description
  if (startDate !== undefined) updates.startDate = startDate
  if (endDate !== undefined) updates.endDate = endDate
  if (status !== undefined) updates.status = status

  const existing = await cyclesCollection().findOne({ _id: new ObjectId(id) })
  if (!existing) throw ApiError.notFound("Cycle not found")
  await assertProjectMembership(existing.projectId, req.user.id)
  await cyclesCollection().updateOne({ _id: new ObjectId(id) }, { $set: updates })

  const cycle = await cyclesCollection().findOne({ _id: new ObjectId(id) })
  if (cycle) {
    const io = getIO()
    const cyclePayload = { ...cycle, _id: id }
    io.to(`project:${cycle.projectId}`).emit("cycle-updated", cyclePayload)
    io.to(`task-board:${cycle.projectId}`).emit("cycle-updated", cyclePayload)
  }

  return ApiResponse.success(res, { success: true })
}

export async function deleteCycle(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "cycle ID")

  const cycle = await cyclesCollection().findOne({ _id: new ObjectId(id) })
  if (!cycle) throw ApiError.notFound("Cycle not found")
  await assertProjectMembership(cycle.projectId, req.user.id)

  await cyclesCollection().deleteOne({ _id: new ObjectId(id) })

  await tasksCollection().updateMany(
    { cycleId: id },
    { $set: { cycleId: null } },
  )

  const io = getIO()
  const deleteCyclePayload = { cycleId: id }
  io.to(`project:${cycle.projectId}`).emit("cycle-deleted", deleteCyclePayload)
  io.to(`task-board:${cycle.projectId}`).emit("cycle-deleted", deleteCyclePayload)

  return ApiResponse.success(res, { success: true })
}
