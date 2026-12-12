import { getIO } from "../config/socket.js";
import { collabRoom, clearCollabWriteCheck } from "../collab/socketHandlers.js";
import { authorizedDocument } from "./document.js";
import { assertCollabAccess } from "../collab/access.js";
import type { CollabKind } from "../collab/notebookCollab.js";
import { processEvent } from "../automation/engine.js";
import type { CommandActor } from "./runtime.js";
import type { Document } from "mongodb";

/** Only hints/broadcasts happen after commit. Transport faults never undo an
 * accepted command, and project-wide hints contain no private file metadata. */
export async function publishDocumentResult(
  result: {
    document?: Document;
    event?: string;
    sequence?: number;
    replayed?: boolean;
    broadcast?: { seq: number; update: Uint8Array };
    created?: boolean;
    sharingOpened?: boolean;
  },
  actor: CommandActor,
) {
  if (result.replayed || !result.document) return;
  const record = result.document,
    kind = record.type as CollabKind,
    id = record._id as string;
  try {
    const io = getIO(),
      room = collabRoom(id, kind);
    io.to(`project:${record.projectId}`).emit("documents-changed", {
      projectId: record.projectId,
    });
    if (kind === "task")
      io.to(`project:${record.projectId}`).emit("task-updated", {
        taskId: id,
        updates: { updatedAt: record.updatedAt },
        updatedBy: actor.id,
      });
    else
      io.to(`doc:${kind}:${id}`)
        .to(room)
        .emit("document-metadata-changed", { docId: id, docType: kind });
    for (const socket of io.sockets.sockets.values()) {
      if (result.event === "sharing" || result.event === "delete")
        clearCollabWriteCheck(socket, kind, id);
      if (![room, `doc:${kind}:${id}`].some((room) => socket.rooms.has(room)))
        continue;
      const userId = socket.data?.userId ?? socket.handshake.auth.userId;
      if (typeof userId !== "string") continue;
      if (result.event === "sharing" || result.event === "delete") {
        clearCollabWriteCheck(socket, kind, id);
        const readable = await authorizedDocument(
          id,
          record.projectId,
          userId,
        ).then(
          () => true,
          () => false,
        );
        const writable =
          readable &&
          (await authorizedDocument(id, record.projectId, userId, "write").then(
            () => true,
            () => false,
          ));
        socket.emit("collab:permissions", {
          kind,
          documentId: id,
          canRead: readable,
          canWrite: writable,
        });
        socket.emit("document-sharing-changed", { docId: id, docType: kind });
        if (!readable) {
          await socket.leave(room);
          await socket.leave(`doc:${kind}:${id}`);
          socket.emit("document-access-revoked", { docType: kind, docId: id });
        }
      }
      if (result.broadcast) {
        const readable = await assertCollabAccess(kind, id, userId).then(
          () => true,
          () => false,
        );
        if (readable)
          socket.emit("collab:update", {
            kind,
            documentId: id,
            update: result.broadcast.update,
            seq: result.broadcast.seq,
          });
      }
    }
  } catch {
    console.warn(
      "[documents] Realtime hint unavailable; refresh accepted state",
    );
  }
  if (result.sharingOpened)
    void processEvent({
      type: "document-shared",
      projectId: record.projectId,
      data: { document: { name: record.name, type: kind, id } },
      userId: actor.id,
      userName: actor.name,
    }).catch(() =>
      console.warn(
        "[documents] Automation hint failed after command acceptance",
      ),
    );
}
