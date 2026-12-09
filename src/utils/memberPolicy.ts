import { ApiError } from "./apiError.js"

export type ProjectRole = "owner" | "admin" | "member" | "viewer" | "client"
export interface MemberRecord {
  userId: string
  role: ProjectRole
  name?: string
  email?: string
  avatar?: string | null
  joinedAt?: string
}

/** Roles that can receive another person's files; never a client or viewer. */
export const RECIPIENT_ROLES: readonly ProjectRole[] = ["owner", "admin", "member"]
export const CLOSED_TASK_STATUSES = ["done", "cancelled"] as const

/**
 * Owner removes anyone but themselves; admins remove members, viewers and clients;
 * anyone except the owner may leave.
 */
export function assertCanRemove(actor: MemberRecord | undefined, target: MemberRecord | undefined) {
  if (!actor) throw ApiError.forbidden("No access to this project")
  if (!target) throw ApiError.notFound("This person is not a member of the project")
  if (target.role === "owner") {
    throw ApiError.badRequest("The owner cannot be removed. Transfer ownership first.")
  }
  if (actor.userId === target.userId) return
  if (actor.role === "owner") return
  if (actor.role === "admin" && ["member", "viewer", "client"].includes(target.role)) return
  throw ApiError.forbidden(
    actor.role === "admin" ? "Admins can't remove other admins" : "Only owners and admins can remove members",
  )
}

export interface RemovalOptions {
  operationId: string
  transferTo: string
  openTasks: "reassign" | "unassign"
  cancelInvitations: boolean
}

export function parseRemovalOptions(body: unknown): RemovalOptions {
  const input = (body ?? {}) as Record<string, unknown>
  const { operationId, transferTo, openTasks, cancelInvitations } = input
  if (typeof operationId !== "string" || !/^[0-9a-f-]{36}$/.test(operationId)) {
    throw ApiError.badRequest("operationId must be a UUID")
  }
  if (typeof transferTo !== "string" || !transferTo) throw ApiError.badRequest("Choose who receives their files")
  if (openTasks !== "reassign" && openTasks !== "unassign") {
    throw ApiError.badRequest("openTasks must be reassign or unassign")
  }
  if (typeof cancelInvitations !== "boolean") throw ApiError.badRequest("cancelInvitations must be true or false")
  return { operationId, transferTo, openTasks, cancelInvitations }
}

export function assertRecipient(recipient: MemberRecord | undefined, removedUserId: string) {
  if (!recipient || recipient.userId === removedUserId) {
    throw ApiError.badRequest("Files must go to someone who stays in the project")
  }
  if (!RECIPIENT_ROLES.includes(recipient.role)) {
    throw ApiError.badRequest("Files can only go to an owner, admin or member, not a client or viewer")
  }
}
