/**
 * ──────────────────────────────────────────────────────────────────────────────
 *  Frontend Socket.IO Setup
 *  Drop this file into your React project (e.g. src/lib/socket.ts)
 *  Install: npm install socket.io-client
 * ──────────────────────────────────────────────────────────────────────────────
 */

import { io, Socket } from "socket.io-client";

const SOCKET_URL = "http://localhost:3001";

// ─── Types ───────────────────────────────────────────────────────────────────

interface Message {
  _id: string;
  projectId: string;
  channelId: string | null;
  conversationId: string | null;
  senderId: string;
  senderName: string;
  senderEmail: string;
  senderAvatar: string | null;
  content: string;
  type: string;
  threadId: string | null;
  replyCount: number;
  reactions: { emoji: string; userId: string; userName: string }[];
  editedAt: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Channel {
  _id: string;
  projectId: string;
  name: string;
  description: string;
  type: string;
  createdBy: string;
  isDefault: boolean;
  isArchived: boolean;
  members: string[];
}

interface Invitation {
  _id: string;
  projectId: string;
  projectName: string;
  invitedBy: { userId: string; name: string; email: string };
  invitee: { email: string; userId: string | null };
  role: string;
  status: string;
}

// ─── Socket instance ─────────────────────────────────────────────────────────

let socket: Socket | null = null;

export function connectSocket(userId: string, userEmail?: string): Socket {
  if (socket?.connected) return socket;

  socket = io(SOCKET_URL, {
    auth: { userId, userEmail },
    transports: ["websocket", "polling"],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
  });

  socket.on("connect", () => {
    console.log("[socket] connected:", socket!.id);
  });

  socket.on("disconnect", (reason) => {
    console.log("[socket] disconnected:", reason);
  });

  socket.on("connect_error", (err) => {
    console.error("[socket] connection error:", err.message);
  });

  return socket;
}

export function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}

export function getSocket(): Socket {
  if (!socket)
    throw new Error("Socket not connected — call connectSocket() first");
  return socket;
}

// ─── Room helpers ────────────────────────────────────────────────────────────

export function joinProject(projectId: string) {
  getSocket().emit("join-project", projectId);
}

export function leaveProject(projectId: string) {
  getSocket().emit("leave-project", projectId);
}

export function joinChannel(channelId: string) {
  getSocket().emit("join-channel", channelId);
}

export function leaveChannel(channelId: string) {
  getSocket().emit("leave-channel", channelId);
}

export function joinConversation(conversationId: string) {
  getSocket().emit("join-conversation", conversationId);
}

export function leaveConversation(conversationId: string) {
  getSocket().emit("leave-conversation", conversationId);
}

export function joinThread(threadId: string) {
  getSocket().emit("join-thread", threadId);
}

export function leaveThread(threadId: string) {
  getSocket().emit("leave-thread", threadId);
}

// ─── Typing indicators ──────────────────────────────────────────────────────

let typingTimer: ReturnType<typeof setTimeout> | null = null;

export function sendTyping(target: {
  channelId?: string;
  conversationId?: string;
  threadId?: string;
}) {
  getSocket().emit("typing", target);

  if (typingTimer) clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    getSocket().emit("stop-typing", target);
    typingTimer = null;
  }, 3000);
}

export function sendStopTyping(target: {
  channelId?: string;
  conversationId?: string;
  threadId?: string;
}) {
  if (typingTimer) {
    clearTimeout(typingTimer);
    typingTimer = null;
  }
  getSocket().emit("stop-typing", target);
}

// ─── Presence ────────────────────────────────────────────────────────────────

export function getOnlineUsers(): Promise<string[]> {
  return new Promise((resolve) => {
    getSocket().emit("get-online-users", (users: string[]) => {
      resolve(users);
    });
  });
}

// ─── Event listeners ─────────────────────────────────────────────────────────
//
// Usage:  onNewMessage((msg) => { ... })
//         Returns an unsubscribe function: const unsub = onNewMessage(cb); unsub();

type Unsubscribe = () => void;

// Messages
export function onNewMessage(cb: (message: Message) => void): Unsubscribe {
  getSocket().on("new-message", cb);
  return () => getSocket().off("new-message", cb);
}

export function onMessageUpdated(cb: (message: Message) => void): Unsubscribe {
  getSocket().on("message-updated", cb);
  return () => getSocket().off("message-updated", cb);
}

export function onMessageDeleted(
  cb: (data: {
    _id: string;
    channelId: string | null;
    conversationId: string | null;
  }) => void,
): Unsubscribe {
  getSocket().on("message-deleted", cb);
  return () => getSocket().off("message-deleted", cb);
}

export function onMessageReactionUpdated(
  cb: (message: Message) => void,
): Unsubscribe {
  getSocket().on("message-reaction-updated", cb);
  return () => getSocket().off("message-reaction-updated", cb);
}

export function onThreadReply(
  cb: (data: { threadId: string; message: Message }) => void,
): Unsubscribe {
  getSocket().on("thread-reply", cb);
  return () => getSocket().off("thread-reply", cb);
}

// Channels
export function onChannelCreated(cb: (channel: Channel) => void): Unsubscribe {
  getSocket().on("channel-created", cb);
  return () => getSocket().off("channel-created", cb);
}

export function onChannelUpdated(cb: (channel: Channel) => void): Unsubscribe {
  getSocket().on("channel-updated", cb);
  return () => getSocket().off("channel-updated", cb);
}

export function onChannelArchived(
  cb: (data: { _id: string }) => void,
): Unsubscribe {
  getSocket().on("channel-archived", cb);
  return () => getSocket().off("channel-archived", cb);
}

