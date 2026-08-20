import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import {
  createConversation,
  listConversations,
} from "../controllers/conversation.controller.js"

const router = Router()

router.post("/", asyncHandler(createConversation))
router.get("/", asyncHandler(listConversations))

export default router
