import { Server as HttpServer } from "http"
import { Server, Socket } from "socket.io"
import { ObjectId } from "mongodb"
import crypto from "crypto"
import { getDB } from "./db.js"

let io: Server

const onlineUsers = new Map<string, Set<string>>()

function fromBase64Url(input: string) {
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/")
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4)
  return Buffer.from(padded, "base64").toString("utf8")
}

function verifySocketToken(token: string, secret: string): { userId: string; userEmail?: string; userName?: string } | null {
  const [payload, signature] = token.split(".")
  if (!payload || !signature) return null

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "")

  const sigBuf = Buffer.from(signature)
  const expBuf = Buffer.from(expectedSig)
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null
  }

  try {
    const parsed = JSON.parse(fromBase64Url(payload)) as {
      userId?: string
      userEmail?: string
      userName?: string
      exp?: number
    }
    if (!parsed.userId) return null
    if (typeof parsed.exp !== "number" || parsed.exp < Date.now()) return null
    return {
      userId: parsed.userId,
      userEmail: parsed.userEmail,
      userName: parsed.userName,
    }
  } catch {
    return null
  }
}

async function isProjectMember(projectId: string, userId: string): Promise<boolean> {
  if (!ObjectId.isValid(projectId)) return false
  const project = await getDB().collection("projects").findOne({
    _id: new ObjectId(projectId),
    deletedAt: null,
    "members.userId": userId,
  })
  return !!project
}

async function canAccessChannel(channelId: string, userId: string): Promise<boolean> {
  if (!ObjectId.isValid(channelId)) return false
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
  if (!ObjectId.isValid(conversationId)) return false
  const conversation = await getDB().collection("conversations").findOne({
    _id: new ObjectId(conversationId),
    "participants.userId": userId,
  })
  if (!conversation) return false
  return isProjectMember(conversation.projectId, userId)
}