export function onChannelMemberAdded(
  cb: (data: { channelId: string; userId?: string; channel?: Channel }) => void,
): Unsubscribe {
  getSocket().on("channel-member-added", cb);
  return () => getSocket().off("channel-member-added", cb);
}

export function onChannelMemberRemoved(
  cb: (data: { channelId: string; userId?: string }) => void,
): Unsubscribe {
  getSocket().on("channel-member-removed", cb);
  return () => getSocket().off("channel-member-removed", cb);
}

// Conversations
export function onConversationCreated(
  cb: (conversation: any) => void,
): Unsubscribe {
  getSocket().on("conversation-created", cb);
  return () => getSocket().off("conversation-created", cb);
}

// Invitations
export function onInvitationReceived(
  cb: (invitation: Invitation) => void,
): Unsubscribe {
  getSocket().on("invitation-received", cb);
  return () => getSocket().off("invitation-received", cb);
}

export function onInvitationSent(
  cb: (invitation: Invitation) => void,
): Unsubscribe {
  getSocket().on("invitation-sent", cb);
  return () => getSocket().off("invitation-sent", cb);
}

export function onInvitationResponse(
  cb: (invitation: Invitation) => void,
): Unsubscribe {
  getSocket().on("invitation-response", cb);
  return () => getSocket().off("invitation-response", cb);
}

export function onInvitationCancelled(
  cb: (data: { _id: string; projectId?: string }) => void,
): Unsubscribe {
  getSocket().on("invitation-cancelled", cb);
  return () => getSocket().off("invitation-cancelled", cb);
}

// Projects
export function onProjectUpdated(cb: (project: any) => void): Unsubscribe {
  getSocket().on("project-updated", cb);
  return () => getSocket().off("project-updated", cb);
}

export function onProjectDeleted(
  cb: (data: { _id: string }) => void,
): Unsubscribe {
  getSocket().on("project-deleted", cb);
  return () => getSocket().off("project-deleted", cb);
}

export function onMemberJoined(
  cb: (data: { projectId: string; member: any }) => void,
): Unsubscribe {
  getSocket().on("member-joined", cb);
  return () => getSocket().off("member-joined", cb);
}

// Presence
export function onUserOnline(
  cb: (data: { userId: string }) => void,
): Unsubscribe {
  getSocket().on("user-online", cb);
  return () => getSocket().off("user-online", cb);
}

export function onUserOffline(
  cb: (data: { userId: string }) => void,
): Unsubscribe {
  getSocket().on("user-offline", cb);
  return () => getSocket().off("user-offline", cb);
}

// Typing
export function onUserTyping(
  cb: (data: {
    userId: string;
    channelId?: string;
    conversationId?: string;
  }) => void,
): Unsubscribe {
  getSocket().on("user-typing", cb);
  return () => getSocket().off("user-typing", cb);
}

export function onUserStopTyping(
  cb: (data: {
    userId: string;
    channelId?: string;
    conversationId?: string;
  }) => void,
): Unsubscribe {
  getSocket().on("user-stop-typing", cb);
  return () => getSocket().off("user-stop-typing", cb);
}

// ─── React hook example ──────────────────────────────────────────────────────
//
// import { useEffect } from "react";
// import { connectSocket, disconnectSocket, joinProject } from "@/lib/socket";
//
// function useSocket(userId: string, userEmail: string, projectId: string) {
//   useEffect(() => {
//     connectSocket(userId, userEmail);
//     joinProject(projectId);
//     return () => disconnectSocket();
//   }, [userId, userEmail, projectId]);
// }

// ─── React hook: useSocketEvent ──────────────────────────────────────────────
//
// import { useEffect } from "react";
// import { onNewMessage } from "@/lib/socket";
//
// function ChatMessages({ channelId }: { channelId: string }) {
//   useEffect(() => {
//     const unsub = onNewMessage((msg) => {
//       if (msg.channelId === channelId) {
//         // append to message list
//       }
//     });
//     return unsub;
//   }, [channelId]);
// }

// ─── React hook: useTypingIndicator ──────────────────────────────────────────
//
// import { useEffect, useState } from "react";
// import { onUserTyping, onUserStopTyping } from "@/lib/socket";
//
// function useTypingUsers(channelId: string) {
//   const [typingUsers, setTypingUsers] = useState<Set<string>>(new Set());
//
//   useEffect(() => {
//     const unsub1 = onUserTyping((data) => {
//       if (data.channelId === channelId) {
//         setTypingUsers((prev) => new Set(prev).add(data.userId));
//       }
//     });
//     const unsub2 = onUserStopTyping((data) => {
//       if (data.channelId === channelId) {
//         setTypingUsers((prev) => {
//           const next = new Set(prev);
//           next.delete(data.userId);
//           return next;
//         });
//       }
//     });
//     return () => { unsub1(); unsub2(); };
//   }, [channelId]);
//
//   return typingUsers;
// }

// ─── React hook: useOnlinePresence ───────────────────────────────────────────
//
// import { useEffect, useState } from "react";
// import { getOnlineUsers, onUserOnline, onUserOffline } from "@/lib/socket";
//
// function useOnlinePresence() {
//   const [online, setOnline] = useState<Set<string>>(new Set());
//
//   useEffect(() => {
//     getOnlineUsers().then((users) => setOnline(new Set(users)));
//
//     const unsub1 = onUserOnline(({ userId }) => {
//       setOnline((prev) => new Set(prev).add(userId));
//     });
//     const unsub2 = onUserOffline(({ userId }) => {
//       setOnline((prev) => {
//         const next = new Set(prev);
//         next.delete(userId);
//         return next;
//       });
//     });
//     return () => { unsub1(); unsub2(); };
//   }, []);
//
//   return online;
// }
