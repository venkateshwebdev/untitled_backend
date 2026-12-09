import { Request, Response } from "express"
import { getDB, projectsCollection, messagesCollection } from "../config/db.js"
import { getIO } from "../config/socket.js"
import { ApiResponse } from "../utils/apiResponse.js"

/**
 * Members, messages, and task assignees keep a copy of the person's avatar from
 * when they were written. After someone changes their picture, rewrite those
 * copies from the trusted session image so every teammate sees the new one.
 */
export async function syncAvatar(req: Request, res: Response) {
  const userId = req.user.id
  const avatar = req.user.image || null

  const projects = await projectsCollection()
    .find({ "members.userId": userId, deletedAt: null }, { projection: { _id: 1 } })
    .toArray()
  await Promise.all([
    projectsCollection().updateMany(
      { "members.userId": userId },
      { $set: { "members.$[member].avatar": avatar } },
      { arrayFilters: [{ "member.userId": userId }] },
    ),
    messagesCollection().updateMany(
      { senderId: userId, senderAvatar: { $ne: avatar } },
      { $set: { senderAvatar: avatar } },
    ),
    getDB().collection("tasks").updateMany(
      { assigneeId: userId, assigneeAvatar: { $ne: avatar } },
      { $set: { assigneeAvatar: avatar } },
    ),
  ])

  const io = getIO()
  for (const { _id } of projects) {
    io.to(`project:${_id.toString()}`).emit("member-profile-updated", { projectId: _id.toString(), userId, avatar })
  }

  return ApiResponse.success(res, { avatar })
}
