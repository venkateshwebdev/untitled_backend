import { Server as HttpServer } from "http"
import { Server, Socket } from "socket.io"
import { ObjectId } from "mongodb"
import { getDB } from "./db.js"
import { allowInsecureDevAuth, verifySocketToken } from "../middleware/auth.js"
import { assertActiveProject, assertProjectRole, isResourceId } from "../middleware/projectAccess.js"
import { ApiError } from "../utils/apiError.js"
import { assertDocumentAccess } from "../utils/documentAccess.js"
import { requestMeetingAdmission, joinedMeeting, leftMeeting, leaveAllMeetings, registerMeetingHandlers, sameMeetingGroup, sharingAllowed } from "../halo/meetings.js"
import { registerCollabHandlers } from "../collab/socketHandlers.js"

let io: Server

const onlineUsers = new Map<string, Set<string>>()

async function isProjectMember(projectId: string, userId: string): Promise<boolean> {
  if (!isResourceId(projectId)) return false
  const project = await getDB().collection("projects").findOne({
    _id: new ObjectId(projectId),
    deletedAt: null,
    "members.userId": userId,
  })
  return !!project
}

async function canAccessChannel(channelId: string, userId: string): Promise<boolean> {
  if (!isResourceId(channelId)) return false
  const channel = await getDB().collection("channels").findOne({
    _id: new ObjectId(channelId),
    isArchived: false,
  })
  if (!channel) return false
  if (!(await isProjectMember(channel.projectId, userId))) return false
  if (channel.type === "private" && !channel.members?.includes(userId)) return false
  return true
}

async function canAccessConversation(conversationId: string, userId: string): Promise<boolean> {
  if (!isResourceId(conversationId)) return false
  const conversation = await getDB().collection("conversations").findOne({
    _id: new ObjectId(conversationId),
    "participants.userId": userId,
  })
  if (!conversation) return false
  return isProjectMember(conversation.projectId, userId)
}

async function canAccessThread(threadId: string, userId: string): Promise<boolean> {
  if (!isResourceId(threadId)) return false
  const message = await getDB().collection("messages").findOne({
    _id: new ObjectId(threadId),
    deletedAt: null,
  })
  if (!message) return false
  if (!(await isProjectMember(message.projectId, userId))) return false
  if (message.channelId) return canAccessChannel(message.channelId, userId)
  if (message.conversationId) return canAccessConversation(message.conversationId, userId)
  return false
}

function validDocumentPayload(data: unknown): data is { docType: string; docId: string } {
  if (!data || typeof data !== "object") return false
  const { docType, docId } = data as Record<string, unknown>
  return typeof docType === "string" && ["notebook", "design", "workflow"].includes(docType) && isResourceId(docId)
}

function parseHaloRoom(roomId: unknown) {
  if (typeof roomId !== "string") return null
  const match = /^halo-(channel|conversation):([a-fA-F0-9]{24})$/.exec(roomId)
  if (!match) return null
  const id = match[2].toLowerCase()
  return { kind: match[1], id, roomId: `halo-${match[1]}:${id}` }
}

async function assertHaloAccess(roomId: unknown, userId: string): Promise<string> {
  const room = parseHaloRoom(roomId)
  if (!room) throw ApiError.badRequest("Invalid Halo room")
  const resource = await getDB().collection(room.kind === "channel" ? "channels" : "conversations").findOne({
    _id: new ObjectId(room.id), deletedAt: null,
    ...(room.kind === "channel" ? { isArchived: false } : {}),
  })
  if (!resource) throw ApiError.notFound("Halo resource not found")
  const allowed = room.kind === "channel"
    ? resource.type !== "private" || resource.members?.includes(userId)
    : resource.participants?.some((participant: { userId: string }) => participant.userId === userId)
  if (!allowed) throw ApiError.forbidden("No access to this Halo room")
  await assertActiveProject(resource.projectId, userId, true)
  return room.roomId
}

async function canAccessHalo(roomId: string, userId: string): Promise<boolean> {
  try {
    await assertHaloAccess(roomId, userId)
    return true
  } catch (err) {
    if (err instanceof ApiError) return false
    throw err
  }
}

