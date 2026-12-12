import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { ObjectId } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const mongo = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongo.getUri("halo-meeting-tests");
process.env.NODE_ENV = "test";
process.env.ALLOW_INSECURE_DEV_AUTH = "true";
process.env.INTERNAL_API_SECRET = "";
const { connectDB, disconnectDB, getDB } = await import("../src/config/db.js");
const { initSocket } = await import("../src/config/socket.js");
const { sameMeetingGroup } = await import("../src/halo/meetings.js");
const { createContextReads } = await import("../src/mcp/context.js");
const { createWorkspaceMcpServer } = await import("../src/mcp/server.js");
const io = initSocket(createServer());
before(async () => {
  await connectDB();
});
after(async () => {
  io.close();
  await disconnectDB();
  await mongo.stop();
});
let roomId: string;
const sockets: FakeSocket[] = [];
class FakeSocket {
  id = new ObjectId().toString();
  data: Record<string, any> = {};
  rooms = new Set<string>();
  connected = true;
  handlers = new Map<string, ((...args: any[]) => void)[]>();
  events: { event: string; data: any }[] = [];
  handshake: { auth: { userId: string; userName: string } };
  broadcast = { emit() {} };
  constructor(userId: string) {
    this.handshake = { auth: { userId, userName: userId } };
    io.sockets.sockets.set(this.id, this as any);
    io.sockets.listeners("connection")[0](this as any);
    this.join(this.id);
    sockets.push(this);
  }
  on(event: string, listener: (...args: any[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), listener]);
  }
  emit(event: string, data: any) {
    this.events.push({ event, data });
  }
  to(room: string) {
    return io.to(room).except(this.id);
  }
  join(room: string) {
    this.rooms.add(room);
    const peers = io.sockets.adapter.rooms.get(room) ?? new Set();
    peers.add(this.id);
    io.sockets.adapter.rooms.set(room, peers);
  }
  leave(room: string) {
    this.rooms.delete(room);
    const peers = io.sockets.adapter.rooms.get(room);
    peers?.delete(this.id);
    if (!peers?.size) io.sockets.adapter.rooms.delete(room);
  }
  disconnect() {
    this.connected = false;
  }
  async send(event: string, data: any) {
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`No acknowledgement for ${event}`)),
        5000,
      );
      for (const listener of this.handlers.get(event) ?? [])
        listener(data, (result: any) => {
          clearTimeout(timer);
          resolve(result);
        });
    });
  }
  command(action: string, input: Record<string, unknown> = {}) {
    return this.send("meeting:command", { roomId, action, ...input });
  }
}
// Socket.IO's adapter emits through the namespace; route to our application socket doubles.
const originalEmit = io.to.bind(io);
// Adapter broadcast calls Client internals that fake sockets deliberately don't implement.
io.sockets.adapter.broadcast = function (packet: any, options: any) {
  const target = [...sockets].filter(
    (socket) =>
      (!options.rooms.size ||
        [...options.rooms].some((room: any) => socket.rooms.has(room))) &&
      ![...options.except].some((room: any) => socket.rooms.has(room)),
  );
  for (const socket of target) socket.emit(packet.data[0], packet.data[1]);
};
void originalEmit;
beforeEach(async () => {
  for (const socket of sockets.splice(0)) {
    for (const listener of socket.handlers.get("disconnecting") ?? [])
      listener();
    for (const room of [...socket.rooms]) socket.leave(room);
    io.sockets.sockets.delete(socket.id);
  }
  for (const name of [
    "projects",
    "channels",
    "halo_whiteboards",
    "halo_workspaces",
    "documents",
    "halo_transcripts",
    "halo_meeting_chat",
  ])
    await getDB().collection(name).deleteMany({});
  const projectId = (
    await getDB()
      .collection("projects")
      .insertOne({
        status: "active",
        deletedAt: null,
        members: ["host", "guest", "third"].map((userId) => ({
          userId,
          role: "member",
        })),
      })
  ).insertedId.toString();
  const id = (
    await getDB()
      .collection("channels")
      .insertOne({ projectId, isArchived: false, type: "public" })
  ).insertedId.toString();
  roomId = `halo-channel:${id}`;
});
async function file(owner = "host", type = "design") {
  const channel = await getDB()
    .collection("channels")
    .findOne({ _id: new ObjectId(roomId.split(":")[1]) });
  return (
    await getDB()
      .collection("documents")
      .insertOne({
        projectId: channel!.projectId,
        type,
        name: `Shared ${type}`,
        ownerId: owner,
        collaborators: [{ userId: owner, access: "admin" }],
        sharing: { visibility: "private" },
        content: {},
        deletedAt: null,
        updatedAt: new Date().toISOString(),
      })
  ).insertedId.toString();
}
async function join(userId: string) {
  const socket = new FakeSocket(userId);
  assert.equal(
    (await socket.send("halo-join", { roomId, protocolVersion: 2 })).ok,
    true,
  );
  return socket;
}

