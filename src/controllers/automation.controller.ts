import { Request, Response } from "express"
import { ObjectId } from "mongodb"
import { projectsCollection } from "../config/db.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { validateObjectId } from "../middleware/validate.js"
import {
  automationsCollection,
  VALID_TRIGGER_TYPES,
  VALID_ACTION_TYPES,
} from "../automation/engine.js"

// ─── Create Automation ───────────────────────────────────────────────────────

export async function createAutomation(req: Request, res: Response) {
  const { projectId, name, description, trigger, actions } = req.body

  if (!projectId || !name?.trim() || !trigger || !actions?.length) {
    throw ApiError.badRequest("projectId, name, trigger, and actions are required")
  }

  validateObjectId(projectId, "project ID")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(projectId),
    deletedAt: null,
    "members.userId": req.user.id,
  })
  if (!project) throw ApiError.notFound("Project not found or no access")

  if (!trigger.type || !VALID_TRIGGER_TYPES.includes(trigger.type)) {
    throw ApiError.badRequest(`Invalid trigger type: ${trigger.type}`)
  }

  for (const action of actions) {
    if (!action.type || !VALID_ACTION_TYPES.includes(action.type)) {
      throw ApiError.badRequest(`Invalid action type: ${action.type}`)
    }
  }

  // Prevent duplicate automations: if an automation with the same name, trigger
  // type, and creator exists in this project (created within the last 10s),
  // return the existing one instead of creating a duplicate.
  const trimmedName = name.trim()
  const recentDuplicate = await automationsCollection().findOne({
    projectId,
    name: trimmedName,
    "trigger.type": trigger.type,
    createdBy: req.user.id,
    createdAt: { $gte: new Date(Date.now() - 10000).toISOString() },
  })

  if (recentDuplicate) {
    return ApiResponse.success(res, { ...recentDuplicate, _id: recentDuplicate._id.toString() })
  }

  const now = new Date().toISOString()

  const automation = {
    projectId,
    name: trimmedName,
    description: description?.trim() ?? null,
    enabled: true,
    trigger: {
      type: trigger.type,
      config: trigger.config ?? {},
    },
    actions: actions.map((a: any) => ({
      type: a.type,
      config: a.config ?? {},
    })),
    createdBy: req.user.id,
    createdByName: req.user.name,
    createdAt: now,
    updatedAt: now,
    lastTriggeredAt: null,
    triggerCount: 0,
  }

  const result = await automationsCollection().insertOne(automation)
  return ApiResponse.created(res, { ...automation, _id: result.insertedId.toString() })
}

// ─── List Automations ────────────────────────────────────────────────────────

export async function listAutomations(req: Request, res: Response) {
  const projectId = req.query.projectId as string
  if (!projectId) throw ApiError.badRequest("projectId is required")

  validateObjectId(projectId, "project ID")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(projectId),
    deletedAt: null,
    "members.userId": req.user.id,
  })
  if (!project) throw ApiError.notFound("Project not found or no access")

  const automations = await automationsCollection()
    .find({ projectId })
    .sort({ createdAt: -1 })
    .toArray()

  const data = automations.map((a) => ({ ...a, _id: a._id.toString() }))
  return ApiResponse.success(res, { data })
}

// ─── Get Automation ──────────────────────────────────────────────────────────

export async function getAutomation(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "automation ID")

  const automation = await automationsCollection().findOne({
    _id: new ObjectId(id),
  })
  if (!automation) throw ApiError.notFound("Automation not found")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(automation.projectId),
    deletedAt: null,
    "members.userId": req.user.id,
  })
  if (!project) throw ApiError.forbidden("No access to this automation's project")

  return ApiResponse.success(res, { ...automation, _id: automation._id.toString() })
}

// ─── Update Automation ───────────────────────────────────────────────────────

export async function updateAutomation(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "automation ID")

  const automation = await automationsCollection().findOne({
    _id: new ObjectId(id),
  })
  if (!automation) throw ApiError.notFound("Automation not found")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(automation.projectId),
    deletedAt: null,
    "members.userId": req.user.id,
  })
  if (!project) throw ApiError.forbidden("No access to this automation's project")

  const { name, description, trigger, actions } = req.body
  const now = new Date().toISOString()
  const updates: Record<string, unknown> = { updatedAt: now }

  if (name !== undefined) updates.name = name.trim()
  if (description !== undefined) updates.description = description?.trim() ?? null

  if (trigger !== undefined) {
    if (!trigger.type || !VALID_TRIGGER_TYPES.includes(trigger.type)) {
      throw ApiError.badRequest(`Invalid trigger type: ${trigger.type}`)
    }
    updates.trigger = { type: trigger.type, config: trigger.config ?? {} }
  }

  if (actions !== undefined) {
    if (!Array.isArray(actions) || actions.length === 0) {
      throw ApiError.badRequest("actions must be a non-empty array")
    }
    for (const action of actions) {
      if (!action.type || !VALID_ACTION_TYPES.includes(action.type)) {
        throw ApiError.badRequest(`Invalid action type: ${action.type}`)
      }
    }
    updates.actions = actions.map((a: any) => ({
      type: a.type,
      config: a.config ?? {},
    }))
  }

  await automationsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: updates },
  )

  const updated = await automationsCollection().findOne({ _id: new ObjectId(id) })
  return ApiResponse.success(res, { ...updated, _id: id })
}

// ─── Toggle Automation ───────────────────────────────────────────────────────

export async function toggleAutomation(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "automation ID")

  const automation = await automationsCollection().findOne({
    _id: new ObjectId(id),
  })
  if (!automation) throw ApiError.notFound("Automation not found")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(automation.projectId),
    deletedAt: null,
    "members.userId": req.user.id,
  })
  if (!project) throw ApiError.forbidden("No access to this automation's project")

  const now = new Date().toISOString()
  const requestedEnabled = req.body?.enabled
  const newEnabled =
    typeof requestedEnabled === "boolean"
      ? requestedEnabled
      : !automation.enabled

  await automationsCollection().updateOne(
    { _id: new ObjectId(id) },
    { $set: { enabled: newEnabled, updatedAt: now } },
  )

  return ApiResponse.success(res, { enabled: newEnabled })
}

// ─── Delete Automation ───────────────────────────────────────────────────────

export async function deleteAutomation(req: Request, res: Response) {
  const { id } = req.params
  validateObjectId(id, "automation ID")

  const automation = await automationsCollection().findOne({
    _id: new ObjectId(id),
  })
  if (!automation) throw ApiError.notFound("Automation not found")

  const project = await projectsCollection().findOne({
    _id: new ObjectId(automation.projectId),
    deletedAt: null,
    "members.userId": req.user.id,
  })
  if (!project) throw ApiError.forbidden("No access to this automation's project")

  await automationsCollection().deleteOne({ _id: new ObjectId(id) })

  return ApiResponse.success(res, { success: true })
}
