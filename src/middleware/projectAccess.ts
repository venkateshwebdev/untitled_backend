import type { Request, Response, NextFunction } from "express"
import { ObjectId, type Document, type ClientSession } from "mongodb"
import { getDB } from "../config/db.js"
import { ApiError } from "../utils/apiError.js"
import { assertProjectWritable } from "../utils/projectPolicy.js"

interface ProjectAccessRecord extends Document {
  status?: string
  accessExpiresAt?: unknown
  members?: { userId: string; role: string; name?: string; email?: string; avatar?: string | null }[]
}

export function isResourceId(value: unknown): value is string {
  return typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value)
}

// This module depends on db and pure policy only, never socket or controllers.
// Reads intentionally remain available after completion/expiry for handover.
export async function assertActiveProject(projectId: string, userId?: string, write = false, session?: ClientSession) {
  if (!isResourceId(projectId)) throw ApiError.badRequest("Invalid project ID")
  const project = await getDB().collection<ProjectAccessRecord>("projects").findOne({
    _id: new ObjectId(projectId), deletedAt: null,
  }, { session })
  if (!project) throw ApiError.notFound("Project not found")
  if (userId !== undefined && !project.members?.some((member: { userId: string }) => member.userId === userId)) {
    throw ApiError.forbidden("No access to this project")
  }
  if (write) {
    assertProjectWritable(project)
    if (userId !== undefined) assertProjectRole(project, userId)
  }
  return project
}

export function assertProjectRole(
  project: { members?: { userId: string; role: string }[] }, userId: string, resource?: string,
) {
  const role = project.members?.find((member) => member.userId === userId)?.role
  if (!role || !["owner", "admin", "member", "client"].includes(role)) {
    throw ApiError.forbidden("Your project role does not permit writes")
  }
  if (role === "client" && resource && !["messages", "conversations", "documents", "deliverables", "event-responses"].includes(resource)) {
    throw ApiError.forbidden("Clients cannot modify this project resource")
  }
}

async function resourceProject(collection: string, id: unknown): Promise<string> {
  if (!isResourceId(id)) throw ApiError.badRequest("Invalid resource ID")
  const resource = await getDB().collection(collection).findOne({ _id: new ObjectId(id), deletedAt: null })
  if (!resource) throw ApiError.notFound("Resource not found")
  if (!isResourceId(resource.projectId)) throw ApiError.forbidden("Resource has no project")
  return resource.projectId
}

// Nested project routes name their own resource so client permissions stay explicit.
function projectSubresource(segments: string[]): string {
  const nested = segments[2]?.toLowerCase()
  if (nested === "deliverables") return "deliverables"
  if (nested === "events") return segments[4]?.toLowerCase() === "rsvp" ? "event-responses" : "events"
  return "projects"
}

async function authorizeRequest(req: Request) {
  // Decode exactly once, as Express does for route parameters. Case-insensitive
  // matching also mirrors Express's default routing (including static routes).
  let segments: string[]
  try {
    segments = req.path.split("/").slice(1).map(decodeURIComponent)
  } catch {
    throw ApiError.badRequest("Invalid URL encoding")
  }
  const resource = segments[0]?.toLowerCase()
  const id = segments[1]
  const route = id?.toLowerCase()
  const write = !["GET", "HEAD", "OPTIONS"].includes(req.method)
  // Structured document commands authorize the path resource and project in
  // their domain transaction. This also permits authorized receipt replay for
  // a soft-deleted document or an expired project, just as the MCP port does.
  if (resource === "documents" && segments.length === 3 && segments[2]?.toLowerCase() === "commands" && req.method === "POST") return
  if (resource === "invitations") return // Controller owns invite acceptance and lifecycle.
  if (resource === "projects" && isResourceId(id) && !segments.slice(2).some(Boolean) &&
      ["PATCH", "DELETE"].includes(req.method)) return // Owner-only lifecycle controller.
  // Member removal authorizes per role in its controller: viewers and clients may
  // leave, and offboarding must work on read-only projects.
  if (resource === "projects" && isResourceId(id) && segments[2]?.toLowerCase() === "members") return

  const check = async (projectId: string) => {
    const project = await assertActiveProject(projectId, req.user.id, write)
    if (write) assertProjectRole(project, req.user.id, resource === "projects" ? projectSubresource(segments) : resource)
  }

  // Bulk updates do not carry a trustworthy projectId. Validate all IDs before
  // the controller's existing same-project check and updateMany can run.
  if (resource === "tasks" && route === "bulk-update") {
    const ids: unknown = req.body?.taskIds
    if (!Array.isArray(ids) || !ids.length || !ids.every(isResourceId)) {
      throw ApiError.badRequest("Valid taskIds are required")
    }
    const uniqueIds = [...new Set(ids.map((value) => value.toLowerCase()))]
    const tasks = await getDB().collection("tasks").find({
      _id: { $in: uniqueIds.map((value) => new ObjectId(value)) }, deletedAt: null,
    }).toArray()
    if (tasks.length !== uniqueIds.length) throw ApiError.notFound("Task not found")
    const projectIds = [...new Set(tasks.map((task) => task.projectId as string))]
    for (const projectId of projectIds) await check(projectId)
    if (projectIds.length !== 1) throw ApiError.badRequest("All tasks must belong to the same project")
    return
  }

  // A path resource always wins over body/query projectId; never fall back when
  // that resource is missing or invalid.
  if (resource === "projects" && id) return check(id)
  if (resource === "tasks" && ["labels", "cycles"].includes(route)) {
    if (segments[2]) return check(await resourceProject(route === "labels" ? "task_labels" : "task_cycles", segments[2]))
  } else if (["channels", "messages", "conversations", "documents", "tasks", "automations"].includes(resource) && id &&
      !(resource === "messages" && ["mark-read", "unread-counts"].includes(route))) {
    return check(await resourceProject(resource, id))
  }

  // Message list/send/read-receipt endpoints address their resource indirectly.
  if (resource === "messages" && route !== "unread-counts") {
    const input = write ? req.body : req.query
    const targets: [string, unknown][] = [
      ["channels", input?.channelId], ["conversations", input?.conversationId], ["messages", input?.threadId],
    ]
    if (route === "mark-read" && ["channel", "conversation"].includes(input?.targetType)) {
      targets.push([input.targetType === "channel" ? "channels" : "conversations", input.targetId])
    }
    for (const [collection, targetId] of targets) {
      if (targetId !== undefined && targetId !== null) await check(await resourceProject(collection, targetId))
    }
  }

  // Check both supplied IDs if present; neither can mask a denied project.
  for (const projectId of [req.body?.projectId, req.query.projectId]) {
    if (projectId !== undefined) await check(projectId)
  }
  // Collection endpoints without a project ID are validated by their controller.
}

export function projectAccess(req: Request, _res: Response, next: NextFunction) {
  authorizeRequest(req).then(() => next(), next)
}