async function canAccessThread(threadId: string, userId: string): Promise<boolean> {
  if (!ObjectId.isValid(threadId)) return false
  const message = await getDB().collection("messages").findOne({
    _id: new ObjectId(threadId),
    deletedAt: null,
  })
  if (!message) return false
  if (message.channelId) return canAccessChannel(message.channelId, userId)
  if (message.conversationId) return canAccessConversation(message.conversationId, userId)
  return false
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
    }

    if (!userId) {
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

    // ─── Room management ───────────────────────────────────────────────

    socket.on("join-project", async (projectId: string) => {
      if (!(await isProjectMember(projectId, userId))) return
      socket.join(`project:${projectId}`)
    })

    socket.on("leave-project", (projectId: string) => {
      socket.leave(`project:${projectId}`)
    })

    socket.on("join-channel", async (channelId: string) => {
      if (!(await canAccessChannel(channelId, userId))) return
      socket.join(`channel:${channelId}`)
    })

    socket.on("leave-channel", (channelId: string) => {
      socket.leave(`channel:${channelId}`)
    })

    socket.on("join-conversation", async (conversationId: string) => {
      if (!(await canAccessConversation(conversationId, userId))) return
      socket.join(`conversation:${conversationId}`)
    })

    socket.on("leave-conversation", (conversationId: string) => {
      socket.leave(`conversation:${conversationId}`)
    })

    // ─── Thread rooms ────────────────────────────────────────────────────

    socket.on("join-thread", async (threadId: string) => {
      if (!(await canAccessThread(threadId, userId))) return
      socket.join(`thread:${threadId}`)
    })

    socket.on("leave-thread", (threadId: string) => {
      socket.leave(`thread:${threadId}`)
    })

    // ─── Document collaboration rooms ──────────────────────────────────

    socket.on("join-document", async (data: { docType: string; docId: string }) => {
      const room = `doc:${data.docType}:${data.docId}`
      if (!ObjectId.isValid(data.docId)) {
        socket.emit("document-access-revoked", { docType: data.docType, docId: data.docId })
        return
      }
      try {
        const doc = await getDB().collection("documents").findOne({
          _id: new ObjectId(data.docId),
          deletedAt: null,
        })
        if (!doc) {
          socket.emit("document-access-revoked", { docType: data.docType, docId: data.docId })
          return
        }
        const isOwner = doc.ownerId === userId
        const isCollaborator = (doc.collaborators ?? []).some((c: any) => c.userId === userId)
        const isPublic = doc.sharing?.visibility === "public"
        const isProjectVisible = doc.sharing?.visibility === "project"
        const projectAccess = isProjectVisible && (await isProjectMember(doc.projectId, userId))
        if (!isOwner && !isCollaborator && !isPublic && !projectAccess) {
          socket.emit("document-access-revoked", { docType: data.docType, docId: data.docId })
          return
        }
      } catch (err) {
        console.error("[socket] join-document ACL check failed:", err)
        return
      }

      socket.join(room)

      const users = getDocumentUsers(room)
      io.to(room).emit("document-presence", { docType: data.docType, docId: data.docId, users })
    })

    socket.on("leave-document", (data: { docType: string; docId: string }) => {
      const room = `doc:${data.docType}:${data.docId}`
      socket.leave(room)

      const users = getDocumentUsers(room)
      socket.to(room).emit("document-presence", { docType: data.docType, docId: data.docId, users })
    })

    socket.on("document-cursor", (data: { docType: string; docId: string; position: any }) => {
      const room = `doc:${data.docType}:${data.docId}`
      if (!socket.rooms.has(room)) return
      socket.to(room).emit("document-cursor", {
        userId,
        userName: userName || "Unknown",
        userColor: getUserColor(userId),
        docType: data.docType,
        docId: data.docId,
        position: data.position,
      })
    })

    socket.on("document-change", (data: { docType: string; docId: string; change: any }) => {
      const room = `doc:${data.docType}:${data.docId}`
      if (!socket.rooms.has(room)) return
      socket.to(room).emit("document-change", {
        userId,
        docType: data.docType,
        docId: data.docId,
        change: data.change,
      })
    })

    // ─── Task board rooms ─────────────────────────────────────────────────

    socket.on("join-task-board", async (projectId: string) => {
      if (!(await isProjectMember(projectId, userId))) return
      socket.join(`task-board:${projectId}`)
    })

    socket.on("leave-task-board", (projectId: string) => {
      socket.leave(`task-board:${projectId}`)
    })

    socket.on("task-reorder", async (data: { projectId: string; taskId: string; status: string; sortOrder: number }) => {
      if (!(await isProjectMember(data.projectId, userId))) return
      const payload = { ...data, userId }
      socket.to(`project:${data.projectId}`).emit("task-reordered", payload)
      socket.to(`task-board:${data.projectId}`).emit("task-reordered", payload)
    })

    // ─── Typing indicators ─────────────────────────────────────────────

    socket.on("typing", (data: { channelId?: string; conversationId?: string; threadId?: string }) => {
      const room = data.threadId
        ? `thread:${data.threadId}`
        : data.channelId
          ? `channel:${data.channelId}`
          : `conversation:${data.conversationId}`
      if (!room.includes(":") || room.endsWith(":undefined")) return
      if (!socket.rooms.has(room)) return
      socket.to(room).emit("user-typing", { userId, ...data })
    })

    socket.on("stop-typing", (data: { channelId?: string; conversationId?: string; threadId?: string }) => {
      const room = data.threadId
        ? `thread:${data.threadId}`
        : data.channelId
          ? `channel:${data.channelId}`
          : `conversation:${data.conversationId}`
      if (!room.includes(":") || room.endsWith(":undefined")) return
      if (!socket.rooms.has(room)) return
      socket.to(room).emit("user-stop-typing", { userId, ...data })
    })

    // ─── Halo (audio/video calling) ─────────────────────────────────────

    socket.on("halo-call-invite", ({ roomId, channelName, targetUserIds }: { roomId: string; channelName: string; targetUserIds: string[] }) => {
      const callerName = userName || "Someone"
      for (const targetId of targetUserIds) {
        if (targetId === userId) continue
        io.to(`user:${targetId}`).emit("halo-incoming-call", {
          callerId: userId,
          callerName,
          channelName,
          roomId,
        })
      }
    })

    socket.on("halo-join", ({ roomId }: { roomId: string }) => {
      const callerName = userName || "Unknown"
      socket.join(`halo:${roomId}`)
      socket.to(`halo:${roomId}`).emit("halo-user-joined", { userId, userName: callerName })
    })

    socket.on("halo-leave", ({ roomId }: { roomId: string }) => {
      socket.leave(`halo:${roomId}`)
      socket.to(`halo:${roomId}`).emit("halo-user-left", { userId })
    })

    socket.on("halo-offer", ({ to, offer, fromName }: { to: string; offer: any; fromName: string }) => {
      io.to(`user:${to}`).emit("halo-offer", { from: userId, fromName, offer })
    })

    socket.on("halo-answer", ({ to, answer }: { to: string; answer: any }) => {
      io.to(`user:${to}`).emit("halo-answer", { from: userId, answer })
    })

    socket.on("halo-ice-candidate", ({ to, candidate }: { to: string; candidate: any }) => {
      io.to(`user:${to}`).emit("halo-ice-candidate", { from: userId, candidate })
    })

    // ─── Presence ──────────────────────────────────────────────────────

    socket.on("get-online-users", (callback: (users: string[]) => void) => {
      if (typeof callback === "function") {
        callback([...onlineUsers.keys()])
      }
    })

    // ─── Disconnect ────────────────────────────────────────────────────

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
