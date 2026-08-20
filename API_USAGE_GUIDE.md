# Untitled Backend — Frontend Integration Guide

**Base URL:** `http://localhost:3000/api/v1`

---

## Authentication

Every request (except `GET /health`) must include these headers:

| Header | Required | Description |
|--------|----------|-------------|
| `x-user-id` | Yes | The logged-in user's unique ID |
| `x-user-email` | Yes | The logged-in user's email |
| `x-user-name` | No | The user's display name (defaults to "Unknown") |
| `x-user-image` | No | The user's avatar URL |

### Axios Setup (Recommended)

```ts
import axios from "axios";

const api = axios.create({
  baseURL: "http://localhost:3000/api/v1",
  headers: { "Content-Type": "application/json" },
});

// Attach auth headers to every request
api.interceptors.request.use((config) => {
  const user = getCurrentUser(); // your auth provider
  config.headers["x-user-id"] = user.id;
  config.headers["x-user-email"] = user.email;
  config.headers["x-user-name"] = user.name;
  config.headers["x-user-image"] = user.image ?? "";
  return config;
});

export default api;
```

### Fetch Wrapper (Alternative)

```ts
const BASE = "http://localhost:3000/api/v1";

function authHeaders() {
  const user = getCurrentUser();
  return {
    "Content-Type": "application/json",
    "x-user-id": user.id,
    "x-user-email": user.email,
    "x-user-name": user.name,
    "x-user-image": user.image ?? "",
  };
}

async function apiGet(path: string) {
  const res = await fetch(`${BASE}${path}`, { headers: authHeaders() });
  if (!res.ok) throw await res.json();
  return res.json();
}

async function apiPost(path: string, body: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await res.json();
  return res.json();
}
```

---

## Error Format

All errors return a consistent shape:

```json
{ "error": "Human-readable error message" }
```

Common status codes: `400` Bad Request, `401` Unauthorized, `403` Forbidden, `404` Not Found, `409` Conflict, `410` Gone, `500` Internal Server Error.

---

## 1. Health Check

```
GET /health          (no auth required)
```

```ts
const { status, timestamp } = await api.get("/health");
```

---

## 2. Projects

### Create Project

```
POST /projects
```

```ts
const { data } = await api.post("/projects", {
  name: "My Project",
  identifier: "MYPRJ",     // max 5 chars, auto-uppercased
  icon: "rocket",
  color: "#6366f1",         // optional, defaults to indigo
  description: "A cool project",
  visibility: "private",    // "private" | "public"
  projectType: "internal",
  startDate: "2026-04-01",
  dueDate: "2026-06-30",
  tags: ["design", "v2"],
  settings: {
    enableTimeTracking: true,
  },
});
// data._id → new project ID
// A #general channel is auto-created
```

### List Projects (Paginated)

```
GET /projects?page=1&pageSize=15
```

```ts
const { data } = await api.get("/projects", {
  params: { page: 1, pageSize: 15 },
});
// data.data        → Project[]
// data.pagination   → { page, pageSize, totalCount }
```

### Get Single Project

```
GET /projects/:id
```

```ts
const { data } = await api.get(`/projects/${projectId}`);
```

### Update Project (Owner / Admin)

```
PATCH /projects/:id
```

```ts
await api.patch(`/projects/${projectId}`, {
  name: "Renamed Project",
  status: "archived",
  tags: ["design", "v3"],
});
```

Allowed fields: `name`, `description`, `icon`, `color`, `status`, `visibility`, `projectType`, `client`, `budget`, `startDate`, `dueDate`, `tags`, `category`, `settings`.

### Delete Project (Owner Only)

```
DELETE /projects/:id
```

```ts
await api.delete(`/projects/${projectId}`);
// Soft-delete — sets deletedAt, doesn't remove data
```

---

## 3. Channels

### Create Channel

```
POST /channels
```

```ts
const { data } = await api.post("/channels", {
  projectId: "...",
  name: "design team",      // auto-lowercased, spaces → hyphens
  description: "Design discussions",
  type: "public",            // "public" | "private" | "announcement"
  memberIds: ["user2", "user3"],  // only used when type = "private"
});
```

### List Channels

```
GET /channels?projectId=xxx
```

```ts
const { data } = await api.get("/channels", {
  params: { projectId },
});
// data.data → Channel[] (sorted: default first, then alphabetical)
// Private channels only appear if you are a member
```

### Update Channel (Owner / Admin)

```
PATCH /channels/:id
```

```ts
await api.patch(`/channels/${channelId}`, {
  name: "new-name",
  description: "Updated description",
});
```

### Delete (Archive) Channel (Owner / Admin)

```
DELETE /channels/:id
```

```ts
await api.delete(`/channels/${channelId}`);
// Cannot delete the default #general channel
```

### Add Member to Private Channel

```
POST /channels/:id/members
```

```ts
await api.post(`/channels/${channelId}/members`, {
  userId: "user-to-add",
});
```

### Remove Member from Private Channel

```
DELETE /channels/:id/members?userId=xxx
```

```ts
await api.delete(`/channels/${channelId}/members`, {
  params: { userId: "user-to-remove" },
});
```

