import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import {
  createChannel,
  listChannels,
  updateChannel,
  deleteChannel,
  addChannelMember,
  removeChannelMember,
} from "../controllers/channel.controller.js"

const router = Router()

router.post("/", asyncHandler(createChannel))
router.get("/", asyncHandler(listChannels))
router.patch("/:id", asyncHandler(updateChannel))
router.delete("/:id", asyncHandler(deleteChannel))

router.post("/:id/members", asyncHandler(addChannelMember))
router.delete("/:id/members", asyncHandler(removeChannelMember))

export default router