test("native meeting files grant edit access, remain in libraries, and reject unauthorized sharing", async () => {
  const host = await join("host"),
    guest = await join("guest");
  const id = await file();
  assert.equal(
    (await guest.command("document-share", { documentId: id })).ok,
    false,
  );
  assert.equal(
    (await host.command("document-share", { documentId: id })).ok,
    true,
  );
  const record = await getDB()
    .collection("documents")
    .findOne({ _id: new ObjectId(id) });
  assert.ok(
    record!.collaborators.some(
      (member: any) => member.userId === "guest" && member.access === "edit",
    ),
  );
  assert.ok(record!.savedBy.includes("guest"));
  assert.equal((await guest.command("sync")).workspace.active.id, id);
  await host.command("document-close");
  assert.equal((await guest.command("sync")).workspace.active, null);
  const persisted = await getDB()
    .collection("documents")
    .findOne({ _id: new ObjectId(id) });
  assert.ok(persisted!.savedBy.includes("guest"));
});

test("active file grants follow the current session and cannot cross projects", async () => {
  const { shareMeetingFile, meetingWorkspace } =
    await import("../src/halo/workspaces.js");
  const id = await file();
  await shareMeetingFile(roomId, roomId, "first", "host", ["host"], id);
  const later = await meetingWorkspace(roomId, roomId, "first", "guest", [
    "host",
    "guest",
  ]);
  assert.equal(later.active?.id, id);
  let record = await getDB()
    .collection("documents")
    .findOne({ _id: new ObjectId(id) });
  assert.ok(record!.savedBy.includes("guest"));
  await getDB().collection("documents").updateOne({ _id: new ObjectId(id) }, { $pull: { collaborators: { userId: "guest" } } } as any);
  const revoked = await meetingWorkspace(roomId, roomId, "first", "guest", ["host", "guest"]);
  assert.equal(revoked.active, null, "sync must not silently regrant a revoked collaborator");
  const nextCall = await meetingWorkspace(roomId, roomId, "second", "third", [
    "host",
    "third",
  ]);
  assert.equal(nextCall.active, null);
  record = await getDB()
    .collection("documents")
    .findOne({ _id: new ObjectId(id) });
  assert.ok(!record!.savedBy.includes("third"));
  await getDB()
    .collection("documents")
    .updateOne(
      { _id: new ObjectId(id) },
      { $set: { projectId: new ObjectId().toString() } },
    );
  await assert.rejects(
    shareMeetingFile(roomId, roomId, "second", "host", ["host"], id),
  );
});

test("waiting room requires host admission; locked meetings and removed users cannot rejoin", async () => {
  const host = await join("host");
  await host.command("settings", { waitingRoom: true });
  const guest = new FakeSocket("guest");
  const waiting = await guest.send("halo-join", { roomId, protocolVersion: 2 });
  assert.equal(waiting.admission, "waiting");
  assert.equal(guest.rooms.has(roomId), false);
  assert.equal((await guest.command("sync")).ok, false);
  assert.equal((await host.command("sync")).waiting[0].userId, "guest");
  assert.equal((await host.command("admit", { userId: "guest" })).ok, true);
  await guest.send("halo-join", { roomId, protocolVersion: 2 });
  assert.ok(guest.rooms.has(roomId));
  assert.equal((await guest.command("settings", { locked: true })).ok, false);
  assert.equal((await host.command("remove", { userId: "guest" })).ok, true);
  assert.equal(
    (await guest.send("halo-join", { roomId, protocolVersion: 2 })).ok,
    false,
  );
  await host.command("settings", { locked: true });
  assert.equal(
    (
      await new FakeSocket("third").send("halo-join", {
        roomId,
        protocolVersion: 2,
      })
    ).ok,
    false,
  );
});