---

## 4. Conversations (DMs & Group Chats)

### Create Conversation

```
POST /conversations
```

```ts
// Direct message (2 participants)
const { data } = await api.post("/conversations", {
  projectId: "...",
  participantIds: ["other-user-id"],
});

// Group conversation (3+ participants)
const { data } = await api.post("/conversations", {
  projectId: "...",
  participantIds: ["user2", "user3", "user4"],
});
// If a DM already exists between the two users, the existing one is returned
```

### List Conversations

```
GET /conversations?projectId=xxx
```

```ts
const { data } = await api.get("/conversations", {
  params: { projectId },
});
// data.data → Conversation[] (sorted by lastMessageAt)
```

---

## 5. Messages

### Send Message

```
POST /messages
```

```ts
// Message in a channel
const { data } = await api.post("/messages", {
  projectId: "...",
  channelId: "...",
  content: "Hello everyone!",
  type: "text",            // optional, defaults to "text"
});

// Message in a conversation (DM/group)
const { data } = await api.post("/messages", {
  projectId: "...",
  conversationId: "...",
  content: "Hey!",
});

// Thread reply
const { data } = await api.post("/messages", {
  projectId: "...",
  channelId: "...",
  content: "Replying to thread",
  threadId: "parent-message-id",
});
```

### List Messages (Cursor-Paginated)

```
GET /messages?channelId=xxx&limit=50&before=ISO_DATE
```

```ts
// Channel messages
const { data } = await api.get("/messages", {
  params: { channelId, limit: 50 },
});

// Conversation messages
const { data } = await api.get("/messages", {
  params: { conversationId, limit: 50 },
});

// Thread replies
const { data } = await api.get("/messages", {
  params: { channelId, threadId: parentMessageId },
});

// Older messages (infinite scroll)
const { data } = await api.get("/messages", {
  params: { channelId, before: oldestMessage.createdAt, limit: 50 },
});
// data.data → Message[] (chronological order, oldest first)
```

### Edit Message (Sender Only)

```
PATCH /messages/:id
```

```ts
await api.patch(`/messages/${messageId}`, {
  content: "Edited message content",
});
```

### Delete Message (Sender Only)

```
DELETE /messages/:id
```

```ts
await api.delete(`/messages/${messageId}`);
// Soft-delete — sets deletedAt
```

### Toggle Reaction

```
POST /messages/:id/reactions
```

```ts
await api.post(`/messages/${messageId}/reactions`, {
  emoji: "👍",
});
// If the user already reacted with the same emoji, it's removed (toggle)
```

---

## 6. Invitations

### Send Invitation (Owner / Admin)

```
POST /invitations
```

```ts
const { data } = await api.post("/invitations", {
  projectId: "...",
  email: "newuser@example.com",
  role: "member",             // "member" | "admin" | "viewer"
  message: "Join our team!",  // optional
});
// Invitation expires after 7 days
```

### List Received Invitations (For Current User)

```
GET /invitations?type=received
```

```ts
const { data } = await api.get("/invitations", {
  params: { type: "received" },
});
// data.data → Invitation[] (only pending, non-expired)
```

### List Sent Invitations (By Project)

```
GET /invitations?projectId=xxx
```

```ts
const { data } = await api.get("/invitations", {
  params: { projectId },
});
```

### Accept / Decline Invitation

```
PATCH /invitations/:id
```

```ts
// Accept — adds user to project members
await api.patch(`/invitations/${invitationId}`, {
  action: "accept",
});

// Decline
await api.patch(`/invitations/${invitationId}`, {
  action: "decline",
});
```

### Cancel Invitation (Inviter / Admin)

```
DELETE /invitations/:id
```

```ts
await api.delete(`/invitations/${invitationId}`);
// Can only cancel pending invitations
```

---

## React Query Examples

### useProjects Hook

```ts
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import api from "./api";

export function useProjects(page = 1) {
  return useQuery({
    queryKey: ["projects", page],
    queryFn: () => api.get("/projects", { params: { page } }).then((r) => r.data),
  });
}

export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload) => api.post("/projects", payload).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["projects"] }),
  });
}
```

### useMessages Hook (Infinite Scroll)

```ts
import { useInfiniteQuery } from "@tanstack/react-query";
import api from "./api";

export function useMessages(channelId: string) {
  return useInfiniteQuery({
    queryKey: ["messages", channelId],
    queryFn: ({ pageParam }) =>
      api
        .get("/messages", {
          params: { channelId, limit: 50, before: pageParam },
        })
        .then((r) => r.data),
    initialPageParam: undefined as string | undefined,
    getPreviousPageParam: (firstPage) => firstPage.data[0]?.createdAt,
    select: (data) => data.pages.flatMap((p) => p.data),
  });
}
```

---

## Response Shapes Quick Reference

| Endpoint | Success Shape |
|----------|---------------|
| Create / Get single | `{ _id, ...fields }` |
| List (simple) | `{ data: [...] }` |
| List (paginated) | `{ data: [...], pagination: { page, pageSize, totalCount } }` |
| Delete / Archive | `{ success: true }` |
| Error | `{ error: "message" }` |
