import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import {
  createTask,
  getTasks,
  getTask,
  updateTask,
  deleteTask,
  bulkUpdateTasks,
  createLabel,
  getLabels,
  updateLabel,
  deleteLabel,
  createCycle,
  getCycles,
  updateCycle,
  deleteCycle,
} from "../controllers/task.controller.js"
import { getTaskCollabState, seedTaskCollab, submitTaskCollabUpdate } from "../controllers/collab.controller.js"

const router = Router()

router.post("/", asyncHandler(createTask))
router.get("/", asyncHandler(getTasks))
router.post("/bulk-update", asyncHandler(bulkUpdateTasks))

router.post("/labels", asyncHandler(createLabel))
router.get("/labels", asyncHandler(getLabels))
router.patch("/labels/:id", asyncHandler(updateLabel))
router.delete("/labels/:id", asyncHandler(deleteLabel))

router.post("/cycles", asyncHandler(createCycle))
router.get("/cycles", asyncHandler(getCycles))
router.patch("/cycles/:id", asyncHandler(updateCycle))
router.delete("/cycles/:id", asyncHandler(deleteCycle))

router.get("/:id/collab/state", asyncHandler(getTaskCollabState))
router.post("/:id/collab/seed", asyncHandler(seedTaskCollab))
router.post("/:id/collab/updates", asyncHandler(submitTaskCollabUpdate))

router.get("/:id", asyncHandler(getTask))
router.patch("/:id", asyncHandler(updateTask))
router.delete("/:id", asyncHandler(deleteTask))

export default router
