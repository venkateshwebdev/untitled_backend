import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import {
  createAutomation,
  listAutomations,
  getAutomation,
  updateAutomation,
  toggleAutomation,
  deleteAutomation,
} from "../controllers/automation.controller.js"

const router = Router()

router.post("/", asyncHandler(createAutomation))
router.get("/", asyncHandler(listAutomations))
router.get("/:id", asyncHandler(getAutomation))
router.patch("/:id", asyncHandler(updateAutomation))
router.patch("/:id/toggle", asyncHandler(toggleAutomation))
router.delete("/:id", asyncHandler(deleteAutomation))

export default router
