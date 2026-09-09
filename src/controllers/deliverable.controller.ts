import type { Request, Response } from "express"
import { ObjectId } from "mongodb"
import { getDB } from "../config/db.js"
import { getIO } from "../config/socket.js"
import { assertActiveProject } from "../middleware/projectAccess.js"
import { validateObjectId } from "../middleware/validate.js"
import { ApiError } from "../utils/apiError.js"
import { ApiResponse } from "../utils/apiResponse.js"
import { assertDeliveryTransition, type DeliveryStatus } from "../utils/deliveryPolicy.js"

interface Delivery {
  projectId: string
  title: string
  description: string
  dueDate: string | null
  status: DeliveryStatus
  createdBy: string
  createdByName: string
  submittedBy?: string
  history: { action: string; userId: string; userName: string; note: string; createdAt: string }[]
  revision: number
  createdAt: string
  updatedAt: string
}

const collection = () => getDB().collection<Delivery>("deliverables")

export async function listDeliverables(req: Request, res: Response) {
  await assertActiveProject(req.params.id, req.user.id)
  const data = await collection().find({ projectId: req.params.id }).sort({ updatedAt: -1 }).limit(500).toArray()
  return ApiResponse.success(res, { data: data.map((item) => ({ ...item, _id: item._id.toString() })) })
}

export async function createDeliverable(req: Request, res: Response) {
  const project = await assertActiveProject(req.params.id, req.user.id, true)
  const role = project.members?.find((member) => member.userId === req.user.id)?.role
  if (!role || !["owner", "admin", "member"].includes(role)) throw ApiError.forbidden("Only the project team can create deliverables")
  const { title, description = "", dueDate } = req.body
  if (typeof title !== "string" || !title.trim() || title.length > 160) throw ApiError.badRequest("Title must be 1–160 characters")
  if (typeof description !== "string" || description.length > 10000) throw ApiError.badRequest("Description must be at most 10,000 characters")
  if (dueDate !== undefined && (typeof dueDate !== "string" || !Number.isFinite(Date.parse(dueDate)))) throw ApiError.badRequest("Invalid due date")
  const now = new Date().toISOString()
  const item: Delivery = {
    projectId: req.params.id, title: title.trim(), description: description.trim(),
    dueDate: dueDate ? new Date(dueDate).toISOString() : null,
    status: "planned", createdBy: req.user.id, createdByName: req.user.name,
    history: [{ action: "created", userId: req.user.id, userName: req.user.name, note: "", createdAt: now }],
    revision: 1, createdAt: now, updatedAt: now,
  }
  const result = await collection().insertOne(item)
  const payload = { ...item, _id: result.insertedId.toString() }
  getIO().to(`project:${item.projectId}`).emit("deliverable-updated", payload)
  return ApiResponse.created(res, payload)
}

export async function updateDeliverable(req: Request, res: Response) {
  const project = await assertActiveProject(req.params.id, req.user.id, true)
  validateObjectId(req.params.deliverableId, "deliverable ID")
  const item = await collection().findOne({ _id: new ObjectId(req.params.deliverableId), projectId: req.params.id })
  if (!item) throw ApiError.notFound("Deliverable not found")
  const { status, note = "" } = req.body
  if (typeof note !== "string" || note.length > 4000) throw ApiError.badRequest("Review note must be at most 4,000 characters")
  const role = project.members?.find((member) => member.userId === req.user.id)?.role ?? "viewer"
  assertDeliveryTransition(item, status, req.user.id, role, note)
  const now = new Date().toISOString()
  const updated = await collection().findOneAndUpdate(
    { _id: item._id, projectId: req.params.id, revision: item.revision, status: item.status },
    {
      $set: { status, updatedAt: now, ...(status === "submitted" ? { submittedBy: req.user.id } : {}) },
      $inc: { revision: 1 },
      $push: { history: { action: status, userId: req.user.id, userName: req.user.name, note: note.trim(), createdAt: now } },
    },
    { returnDocument: "after" },
  )
  if (!updated) throw ApiError.conflict("This deliverable changed while you were reviewing it. Refresh and review the latest version")
  const payload = { ...updated, _id: updated._id.toString() }
  getIO().to(`project:${req.params.id}`).emit("deliverable-updated", payload)
  return ApiResponse.success(res, payload)
}