async function haloSignalTargets(socket: Socket, userId: string, targetId: unknown, roomId: unknown): Promise<string[]> {
  if (typeof targetId !== "string" || !targetId.trim() || targetId === userId) return []
  const targets = new Set<string>()
  for (const room of socket.rooms) {
    if (room !== roomId || !parseHaloRoom(room) || !sameMeetingGroup(room, userId, targetId)) continue
    await assertHaloAccess(room, userId)
    if (!(await canAccessHalo(room, targetId))) continue
    const peers = io.sockets.adapter.rooms.get(room)
    // Do not fan signaling out to the user's other tabs/calls outside this room.
    if (socket.rooms.has(room) && peers) {
      for (const id of peers) {
        if (io.sockets.sockets.get(id)?.data.userId === targetId) targets.add(id)
      }
    }
  }
  return [...targets]
}

const haloInvitees = new Map<string, Set<string>>()
async function notifyHaloEnded(roomId: string) {
  const invitees = haloInvitees.get(roomId)
  haloInvitees.delete(roomId)
  for (const id of invitees ?? []) io.to(`user:${id}`).emit("halo-call-ended", { roomId })
}

export function initSocket(httpServer: HttpServer): Server {
  const allowedOrigins = (process.env.CORS_ORIGIN ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean)
  io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins.length > 0 ? allowedOrigins : process.env.NODE_ENV === "production" ? false : true,
      methods: ["GET", "POST"],
    },
    pingInterval: 25000,
    pingTimeout: 20000,
  })

  io.on("connection", (socket: Socket) => {
    let userId = socket.handshake.auth.userId as string | undefined
    let userEmail = socket.handshake.auth.userEmail as string | undefined
    let userName = socket.handshake.auth.userName as string | undefined

    const expectedSecret = process.env.INTERNAL_API_SECRET
    if (expectedSecret) {
      const token = socket.handshake.auth.token as string | undefined
      if (!token) {
        socket.disconnect(true)
        return
      }
      const verified = verifySocketToken(token, expectedSecret)
      if (!verified) {
        socket.disconnect(true)
        return
      }
      userId = verified.userId
      userEmail = verified.userEmail
      userName = verified.userName
    } else if (!allowInsecureDevAuth()) {
      socket.disconnect(true)
      return
    }

    if (typeof userId !== "string" || !userId.trim() ||
        (userEmail !== undefined && (typeof userEmail !== "string" || !userEmail.trim())) ||
        (userName !== undefined && typeof userName !== "string")) {
      socket.disconnect(true)
      return
    }
    socket.data.userId = userId
    socket.data.userName = userName || "Unknown"

    socket.join(`user:${userId}`)

    if (userEmail) {
      socket.join(`email:${userEmail.trim().toLowerCase()}`)
    }

    trackOnline(userId, socket.id)
    socket.broadcast.emit("user-online", { userId })

    // Socket.IO does not await async listeners. Catch both malformed payload
    // exceptions and rejected ACL/database operations at the event boundary.
    let haloLifecycle = Promise.resolve()
    const on = (event: string, handler: (data: any) => unknown) => {
      socket.on(event, (data: unknown, ack?: (result: unknown) => void) => {
        if (data === null || data === undefined || Array.isArray(data)) return
        const run = async () => {
          try {
            const result = await handler(data)
            if (typeof ack === "function") ack({ ok: true, ...(result && typeof result === "object" ? result : {}) })
          } catch (err: unknown) {
            if (!(err instanceof ApiError)) console.error(`[socket] ${event} failed:`, err)
            const message = err instanceof ApiError ? err.message : "Operation failed"
            socket.emit("operation-denied", { event, message })
            if (typeof ack === "function") ack({ ok: false, message })
          }
        }
        // A cancelled join cannot finish after its leave and strand a participant.
        if (event === "halo-join" || event === "halo-leave") haloLifecycle = haloLifecycle.then(run)
        else void run()
      })
    }

    // ─── Room management ───────────────────────────────────────────────

    on("join-project", async (projectId: string) => {
      if (!(await isProjectMember(projectId, userId))) return
      await socket.join(`project:${projectId}`)
    })

    on("leave-project", (projectId: string) => {
      if (isResourceId(projectId)) return socket.leave(`project:${projectId}`)
    })

    on("join-channel", async (channelId: string) => {
      if (!(await canAccessChannel(channelId, userId))) return
      await socket.join(`channel:${channelId}`)
    })

    on("leave-channel", (channelId: string) => {
      if (isResourceId(channelId)) return socket.leave(`channel:${channelId}`)
    })

    on("join-conversation", async (conversationId: string) => {
      if (!(await canAccessConversation(conversationId, userId))) return
      await socket.join(`conversation:${conversationId}`)
    })

    on("leave-conversation", (conversationId: string) => {
      if (isResourceId(conversationId)) return socket.leave(`conversation:${conversationId}`)
    })

    // ─── Thread rooms ────────────────────────────────────────────────────

    on("join-thread", async (threadId: string) => {
      if (!(await canAccessThread(threadId, userId))) return
      await socket.join(`thread:${threadId}`)
    })

    on("leave-thread", (threadId: string) => {
      if (isResourceId(threadId)) return socket.leave(`thread:${threadId}`)
    })

    // ─── Live notebook collaboration (Yjs) ──────────────────────────────
    registerCollabHandlers(io, socket, userId)
    registerMeetingHandlers(io, socket, userId, assertHaloAccess)

    // ─── Document collaboration rooms ──────────────────────────────────

    on("join-document", async (data: { docType: string; docId: string }) => {
      if (!validDocumentPayload(data)) return
      const room = `doc:${data.docType}:${data.docId}`
      try {
        await assertDocumentAccess(data, userId)
      } catch (err) {
        await socket.leave(room)
        socket.emit("document-access-revoked", { docType: data.docType, docId: data.docId })
        throw err
      }

      await socket.join(room)

      const users = getDocumentUsers(room)
      io.to(room).emit("document-presence", { docType: data.docType, docId: data.docId, users })
    })

    on("leave-document", async (data: { docType: string; docId: string }) => {
      if (!validDocumentPayload(data)) return
      const room = `doc:${data.docType}:${data.docId}`
      await socket.leave(room)

      const users = getDocumentUsers(room)
      socket.to(room).emit("document-presence", { docType: data.docType, docId: data.docId, users })
    })

    on("document-cursor", async (data: { docType: string; docId: string; position: any }) => {
      if (!validDocumentPayload(data)) return
      const room = `doc:${data.docType}:${data.docId}`
      if (!socket.rooms.has(room)) return
      await assertDocumentAccess(data, userId)
      socket.to(room).emit("document-cursor", {
        userId,
        userName: userName || "Unknown",
        userColor: getUserColor(userId),
        docType: data.docType,
        docId: data.docId,
        position: data.position,
      })
    })

    on("document-change", async (data: { docType: string; docId: string; change: any }) => {
      if (!validDocumentPayload(data)) return
      const room = `doc:${data.docType}:${data.docId}`
      if (!socket.rooms.has(room)) return
      const doc = await assertDocumentAccess(data, userId, true)
      // Live-edited notebooks sync through collab:update; whole-page broadcasts
      // from outdated tabs would overwrite concurrent work.
      if (doc.collab?.enabled) return
      socket.to(room).emit("document-change", {
        userId,
        docType: data.docType,
        docId: data.docId,
        change: data.change,
      })
    })

    // ─── Task board rooms ─────────────────────────────────────────────────

    on("join-task-board", async (projectId: string) => {
      if (!(await isProjectMember(projectId, userId))) return
      await socket.join(`task-board:${projectId}`)
    })

    on("leave-task-board", (projectId: string) => {
      if (isResourceId(projectId)) return socket.leave(`task-board:${projectId}`)
    })

    on("task-reorder", async (data: { projectId: string; taskId: string; status: string; sortOrder: number }) => {
      if (!isResourceId(data.projectId) || !isResourceId(data.taskId) ||
          typeof data.sortOrder !== "number" || !Number.isFinite(data.sortOrder) ||
          !["backlog", "todo", "in_progress", "in_review", "done", "cancelled"].includes(data.status)) return
      const task = await getDB().collection("tasks").findOne({
        _id: new ObjectId(data.taskId), projectId: data.projectId, deletedAt: null,
      })
      if (!task) return
      const project = await assertActiveProject(task.projectId, userId, true)
      assertProjectRole(project, userId, "tasks")
      const payload = { projectId: task.projectId, taskId: data.taskId, status: data.status, sortOrder: data.sortOrder, userId }
      socket.to(`project:${data.projectId}`).emit("task-reordered", payload)
      socket.to(`task-board:${data.projectId}`).emit("task-reordered", payload)
    })

    // ─── Typing indicators ─────────────────────────────────────────────

    on("typing", async (data: { channelId?: string; conversationId?: string; threadId?: string }) => {
      if (!(data.threadId ? await canAccessThread(data.threadId, userId) : data.channelId
        ? await canAccessChannel(data.channelId, userId) : await canAccessConversation(data.conversationId!, userId))) return
      const room = data.threadId
        ? `thread:${data.threadId}`
        : data.channelId
          ? `channel:${data.channelId}`
          : `conversation:${data.conversationId}`
      if (!room.includes(":") || room.endsWith(":undefined")) return
      if (!socket.rooms.has(room)) return
      socket.to(room).emit("user-typing", { channelId: data.channelId, conversationId: data.conversationId, threadId: data.threadId, userId, userName: socket.data.userName })
    })

    on("stop-typing", async (data: { channelId?: string; conversationId?: string; threadId?: string }) => {
      if (!(data.threadId ? await canAccessThread(data.threadId, userId) : data.channelId
        ? await canAccessChannel(data.channelId, userId) : await canAccessConversation(data.conversationId!, userId))) return
      const room = data.threadId
        ? `thread:${data.threadId}`
        : data.channelId
          ? `channel:${data.channelId}`
          : `conversation:${data.conversationId}`
      if (!room.includes(":") || room.endsWith(":undefined")) return
      if (!socket.rooms.has(room)) return
      socket.to(room).emit("user-stop-typing", { channelId: data.channelId, conversationId: data.conversationId, threadId: data.threadId, userId })
    })

    // ─── Halo (audio/video calling) ─────────────────────────────────────

    on("halo-call-invite", async ({ roomId, channelName, targetUserIds }: { roomId: string; channelName: string; targetUserIds: string[] }) => {
      if (typeof channelName !== "string" || !Array.isArray(targetUserIds) || targetUserIds.length > 100 ||
          !targetUserIds.every((id) => typeof id === "string" && id.trim())) return
      const canonicalRoom = await assertHaloAccess(roomId, userId)
      if (!socket.rooms.has(canonicalRoom)) throw ApiError.forbidden("Join the call before inviting participants")
      const callerName = userName || "Someone"
      for (const targetId of new Set(targetUserIds)) {
        if (targetId === userId) continue
        if (!(await canAccessHalo(canonicalRoom, targetId))) continue
        const invitees = haloInvitees.get(canonicalRoom) ?? new Set<string>()
        invitees.add(targetId)
        haloInvitees.set(canonicalRoom, invitees)
        io.to(`user:${targetId}`).emit("halo-incoming-call", {
          callerId: userId,
          callerName,
          channelName,
          roomId: canonicalRoom,
        })
      }
    })

    on("halo-join", async ({ roomId, protocolVersion, resume }: { roomId: string; protocolVersion?: number; resume?: { sessionId: string; groupId: string | null } }) => {
      socket.data.haloProtocolVersion = protocolVersion === 2 ? 2 : 1
      const canonicalRoom = await assertHaloAccess(roomId, userId)
      const callerName = userName || "Unknown"
      if (!socket.connected) throw ApiError.badRequest("Call connection closed")
      if (socket.rooms.has(canonicalRoom)) return
      if (requestMeetingAdmission(io, socket, canonicalRoom, userId, callerName, resume) === "waiting") return { admission: "waiting" }
      // A user occupies one call seat; an older tab must release its devices.
      for (const id of [...(io.sockets.adapter.rooms.get(canonicalRoom) ?? [])]) {
        const other = io.sockets.sockets.get(id)
        if (other && other.id !== socket.id && other.data.userId === userId) {
          await other.leave(canonicalRoom)
          other.to(canonicalRoom).emit("halo-user-left", { userId, roomId: canonicalRoom })
          other.emit("halo-replaced")
        }
      }
      for (const room of [...socket.rooms]) {
        if (parseHaloRoom(room)) {
          await socket.leave(room)
          leftMeeting(io, socket, room, userId)
          socket.to(room).emit("halo-user-left", { userId, roomId: room })
        }
      }
      const peers = [...(io.sockets.adapter.rooms.get(canonicalRoom) ?? [])]
        .map((id) => io.sockets.sockets.get(id))
        .filter((peer) => peer && peer.data.userId !== userId)
        .map((peer) => ({ userId: peer!.data.userId as string, userName: peer!.data.userName as string, socketId: peer!.id }))
      const configuredLimit = Number(process.env.HALO_MAX_PARTICIPANTS ?? 8)
      const limit = Number.isInteger(configuredLimit) && configuredLimit >= 2 && configuredLimit <= 12 ? configuredLimit : 8
      if (peers.length >= limit) throw ApiError.badRequest(`This call has reached its limit of ${limit} participants`)
      await socket.join(canonicalRoom)
      joinedMeeting(io, socket, canonicalRoom, userId, callerName)
      if (peers.every((peer) => sameMeetingGroup(canonicalRoom, userId, peer.userId))) {
        socket.to(canonicalRoom).emit("halo-user-joined", { userId, userName: callerName, roomId: canonicalRoom })
      } else {
        for (const peer of peers) if (sameMeetingGroup(canonicalRoom, userId, peer.userId)) {
          io.to(peer.socketId).emit("halo-user-joined", { userId, userName: callerName, roomId: canonicalRoom })
        }
      }
      return { peers: peers.filter((peer) => sameMeetingGroup(canonicalRoom, userId, peer.userId)).map(({ userId, userName }) => ({ userId, userName })) }
    })

    on("halo-leave", async ({ roomId }: { roomId: string }) => {
      const room = parseHaloRoom(roomId)
      // Cleanup must remain possible after expiry, deletion or ACL revocation.
      if (!room) return
      leftMeeting(io, socket, room.roomId, userId)
      if (!socket.rooms.has(room.roomId)) return
      await socket.leave(room.roomId)
      socket.to(room.roomId).emit("halo-user-left", { userId, roomId: room.roomId })
      if (!io.sockets.adapter.rooms.get(room.roomId)?.size) void notifyHaloEnded(room.roomId)
    })

    on("halo-offer", async ({ to, offer, roomId }: { to: string; offer: any; roomId: string }) => {
      if (!offer || typeof offer !== "object" || JSON.stringify(offer).length > 131072) return
      const targets = await haloSignalTargets(socket, userId, to, roomId)
      if (targets.length) io.to(targets).emit("halo-offer", { from: userId, fromName: userName || "Unknown", offer, roomId })
    })

    on("halo-answer", async ({ to, answer, roomId }: { to: string; answer: any; roomId: string }) => {
      if (!answer || typeof answer !== "object" || JSON.stringify(answer).length > 131072) return
      const targets = await haloSignalTargets(socket, userId, to, roomId)
      if (targets.length) io.to(targets).emit("halo-answer", { from: userId, answer, roomId })
    })

    on("halo-ice-candidate", async ({ to, candidate, roomId }: { to: string; candidate: any; roomId: string }) => {
      if (!candidate || typeof candidate !== "object" || JSON.stringify(candidate).length > 8192) return
      const targets = await haloSignalTargets(socket, userId, to, roomId)
      if (targets.length) io.to(targets).emit("halo-ice-candidate", { from: userId, candidate, roomId })
    })

    on("halo-media-state", async ({ to, roomId, cameraOn, screenOn, muted }: {
      to: string; roomId: string; cameraOn: boolean; screenOn: boolean; muted: boolean
    }) => {
      if ([cameraOn, screenOn, muted].some((value) => typeof value !== "boolean")) return
      if (screenOn && !sharingAllowed(roomId, userId)) { socket.emit("meeting:stop-sharing", { roomId }); return }
      const targets = await haloSignalTargets(socket, userId, to, roomId)
      if (targets.length) io.to(targets).emit("halo-media-state", { from: userId, roomId, cameraOn, screenOn, muted })
    })

    // ─── Presence ──────────────────────────────────────────────────────

    on("get-online-users", (callback: (users: string[]) => void) => {
      if (typeof callback === "function") {
        callback([...onlineUsers.keys()])
      }
    })

    // ─── Disconnect ────────────────────────────────────────────────────

    socket.on("disconnecting", () => {
      leaveAllMeetings(io, socket, userId)
      for (const room of socket.rooms) {
        if (!parseHaloRoom(room)) continue
        socket.to(room).emit("halo-user-left", { userId, roomId: room })
        const others = [...(io.sockets.adapter.rooms.get(room) ?? [])].filter((id) => id !== socket.id)
        if (!others.length) void notifyHaloEnded(room)
      }
    })

    socket.on("disconnect", () => {
      const rooms = Array.from(socket.rooms)
      for (const room of rooms) {
        if (room.startsWith("doc:")) {
          const parts = room.split(":")
          const docType = parts[1]
          const docId = parts.slice(2).join(":")
          socket.to(room).emit("document-presence", { docType, docId, users: getDocumentUsers(room) })
        }
      }

      const isOffline = trackOffline(userId, socket.id)
      if (isOffline) {
        socket.broadcast.emit("user-offline", { userId })
      }
    })
  })

  return io
}