test("breakouts isolate media, file references, chat and captions; saved files keep native access", async () => {
  const host = await join("host"),
    guest = await join("guest");
  const mainId = await file();
  await host.command("document-share", { documentId: mainId });
  await host.command("breakouts", { names: ["Planning", "Review"] });
  const groupId = (await host.command("sync")).state.groups[0].id;
  await host.command("assign", { userId: "guest", groupId });
  assert.equal(sameMeetingGroup(roomId, "host", "guest"), false);
  assert.equal((await guest.command("sync")).workspace.active, null);
  const breakoutId = await file("guest", "notebook");
  await guest.command("document-share", { documentId: breakoutId });
  await guest.command("chat", {
    id: "private-chat-id",
    text: "Private breakout message",
  });
  await guest.command("caption", {
    id: "private-caption-id",
    text: "Private breakout speech",
  });
  const main = await host.command("sync");
  assert.equal(main.workspace.active.id, mainId);
  assert.equal(main.chat.length, 0);
  assert.equal(main.transcript.length, 0);
  await host.command("assign", { userId: "host", groupId });
  assert.equal(sameMeetingGroup(roomId, "host", "guest"), true);
  const joined = await host.command("sync");
  assert.equal(joined.workspace.active.id, breakoutId);
  assert.equal(joined.chat.length, 1);
  await guest.command("return-main");
  assert.equal((await guest.command("sync")).workspace.active.id, mainId);
});

