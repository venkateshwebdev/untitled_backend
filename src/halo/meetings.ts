import { randomUUID } from "node:crypto";
import type { Server, Socket } from "socket.io";
import { getDB } from "../config/db.js";
import { ApiError } from "../utils/apiError.js";
import { meetingWorkspace, shareMeetingFile, closeMeetingFile } from "./workspaces.js";

type Participant = {
  userId: string;
  userName: string;
  socketId: string;
  controls: boolean;
  handRaised: boolean;
  groupId: string | null;
};
type Recording = {
  ownerId: string;
  status: "requesting" | "ready" | "recording";
  consents: Record<string, boolean>;
  expiresAt: number;
} | null;
interface Meeting {
  roomId: string;
  sessionId: string;
  hostId: string;
  settings: {
    waitingRoom: boolean;
    locked: boolean;
    allowSharing: boolean;
    whiteboardLocked: boolean;
  };
  participants: Map<string, Participant>;
  waiting: Map<string, Participant>;
  admitted: Set<string>;
  removed: Set<string>;
  groups: { id: string; name: string }[];
  recording: Recording;
  revision: number;
  reconnecting: Map<
    string,
    { groupId: string | null; handRaised: boolean; until: number }
  >;
}
const meetings = new Map<string, Meeting>();
/** Read scope is derived from current membership, never a caller's group ID.
 * Callers also recheck the underlying project's/channel's ACL. */
