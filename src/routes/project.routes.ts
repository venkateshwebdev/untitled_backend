import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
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
router.get("/:id", asyncHandler(getProject))
router.patch("/:id", asyncHandler(updateProject))
router.delete("/:id", asyncHandler(deleteProject))

export default router
