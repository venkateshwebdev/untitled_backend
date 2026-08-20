import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import {
  sendMessage,
  listMessages,
  updateMessage,
  deleteMessage,
  toggleReaction,
  togglePin,
  markRead,
  getUnreadCounts,
} from "../controllers/message.controller.js"

const router = Router()

router.post("/", asyncHandler(sendMessage))
router.get("/", asyncHandler(listMessages))
router.get("/unread-counts", asyncHandler(getUnreadCounts))
router.post("/mark-read", asyncHandler(markRead))
router.patch("/:id", asyncHandler(updateMessage))
router.delete("/:id", asyncHandler(deleteMessage))

router.post("/:id/reactions", asyncHandler(toggleReaction))
router.post("/:id/pin", asyncHandler(togglePin))

export default router