export function getIO(): Server {
  if (!io) throw new Error("Socket.IO not initialized — call initSocket() first")
  return io
}

export function getOnlineUsers(): string[] {
  return [...onlineUsers.keys()]
}

function trackOnline(userId: string, socketId: string) {
  if (!onlineUsers.has(userId)) {
    onlineUsers.set(userId, new Set())
  }
  onlineUsers.get(userId)!.add(socketId)
}

function trackOffline(userId: string, socketId: string): boolean {
  const sockets = onlineUsers.get(userId)
  if (!sockets) return true
  sockets.delete(socketId)
  if (sockets.size === 0) {
    onlineUsers.delete(userId)
    return true
  }
  return false
}

const PRESENCE_COLORS = [
  "#8b5cf6", "#3b82f6", "#10b981", "#f59e0b",
  "#ef4444", "#06b6d4", "#6366f1", "#ec4899",
]

function getUserColor(userId: string): string {
  let hash = 0
  for (let i = 0; i < userId.length; i++) {
    hash = ((hash << 5) - hash + userId.charCodeAt(i)) | 0
  }
  return PRESENCE_COLORS[Math.abs(hash) % PRESENCE_COLORS.length]
}

function getDocumentUsers(room: string): { userId: string; userName: string; userColor: string }[] {
  const roomSockets = io.sockets.adapter.rooms.get(room)
  if (!roomSockets) return []

  const users: { userId: string; userName: string; userColor: string }[] = []
  const seenUsers = new Set<string>()

  for (const socketId of roomSockets) {
    const s = io.sockets.sockets.get(socketId)
    if (!s) continue
    const uid = (s.data.userId as string | undefined) ?? (s.handshake.auth.userId as string | undefined)
    if (!uid || seenUsers.has(uid)) continue
    seenUsers.add(uid)
    users.push({
      userId: uid,
      userName: ((s.data.userName as string | undefined) ?? (s.handshake.auth.userName as string)) || "Unknown",
      userColor: getUserColor(uid),
    })
  }
  return users
}
