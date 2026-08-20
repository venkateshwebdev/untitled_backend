import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import {
  sendInvitation,
  listInvitations,
  respondToInvitation,
  cancelInvitation,
} from "../controllers/invitation.controller.js"

const router = Router()

router.post("/", asyncHandler(sendInvitation))
router.get("/", asyncHandler(listInvitations))
router.patch("/:id", asyncHandler(respondToInvitation))
router.delete("/:id", asyncHandler(cancelInvitation))

export default router
