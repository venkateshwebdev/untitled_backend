import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import { createDeliverable, listDeliverables, updateDeliverable } from "../controllers/deliverable.controller.js"
import { createEvent, deleteEvent, listEvents, respondToEvent, updateEvent } from "../controllers/calendar.controller.js"
import {
  createProject,
  listProjects,
  getProject,
  updateProject,
  deleteProject,
} from "../controllers/project.controller.js"
import { getRemovalImpact, removeMember } from "../controllers/member.controller.js"

const router = Router()

router.post("/", asyncHandler(createProject))
router.get("/", asyncHandler(listProjects))
router.get("/:id/deliverables", asyncHandler(listDeliverables))
router.post("/:id/deliverables", asyncHandler(createDeliverable))
router.patch("/:id/deliverables/:deliverableId", asyncHandler(updateDeliverable))
router.get("/:id/events", asyncHandler(listEvents))
router.post("/:id/events", asyncHandler(createEvent))
router.patch("/:id/events/:eventId", asyncHandler(updateEvent))
router.delete("/:id/events/:eventId", asyncHandler(deleteEvent))
router.post("/:id/events/:eventId/rsvp", asyncHandler(respondToEvent))
router.get("/:id/members/:userId/removal-impact", asyncHandler(getRemovalImpact))
router.delete("/:id/members/:userId", asyncHandler(removeMember))
router.get("/:id", asyncHandler(getProject))
router.patch("/:id", asyncHandler(updateProject))
router.delete("/:id", asyncHandler(deleteProject))

export default router