export function meetingReadScope(roomId: string, userId: string) {
  const meeting = meetings.get(roomId);
  const actor = meeting?.participants.get(userId);
  if (!meeting || !actor) throw ApiError.forbidden("Join the meeting before reading its context");
  return {
    roomId, sessionId: meeting.sessionId, groupId: actor.groupId,
    participants: [...meeting.participants.values()]
      .filter(person => person.groupId === actor.groupId)
      .map(person => ({ userId: person.userId, userName: person.userName })),
  };
}
const recordingTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
function clearRecordingTimer(roomId: string) {
  clearTimeout(recordingTimeouts.get(roomId));
  recordingTimeouts.delete(roomId);
}
const queues = new Map<string, Promise<unknown>>();
const actions = new Set([
  "sync",
  "document-share",
  "document-close",
  "typing",
  "hand",
  "reaction",
  "settings",
  "admit",
  "reject",
  "mute",
  "remove",
  "transfer-host",
  "breakouts",
  "assign",
  "return-main",
  "record-request",
  "record-consent",
  "record-start",
  "record-stop",
  "caption",
  "chat",
]);
export function serializeMeeting<T>(
  roomId: string,
  work: () => Promise<T>,
): Promise<T> {
  const previous = queues.get(roomId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  queues.set(roomId, next);
  void next
    .finally(() => {
      if (queues.get(roomId) === next) queues.delete(roomId);
    })
    .catch(() => {});
  return next;
}
function meetingFor(roomId: string) {
  let meeting = meetings.get(roomId);
  if (!meeting) {
    meeting = {
      roomId,
      sessionId: randomUUID(),
      hostId: "",
      settings: {
        waitingRoom: false,
        locked: false,
        allowSharing: true,
        whiteboardLocked: false,
      },
      participants: new Map(),
      waiting: new Map(),
      admitted: new Set(),
      removed: new Set(),
      groups: [],
      recording: null,
      revision: 0,
      reconnecting: new Map(),
    };
    meetings.set(roomId, meeting);
  }
  return meeting;
}
function publicState(meeting: Meeting) {
  return {
    roomId: meeting.roomId,
    sessionId: meeting.sessionId,
    hostId: meeting.hostId,
    settings: meeting.settings,
    participants: [...meeting.participants.values()].map(
      ({ socketId: _, ...participant }) => participant,
    ),
    groups: meeting.groups,
    recording: meeting.recording,
    revision: meeting.revision,
  };
}
function publish(io: Server, meeting: Meeting) {
  meeting.revision++;
  io.to(meeting.roomId).emit("meeting:state", publicState(meeting));
  const host = meeting.participants.get(meeting.hostId);
  if (host)
    io.to(host.socketId).emit("meeting:waiting", {
      roomId: meeting.roomId,
      users: [...meeting.waiting.values()].map(
        ({ socketId: _, ...user }) => user,
      ),
    });
}
export function sameMeetingGroup(roomId: string, a: string, b: string) {
  const meeting = meetings.get(roomId);
  // Legacy test sockets and clients without meeting metadata still use the lobby.
  return (
    (meeting?.participants.get(a)?.groupId ?? null) ===
    (meeting?.participants.get(b)?.groupId ?? null)
  );
}
export function sharingAllowed(roomId: string, actor: string) {
  const meeting = meetings.get(roomId);
  return !meeting || meeting.hostId === actor || meeting.settings.allowSharing;
}
export function mediaRoster(io: Server, roomId: string) {
  const meeting = meetings.get(roomId);
  if (!meeting) return;
  for (const user of meeting.participants.values())
    io.to(user.socketId).emit("halo-media-roster", {
      roomId,
      sessionId: meeting.sessionId,
      groupId: user.groupId,
      peers: [...meeting.participants.values()]
        .filter(
          (peer) =>
            peer.userId !== user.userId && peer.groupId === user.groupId,
        )
        .map(({ userId, userName }) => ({ userId, userName })),
    });
}
export function requestMeetingAdmission(
  io: Server,
  socket: Socket,
  roomId: string,
  userId: string,
  userName: string,
  resume?: { sessionId: string; groupId: string | null },
) {
  const meeting = meetingFor(roomId);
  const reservation = meeting.reconnecting.get(userId);
  const reserved =
    reservation && reservation.until > Date.now() ? reservation : undefined;
  const previous = meeting.participants.get(userId) ?? reserved;
  if (
    resume &&
    (resume.sessionId !== meeting.sessionId ||
      (resume.groupId !== null && previous?.groupId !== resume.groupId))
  ) {
    if (!meeting.hostId && !meeting.participants.size) meetings.delete(roomId);
    throw ApiError.forbidden(
      "The meeting or your breakout assignment changed. Rejoin the meeting before sharing audio again.",
    );
  }
  if (meeting.removed.has(userId))
    throw ApiError.forbidden("The host removed you from this meeting");
  if (
    meeting.settings.locked &&
    !meeting.participants.has(userId) &&
    !reserved &&
    userId !== meeting.hostId
  )
    throw ApiError.forbidden("The host has locked this meeting");
  const allowed = meeting.admitted.delete(userId);
  if (
    meeting.settings.waitingRoom &&
    meeting.hostId &&
    userId !== meeting.hostId &&
    !meeting.participants.has(userId) &&
    !allowed &&
    (meeting.reconnecting.get(userId)?.until ?? 0) < Date.now()
  ) {
    if (socket.data.haloProtocolVersion !== 2)
      throw ApiError.badRequest(
        "Reload the app before joining a meeting with a waiting room",
      );
    meeting.waiting.set(userId, {
      userId,
      userName,
      socketId: socket.id,
      controls: socket.data.haloProtocolVersion === 2,
      handRaised: false,
      groupId: null,
    });
    publish(io, meeting);
    return "waiting" as const;
  }
  return "admitted" as const;
}
export function joinedMeeting(
  io: Server,
  socket: Socket,
  roomId: string,
  userId: string,
  userName: string,
) {
  const meeting = meetingFor(roomId);
  if (!meeting.hostId) meeting.hostId = userId;
  const previousSocketId = meeting.participants.get(userId)?.socketId;
  const reservation = meeting.reconnecting.get(userId);
  const previous =
    meeting.participants.get(userId) ??
    (reservation && reservation.until > Date.now() ? reservation : undefined);
  meeting.reconnecting.delete(userId);
  meeting.waiting.delete(userId);
  meeting.participants.set(userId, {
    userId,
    userName,
    socketId: socket.id,
    controls: socket.data.haloProtocolVersion === 2,
    handRaised: previous?.handRaised ?? false,
    groupId:
      previous?.groupId &&
      meeting.groups.some((group) => group.id === previous.groupId)
        ? previous.groupId
        : null,
  });
  // Recording stops on a changed roster; new participants cannot be recorded silently.
  if (previousSocketId !== socket.id && meeting.recording) {
    io.to(roomId).emit("meeting:recording-stop", {
      roomId,
      reason:
        "Recording stopped because the participant list changed. Request consent again.",
    });
    clearRecordingTimer(roomId);
    meeting.recording = null;
  }
  publish(io, meeting);
}
export function leftMeeting(
  io: Server,
  socket: Socket,
  roomId: string,
  userId: string,
  disconnected = false,
) {
  const meeting = meetings.get(roomId);
  if (!meeting) return;
  if (meeting.waiting.get(userId)?.socketId === socket.id)
    meeting.waiting.delete(userId);
  if (meeting.participants.get(userId)?.socketId !== socket.id) {
    publish(io, meeting);
    return;
  }
  const leaving = meeting.participants.get(userId)!;
  if (disconnected)
    meeting.reconnecting.set(userId, {
      groupId: leaving.groupId,
      handRaised: leaving.handRaised,
      until: Date.now() + 30000,
    });
  else meeting.reconnecting.delete(userId);
  meeting.participants.delete(userId);
  if (meeting.recording) {
    io.to(roomId).emit("meeting:recording-stop", {
      roomId,
      reason:
        "Recording stopped because a participant left. Request consent again.",
    });
    clearRecordingTimer(roomId);
    meeting.recording = null;
  }
  if (!meeting.participants.size && disconnected) {
    const timer = setTimeout(() => {
      if (meetings.get(roomId) !== meeting || meeting.participants.size) return;
      for (const waiting of meeting.waiting.values())
        io.to(waiting.socketId).emit("meeting:rejected", {
          roomId,
          message: "The meeting ended before you were admitted.",
        });
      meetings.delete(roomId);
    }, 30000);
    timer.unref();
    return;
  }
  if (!meeting.participants.size) {
    for (const waiting of meeting.waiting.values())
      io.to(waiting.socketId).emit("meeting:rejected", {
        roomId,
        message: "The meeting ended before you were admitted.",
      });
    meetings.delete(roomId);
    return;
  }
  if (meeting.hostId === userId)
    meeting.hostId = meeting.participants.keys().next().value!;
  publish(io, meeting);
}
export function leaveAllMeetings(io: Server, socket: Socket, userId: string) {
  for (const meeting of meetings.values()) {
    if (
      meeting.participants.get(userId)?.socketId === socket.id ||
      meeting.waiting.get(userId)?.socketId === socket.id
    )
      leftMeeting(io, socket, meeting.roomId, userId, true);
  }
}

export function registerMeetingHandlers(
  io: Server,
  socket: Socket,
  userId: string,
  assertAccess: (roomId: unknown, userId: string) => Promise<string>,
) {
  let lastReactionAt = 0;
  const rates = new Map<string, { time: number; count: number }>();
  socket.on(
    "meeting:command",
    (value: unknown, ack?: (result: unknown) => void) => {
      const reply = (result: unknown) => {
        if (typeof ack === "function") ack(result);
      };
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        reply({ ok: false, message: "Invalid meeting command" });
        return;
      }
      const input = value as Record<string, unknown>;
      if (
        typeof input.roomId !== "string" ||
        !/^halo-(channel|conversation):[a-f0-9]{24}$/.test(input.roomId) ||
        typeof input.action !== "string" ||
        !actions.has(input.action) ||
        JSON.stringify(input).length > 160000
      ) {
        reply({ ok: false, message: "Invalid meeting command" });
        return;
      }
      const { roomId, action } = input as { roomId: string; action: string };
      const budget = rates.get(action) ?? { time: Date.now(), count: 0 };
      if (Date.now() - budget.time > 10000) {
        budget.time = Date.now();
        budget.count = 0;
      }
      budget.count++;
      rates.set(action, budget);
      if (budget.count > (action === "board" ? 120 : 50)) {
        reply({ ok: false, message: "Please slow down and try again." });
        return;
      }
      void serializeMeeting(roomId, async () => {
        await assertAccess(roomId, userId);
        const meeting = meetings.get(roomId);
        if (!socket.rooms.has(roomId) || !meeting?.participants.has(userId))
          throw ApiError.forbidden(
            "Join the meeting before using its controls",
          );
        const groupId = meeting.participants.get(userId)!.groupId;
        const boardScope = groupId
          ? `${roomId}:breakout:${meeting.sessionId}:${groupId}`
          : roomId;
        const host = meeting.hostId === userId;
        const requireHost = () => {
          if (!host)
            throw ApiError.forbidden("Only the host can use this control");
        };
        if (action === "sync") {
          const [workspace, transcript, chat] = await Promise.all([
            meetingWorkspace(boardScope, roomId, meeting.sessionId, userId, [...meeting.participants.values()].filter((person) => person.groupId === groupId).map((person) => person.userId)),
            getDB()
              .collection("halo_transcripts")
              .find({ roomId, sessionId: meeting.sessionId, groupId })
              .sort({ createdAt: -1, _id: -1 })
              .limit(1000)
              .toArray(),
            getDB()
              .collection("halo_meeting_chat")
              .find({ roomId, sessionId: meeting.sessionId, groupId })
              .sort({ createdAt: -1, _id: -1 })
              .limit(200)
              .toArray(),
          ]);
          return {
            state: publicState(meeting),
            workspace,
            transcript: transcript.reverse(),
            chat: chat.reverse(),
            waiting: host
              ? [...meeting.waiting.values()].map(
                  ({ socketId: _, ...user }) => user,
                )
              : [],
          };
        }
        if (action === "typing") {
          if (typeof input.active !== "boolean") throw ApiError.badRequest("Invalid typing state");
          const actor = meeting.participants.get(userId)!;
          const presence = { roomId, groupId, userId, userName: actor.userName, active: input.active, expiresAt: Date.now() + 4000 };
          for (const participant of meeting.participants.values()) if (participant.userId !== userId && participant.groupId === groupId) io.to(participant.socketId).emit("meeting:typing", presence);
          return {};
        }
        if (action === "document-share" || action === "document-close") {
          if (action === "document-share") {
            await shareMeetingFile(boardScope, roomId, meeting.sessionId, userId, [...meeting.participants.values()].filter((person) => person.groupId === groupId).map((person) => person.userId), input.documentId)
          } else {
            const workspace = await meetingWorkspace(boardScope, roomId, meeting.sessionId, userId, [userId])
            if (!host && workspace.active?.sharedBy !== userId) throw ApiError.forbidden("Only the host or the person sharing can close this file for everyone")
            await closeMeetingFile(boardScope)
          }
          for (const participant of meeting.participants.values()) if (participant.groupId === groupId) io.to(participant.socketId).emit("meeting:workspace", { roomId, groupId })
          return {}
        }
        if (action === "hand") {
          if (typeof input.raised !== "boolean")
            throw ApiError.badRequest("Invalid raised-hand state");
          meeting.participants.get(userId)!.handRaised = input.raised;
        } else if (action === "reaction") {
          if (
            !["👍", "👏", "❤️", "😂", "🎉", "😮"].includes(
              String(input.emoji),
            ) ||
            Date.now() - lastReactionAt < 1000
          )
            throw ApiError.badRequest("Wait a moment before reacting again");
          lastReactionAt = Date.now();
          io.to(roomId).emit("meeting:reaction", {
            roomId,
            userId,
            userName: meeting.participants.get(userId)!.userName,
            emoji: input.emoji,
            id: randomUUID(),
            expiresAt: Date.now() + 8000,
          });
          return {};
        } else if (action === "settings") {
          requireHost();
          for (const key of [
            "waitingRoom",
            "locked",
            "allowSharing",
            "whiteboardLocked",
          ] as const) {
            if (key in input) {
              if (typeof input[key] !== "boolean")
                throw ApiError.badRequest("Invalid meeting setting");
              meeting.settings[key] = input[key];
            }
          }
          if (!meeting.settings.allowSharing)
            for (const participant of meeting.participants.values())
              if (participant.userId !== userId)
                io.to(participant.socketId).emit("meeting:stop-sharing", {
                  roomId,
                });
          if (!meeting.settings.waitingRoom) {
            for (const waiting of meeting.waiting.values()) {
              meeting.admitted.add(waiting.userId);
              io.to(waiting.socketId).emit("meeting:admitted", { roomId });
            }
            meeting.waiting.clear();
          }
        } else if (action === "admit" || action === "reject") {
          requireHost();
          const target = meeting.waiting.get(String(input.userId));
          if (!target)
            throw ApiError.notFound("This person is no longer waiting");
          meeting.waiting.delete(target.userId);
          if (action === "admit") {
            meeting.admitted.add(target.userId);
            io.to(target.socketId).emit("meeting:admitted", { roomId });
          } else
            io.to(target.socketId).emit("meeting:rejected", {
              roomId,
              message: "The host declined your request to join.",
            });
        } else if (
          action === "mute" ||
          action === "remove" ||
          action === "transfer-host"
        ) {
          requireHost();
          const target = meeting.participants.get(String(input.userId));
          if (!target || target.userId === userId)
            throw ApiError.badRequest("Choose another participant");
          if (action === "mute")
            io.to(target.socketId).emit("meeting:mute", { roomId });
          if (action === "transfer-host") meeting.hostId = target.userId;
          if (action === "remove") {
            meeting.removed.add(target.userId);
            const targetSocket = io.sockets.sockets.get(target.socketId);
            io.to(target.socketId).emit("meeting:removed", {
              roomId,
              message: "The host removed you from the meeting.",
            });
            if (targetSocket) {
              await targetSocket.leave(roomId);
              leftMeeting(io, targetSocket, roomId, target.userId);
            }
            io.to(roomId).emit("halo-user-left", {
              roomId,
              userId: target.userId,
            });
          }
        } else if (action === "breakouts") {
          requireHost();
          if (
            [...meeting.participants.values()].some(
              (participant) => !participant.controls,
            )
          )
            throw ApiError.badRequest(
              "Everyone must reload the latest app before using breakout rooms",
            );
          if (
            !Array.isArray(input.names) ||
            input.names.length > 8 ||
            input.names.some(
              (name) =>
                typeof name !== "string" || !name.trim() || name.length > 60,
            )
          )
            throw ApiError.badRequest("Choose up to eight breakout room names");
          if (meeting.recording)
            throw ApiError.badRequest(
              "Stop recording before changing breakout rooms",
            );
          meeting.groups = input.names.map((name) => ({
            id: randomUUID(),
            name: (name as string).trim(),
          }));
          for (const participant of meeting.participants.values())
            participant.groupId = null;
          mediaRoster(io, roomId);
        } else if (action === "assign") {
          requireHost();
          if (meeting.recording)
            throw ApiError.badRequest(
              "Stop recording before moving participants",
            );
          const participant = meeting.participants.get(String(input.userId));
          if (
            !participant ||
            (input.groupId !== null &&
              !meeting.groups.some((group) => group.id === input.groupId))
          )
            throw ApiError.badRequest("Invalid breakout assignment");
          participant.groupId = input.groupId as string | null;
          mediaRoster(io, roomId);
        } else if (action === "return-main") {
          meeting.participants.get(userId)!.groupId = null;
          mediaRoster(io, roomId);
        } else if (action === "record-request") {
          requireHost();
          if (
            [...meeting.participants.values()].some(
              (participant) => !participant.controls,
            )
          )
            throw ApiError.badRequest(
              "Everyone must reload the latest app to consent to recording",
            );
          if ([...meeting.participants.values()].some((p) => p.groupId))
            throw ApiError.badRequest(
              "Bring everyone to the main room before recording",
            );
          if (meeting.recording)
            throw ApiError.badRequest("A recording request is already active");
          meeting.recording = {
            ownerId: userId,
            status: "requesting",
            consents: { [userId]: true },
            expiresAt: Date.now() + 120000,
          };
          if (meeting.participants.size === 1)
            meeting.recording.status = "ready";
          clearRecordingTimer(roomId);
          const request = meeting.recording;
          const timer = setTimeout(() => {
            if (meeting.recording !== request || request.status === "recording")
              return;
            clearRecordingTimer(roomId);
            meeting.recording = null;
            io.to(roomId).emit("meeting:recording-stop", {
              roomId,
              reason:
                "The recording consent request expired. The host can request consent again.",
            });
            publish(io, meeting);
          }, 120000);
          timer.unref();
          recordingTimeouts.set(roomId, timer);
        } else if (action === "record-consent") {
          const recording = meeting.recording;
          if (
            !recording ||
            recording.status === "recording" ||
            recording.expiresAt < Date.now()
          )
            throw ApiError.badRequest("This recording request expired");
          if (input.allowed !== true) {
            io.to(roomId).emit("meeting:recording-stop", {
              roomId,
              reason: "A participant declined recording.",
            });
            clearRecordingTimer(roomId);
            meeting.recording = null;
          } else {
            recording.consents[userId] = true;
            if (
              [...meeting.participants.keys()].every(
                (id) => recording.consents[id],
              )
            )
              recording.status = "ready";
          }
        } else if (action === "record-start") {
          if (
            !meeting.recording ||
            meeting.recording.ownerId !== userId ||
            meeting.recording.status !== "ready" ||
            meeting.recording.expiresAt < Date.now()
          )
            throw ApiError.forbidden(
              "Recording requires current consent from everyone",
            );
          clearRecordingTimer(roomId);
          meeting.recording.status = "recording";
        } else if (action === "record-stop") {
          if (!host && meeting.recording?.ownerId !== userId)
            throw ApiError.forbidden(
              "Only the host or recorder can stop recording",
            );
          io.to(roomId).emit("meeting:recording-stop", {
            roomId,
            reason: "Recording stopped.",
          });
          clearRecordingTimer(roomId);
          meeting.recording = null;
        } else if (action === "caption" || action === "chat") {
          if (
            typeof input.text !== "string" ||
            !input.text.trim() ||
            input.text.length > (action === "chat" ? 4000 : 2000) ||
            typeof input.id !== "string" ||
            !/^[\w-]{8,80}$/.test(input.id)
          )
            throw ApiError.badRequest("Invalid meeting text");
          const text = {
            _id: input.id,
            roomId,
            sessionId: meeting.sessionId,
            userId,
            userName: meeting.participants.get(userId)!.userName,
            text: input.text.trim(),
            createdAt: new Date().toISOString(),
            groupId: meeting.participants.get(userId)!.groupId,
          };
          const collection = getDB().collection<{ _id: string } & typeof text>(
            action === "caption" ? "halo_transcripts" : "halo_meeting_chat",
          );
          const result = await collection.updateOne(
            { _id: text._id },
            { $setOnInsert: text },
            { upsert: true },
          );
          if (!result.upsertedCount) {
            const existing = await collection.findOne({ _id: text._id });
            if (
              !existing ||
              existing.userId !== userId ||
              existing.roomId !== roomId ||
              existing.sessionId !== meeting.sessionId ||
              existing.groupId !== text.groupId ||
              existing.text !== text.text
            ) {
              throw new ApiError(
                409,
                "This text operation ID was already used for another message",
              );
            }
            return { entry: existing };
          }
          if (result.upsertedCount)
            for (const participant of meeting.participants.values())
              if (participant.groupId === text.groupId)
                io.to(participant.socketId).emit(
                  action === "caption" ? "meeting:caption" : "meeting:chat",
                  text,
                );
          return { entry: text };
        } else throw ApiError.badRequest("Unknown meeting control");
        publish(io, meeting);
        return {};
      })
        .then((result) => reply({ ok: true, ...result }))
        .catch((error: unknown) => {
          if (!(error instanceof ApiError))
            console.error("[meeting] command failed", error);
          reply({
            ok: false,
            message:
              error instanceof ApiError
                ? error.message
                : "Meeting control failed. Please retry.",
          });
        });
    },
  );
}