test("AI meeting reads derive the current session/group and cannot inspect other breakouts", async () => {
  const host = await join("host"), guest = await join("guest");
  const hostReads = createContextReads("host"), guestReads = createContextReads("guest");
  const main = await hostReads.meetingScope(roomId);
  await host.command("breakouts", { names: ["Private"] });
  const groupId = (await host.command("sync")).state.groups[0].id;
  await host.command("assign", { userId: "guest", groupId });
  await guest.command("chat", { id: "context-private-chat", text: "Breakout secret" });
  await guest.command("caption", { id: "context-private-caption", text: "Private speech" });
  const input = { roomId, sessionId: main.sessionId, stream: "chat" as const };
  assert.equal((await hostReads.meeting(input)).data.length, 0);
  assert.equal((await guestReads.meeting(input)).data[0].text, "Breakout secret");
  const source = (await guestReads.meeting(input)).data[0].uri;
  const server = createWorkspaceMcpServer("guest");
  const client = new Client({ name: "meeting-context", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const resource = await client.readResource({ uri: source });
    assert.match(JSON.stringify(resource), /Breakout secret/);
    await guest.command("return-main");
    await assert.rejects(client.readResource({ uri: source }));
    await host.command("assign", { userId: "guest", groupId });
  } finally {
    await client.close();
    await server.close();
  }
  assert.equal((await guestReads.meeting({ ...input, stream: "transcript" })).data[0].text, "Private speech");
  assert.deepEqual((await guestReads.meetingScope(roomId)).participants.map(person => person.userId), ["guest"]);
  await assert.rejects(createContextReads("third").meeting(input), /Join the meeting/);
  await assert.rejects(guestReads.meeting({ ...input, sessionId: "old-session" }), /session changed/);
  await guest.command("return-main");
  assert.equal((await guestReads.meeting(input)).data.length, 0);
  await host.command("remove", { userId: "guest" });
  await assert.rejects(guestReads.meeting(input), /Join the meeting/);
});

test("recording requires unanimous current consent and stops on any roster change", async () => {
  const host = await join("host"),
    guest = await join("guest");
  assert.equal((await guest.command("record-request")).ok, false);
  await host.command("record-request");
  assert.equal((await host.command("record-start")).ok, false);
  await guest.command("record-consent", { allowed: true });
  assert.equal((await host.command("record-start")).ok, true);
  await join("third");
  assert.equal((await host.command("sync")).state.recording, null);
  await host.command("record-request");
  await guest.command("record-consent", { allowed: false });
  assert.equal((await host.command("sync")).state.recording, null);
});

test("host restrictions are authoritative and hand state survives sync", async () => {
  const host = await join("host"),
    guest = await join("guest");
  await guest.command("hand", { raised: true });
  assert.equal(
    (await host.command("sync")).state.participants.find(
      (p: any) => p.userId === "guest",
    ).handRaised,
    true,
  );
  await host.command("transfer-host", { userId: "guest" });
  assert.equal((await host.command("mute", { userId: "guest" })).ok, false);
  assert.equal((await guest.command("mute", { userId: "host" })).ok, true);
});

test("a reconnect resumes its breakout rather than leaking audio into the main room", async () => {
  const host = await join("host"),
    guest = await join("guest");
  await host.command("settings", { waitingRoom: true });
  await host.command("breakouts", { names: ["Private"] });
  const groupId = (await host.command("sync")).state.groups[0].id;
  await host.command("assign", { userId: "guest", groupId });
  for (const listener of guest.handlers.get("disconnecting") ?? []) listener();
  for (const room of [...guest.rooms]) guest.leave(room);
  io.sockets.sockets.delete(guest.id);
  const reconnected = await join("guest");
  assert.ok(reconnected.rooms.has(roomId));
  assert.equal(
    (await reconnected.command("sync")).state.participants.find(
      (participant: any) => participant.userId === "guest",
    ).groupId,
    groupId,
  );
  assert.equal(sameMeetingGroup(roomId, "host", "guest"), false);
});

test("an automatic resume into an ended session fails closed", async () => {
  const host = await join("host");
  const sessionId = (await host.command("sync")).state.sessionId;
  await host.send("halo-leave", { roomId });
  const guest = new FakeSocket("guest");
  const result = await guest.send("halo-join", {
    roomId,
    protocolVersion: 2,
    resume: { sessionId, groupId: "old-breakout" },
  });
  assert.equal(result.ok, false);
  assert.equal(guest.rooms.has(roomId), false);
  assert.match(result.message, /assignment changed/);
});

test("chat retries are idempotent and conflicting operation IDs are rejected", async () => {
  const host = await join("host"),
    guest = await join("guest");
  const input = { id: "retry-message-id", text: "One durable message" };
  assert.equal((await host.command("chat", input)).ok, true);
  assert.equal((await host.command("chat", input)).ok, true);
  assert.equal(
    (await host.command("chat", { ...input, text: "Another message" })).ok,
    false,
  );
  assert.equal((await guest.command("chat", input)).ok, false);
  assert.equal((await host.command("sync")).chat.length, 1);
});

test("recording stops when the recorder transfers to another tab", async () => {
  const host = await join("host"),
    guest = await join("guest");
  await host.command("record-request");
  await guest.command("record-consent", { allowed: true });
  await host.command("record-start");
  const replacement = await join("host");
  assert.equal((await replacement.command("sync")).state.recording, null);
});


test("meeting typing identifies the actor, excludes other rooms, and never persists drafts", async () => {
  const host = await join("host"), guest = await join("guest"), third = await join("third");
  await host.command("breakouts", { names: ["Private"] });
  const state = (await host.command("sync")).state;
  await host.command("assign", { userId: "third", groupId: state.groups[0].id });
  guest.events.length = 0; third.events.length = 0;
  assert.equal((await host.command("typing", { active: true, userName: "Fake", text: "Do not send a draft" })).ok, true);
  const event = guest.events.find((entry) => entry.event === "meeting:typing")!.data;
  assert.equal(event.userId, "host"); assert.equal(event.userName, "host"); assert.equal(event.active, true);
  assert.equal(event.text, undefined);
  assert.equal(third.events.some((entry) => entry.event === "meeting:typing"), false);
  assert.equal(await getDB().collection("halo_meeting_chat").countDocuments(), 0);
  await host.command("typing", { active: false });
  assert.equal(guest.events.filter((entry) => entry.event === "meeting:typing").at(-1)!.data.active, false);
});
