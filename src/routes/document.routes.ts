import { Router } from "express"
import { asyncHandler } from "../utils/asyncHandler.js"
import {
  createDocument,
  getDocument,
  listDocuments,
  updateDocument,
  updateSharing,
  requestAccess,
  deleteDocument,
  getVersions,
  toggleStar,
  togglePin,
  toggleSaveToLibrary,
  documentCommand,
} from "../controllers/document.controller.js"
import { getCollabState, seedCollab, submitCollabUpdate } from "../controllers/collab.controller.js"

const router = Router()

router.post("/", asyncHandler(createDocument))
router.post("/:id/commands", asyncHandler(documentCommand))
router.get("/", asyncHandler(listDocuments))
router.get("/:id", asyncHandler(getDocument))
router.patch("/:id", asyncHandler(updateDocument))
router.patch("/:id/sharing", asyncHandler(updateSharing))
router.patch("/:id/star", asyncHandler(toggleStar))
router.patch("/:id/pin", asyncHandler(togglePin))
router.patch("/:id/save", asyncHandler(toggleSaveToLibrary))
router.post("/:id/request-access", asyncHandler(requestAccess))
router.delete("/:id", asyncHandler(deleteDocument))
router.get("/:id/versions", asyncHandler(getVersions))
router.get("/:id/collab/state", asyncHandler(getCollabState))
router.post("/:id/collab/seed", asyncHandler(seedCollab))
router.post("/:id/collab/updates", asyncHandler(submitCollabUpdate))

export default router
