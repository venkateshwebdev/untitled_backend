import { Router } from "express"
import projectRoutes from "./project.routes.js"
import channelRoutes from "./channel.routes.js"
import messageRoutes from "./message.routes.js"
import conversationRoutes from "./conversation.routes.js"
import invitationRoutes from "./invitation.routes.js"
import documentRoutes from "./document.routes.js"
import taskRoutes from "./task.routes.js"
import automationRoutes from "./automation.routes.js"
import profileRoutes from "./profile.routes.js"

const router = Router()

router.use("/projects", projectRoutes)
router.use("/channels", channelRoutes)
router.use("/messages", messageRoutes)
router.use("/conversations", conversationRoutes)
router.use("/invitations", invitationRoutes)
router.use("/documents", documentRoutes)
router.use("/tasks", taskRoutes)
router.use("/automations", automationRoutes)
router.use("/profile", profileRoutes)

export default router
