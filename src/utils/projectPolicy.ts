import { ApiError } from "./apiError.js"

export const MAX_PROJECT_SEATS = 100
export const INVITABLE_ROLES = ["admin", "member", "viewer", "client"] as const

export function validateSeatLimit(value: unknown, occupied = 1): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < occupied || value > MAX_PROJECT_SEATS) {
    throw ApiError.badRequest(`Seat limit must be an integer from ${occupied} to ${MAX_PROJECT_SEATS}; the owner uses one seat`)
  }
  return value
}

export function validateAccessExpiry(value: unknown, now = Date.now()): string {
  if (typeof value !== "string" || !value.trim() || !Number.isFinite(Date.parse(value)) || Date.parse(value) <= now) {
    throw ApiError.badRequest("Project access expiry must be a valid future date")
  }
  return new Date(value).toISOString()
}

export function assertInvitableRole(value: unknown): asserts value is typeof INVITABLE_ROLES[number] {
  if (typeof value !== "string" || !INVITABLE_ROLES.some((role) => role === value)) {
    throw ApiError.badRequest("Invitation role must be admin, member, viewer, or client")
  }
}

export function getProjectReadOnlyReason(project: { status?: string; accessExpiresAt?: unknown }, now = Date.now()): string | null {
  if (project.status !== "active") return "Project is read-only while inactive"
  if (project.accessExpiresAt === undefined || project.accessExpiresAt === null) return null // Legacy project: no implicit migration.
  const expiry = typeof project.accessExpiresAt === "string" ? Date.parse(project.accessExpiresAt) : NaN
  return !Number.isFinite(expiry) || expiry <= now ? "Project access has expired or has an invalid expiry" : null
}

export function assertProjectWritable(project: { status?: string; accessExpiresAt?: unknown }) {
  const reason = getProjectReadOnlyReason(project)
  if (reason) throw ApiError.forbidden(reason)
}

/** Single-document MongoDB predicate: concurrent accepts cannot consume the last seat twice. */
export function availableSeatFilter(userId: string, now: string) {
  return {
    deletedAt: null,
    status: "active",
    "members.userId": { $ne: userId },
    $and: [
      { $or: [{ accessExpiresAt: null }, { accessExpiresAt: { $gt: now } }] },
      { $expr: { $lt: [{ $size: "$members" }, { $ifNull: ["$seatLimit", 2147483647] }] } },
    ],
  }
}