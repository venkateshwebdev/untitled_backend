import { ApiError } from "./apiError.js"

export type DeliveryStatus = "planned" | "submitted" | "approved" | "changes_requested"

export function assertDeliveryTransition(
  delivery: { status: DeliveryStatus; createdBy: string; submittedBy?: string },
  next: unknown,
  userId: string,
  role: string,
  note: string,
) {
  if (next === "submitted") {
    if (!["owner", "admin", "member"].includes(role) || delivery.createdBy !== userId) {
      throw ApiError.forbidden("Only the deliverable creator can submit work")
    }
    if (!["planned", "changes_requested"].includes(delivery.status)) throw ApiError.conflict("Only planned work or requested revisions can be submitted")
    return
  }
  if (next !== "approved" && next !== "changes_requested") throw ApiError.badRequest("Invalid delivery status")
  if (!["owner", "client"].includes(role)) throw ApiError.forbidden("Only owners and clients can review deliverables")
  if (delivery.status !== "submitted") throw ApiError.conflict("Only submitted work can be reviewed")
  if (next === "approved" && delivery.submittedBy === userId) throw ApiError.forbidden("You cannot approve your own submission")
  if (next === "changes_requested" && !note.trim()) throw ApiError.badRequest("Explain the changes needed so the creator can act on them")
}