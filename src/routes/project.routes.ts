import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import { createDeliverable, listDeliverables, updateDeliverable } from "../controllers/deliverable.controller.js"
import {
  createProject,
  listProjects,
  getProject,
  updateProject,
  deleteProject,
} from "../controllers/project.controller.js"

const router = Router()

router.post("/", asyncHandler(createProject))
router.get("/", asyncHandler(listProjects))
router.get("/:id/deliverables", asyncHandler(listDeliverables))
router.post("/:id/deliverables", asyncHandler(createDeliverable))
router.patch("/:id/deliverables/:deliverableId", asyncHandler(updateDeliverable))
router.get("/:id", asyncHandler(getProject))
router.patch("/:id", asyncHandler(updateProject))
router.delete("/:id", asyncHandler(deleteProject))

export default router
