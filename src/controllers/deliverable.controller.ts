import type { Request, Response } from "express"
import { randomUUID } from "node:crypto"
import { ObjectId } from "mongodb"
import { getDB } from "../config/db.js"
import { publishDeliveryResult } from "../commands/deliveryEffects.js"
import { assertActiveProject } from "../middleware/projectAccess.js"
import { validateObjectId } from "../middleware/validate.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { executeDeliveryCommand, type Delivery } from "../commands/delivery.js"

export async function listDeliverables(req: Request, res: Response) {
  await assertActiveProject(req.params.id, req.user.id)
  const data = await getDB().collection<Delivery>("deliverables").find({ projectId: req.params.id }).sort({ updatedAt: -1 }).limit(500).toArray()
  return ApiResponse.success(res, { data: data.map(item => ({ ...item, _id: item._id.toString() })) })
}

export async function createDeliverable(req: Request, res: Response) {
  const { title, description, dueDate, operationId = randomUUID() } = req.body
  const result = await executeDeliveryCommand({ type: "delivery.create", projectId: req.params.id, operationId, title, description, dueDate }, req.user)
  publishDeliveryResult(result)
  return ApiResponse.created(res, result.delivery)
}

export async function updateDeliverable(req: Request, res: Response) {
  const { status, note, operationId = randomUUID() } = req.body
  let revision = req.body.revision
  // Legacy clients omit revision; new clients and every MCP action send the
  // version they reviewed. The service still performs a conditional write.
  if (revision === undefined) {
    await assertActiveProject(req.params.id, req.user.id, true)
    validateObjectId(req.params.deliverableId, "deliverable ID")
    const current = await getDB().collection("deliverables").findOne({ _id: new ObjectId(req.params.deliverableId), projectId: req.params.id })
    if (!current) throw ApiError.notFound("Deliverable not found")
    revision = current.revision
  }
  const result = await executeDeliveryCommand({ type: "delivery.transition", projectId: req.params.id, id: req.params.deliverableId, operationId, revision, status, note }, req.user)
  publishDeliveryResult(result)
  return ApiResponse.success(res, result.delivery)
}
