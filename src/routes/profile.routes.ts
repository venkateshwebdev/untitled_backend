import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import { syncAvatar } from "../controllers/profile.controller.js"

const router = Router()

router.post("/avatar-sync", asyncHandler(syncAvatar))

export default router
