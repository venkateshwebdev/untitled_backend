export interface SessionUser {
  id: string
  name: string
  email: string
  image: string | null
}

export interface ProjectMember {
  userId: string
  name: string
  email: string
  avatar: string | null
  role: "owner" | "admin" | "member" | "viewer" | "client"
  joinedAt: string
}

export interface Project {
  _id?: string
  name: string
  identifier: string
  description: string
  icon: string
  color: string
  status: "active" | "archived" | "completed"
  visibility: "private" | "public"
  projectType: string
  ownerId: string
  seatLimit?: number
  accessExpiresAt?: string
  members: ProjectMember[]
  client: unknown | null
  budget: unknown | null
  startDate: string | null
  dueDate: string | null
  completedAt: string | null
  taskSequence: number
  taskPrefix: string
  tags: string[]
  category: string | null
  settings: ProjectSettings
  stats: ProjectStats
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  deletedAt: string | null
}

export interface ProjectSettings {
  allowClientAccess: boolean
  defaultPriority: "low" | "medium" | "high" | "urgent"
  enableTimeTracking: boolean
  enableBudgetTracking: boolean
}

export interface ProjectStats {
  totalTasks: number
  completedTasks: number
  openTasks: number
  overdueTasks: number
  totalTimeLogged: number
}

export interface CreateProjectPayload {
  seatLimit?: number
  accessExpiresAt?: string
  name: string
  identifier: string
  description?: string
  icon: string
  color?: string
  visibility?: "private" | "public"
  projectType?: string
  client?: unknown
  budget?: unknown
  startDate?: string
  dueDate?: string
  tags?: string[]
  category?: string
  settings?: Partial<ProjectSettings>
}

export interface Channel {
  _id?: string
  projectId: string
  name: string
  description: string
  type: "public" | "private" | "announcement"
  createdBy: string
  isDefault: boolean
  isArchived: boolean
  members: string[]
  createdAt: string
  updatedAt: string
}

export interface Conversation {
  _id?: string
  projectId: string
  type: "direct" | "group"
  participants: ConversationParticipant[]
  lastMessageAt: string | null
  lastMessagePreview: string | null
  createdAt: string
  updatedAt: string
}

export interface ConversationParticipant {
  userId: string
  name: string
  email: string
  avatar: string | null
}

export interface Message {
  mentions?: { userIds: string[]; here: boolean; recipientIds: string[] }
  _id?: string
  projectId: string
  channelId: string | null
  conversationId: string | null
  senderId: string
  senderName: string
  senderEmail: string
  senderAvatar: string | null
  content: string
  type: "text" | "system" | "file"
  threadId: string | null
  replyCount: number
  reactions: Reaction[]
  attachments: unknown[]
  editedAt: string | null
  deletedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface Reaction {
  emoji: string
  userId: string
  userName: string
}

export interface Invitation {
  _id?: string
  projectId: string
  projectName: string
  projectColor: string
  projectIcon: string
  invitedBy: {
    userId: string
    name: string
    email: string
  }
  invitee: {
    email: string
    userId: string | null
  }
  role: string
  status: "pending" | "accepted" | "declined" | "cancelled" | "expired"
  message: string | null
  expiresAt: string
  respondedAt: string | null
  createdAt: string
  updatedAt: string
}
