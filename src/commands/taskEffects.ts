import { getIO } from "../config/socket.js";
import { processEvent } from "../automation/engine.js";
import type { executeTaskCommand } from "./task.js";
import type { CommandActor } from "./runtime.js";
import { ObjectId } from "mongodb";
import { getDB } from "../config/db.js";

export async function publishTaskResult(
  result: Awaited<ReturnType<typeof executeTaskCommand>>,
  actor: CommandActor,
) {
  if (result.replayed) return;
  const { task } = result;
  // Receipts contain bounded metadata. Load rich context only for legacy
  // consumers that still need a full task (creation hints and automations).
  const stored = result.events.length
    ? await getDB()
        .collection("tasks")
        .findOne({ _id: new ObjectId(task._id), projectId: task.projectId })
        .catch(() => null)
    : null;
  const context = { ...stored, ...task };
  try {
    const io = getIO();
    const event = result.events.includes("task-created")
      ? "task-created"
      : result.comment
        ? "task-comments-updated"
        : "task-updated";
    const payload =
      event === "task-created"
        ? context
        : {
            taskId: task._id,
            updates: result.updates,
            updatedBy: actor.id,
            ...(result.comment ? { commentId: result.comment._id } : {}),
          };
    io.to(`project:${task.projectId}`).emit(event, payload);
    io.to(`task-board:${task.projectId}`).emit(event, payload);
    io.to(`task:${task._id}`).emit(event, payload);
  } catch {
    console.warn("[tasks] Realtime hint unavailable; refresh accepted state");
  }
  // Preserve existing automations, once per newly accepted command. Durable
  // dispatch/recovery remains the separately tracked outbox task.
  for (const type of result.events) {
    void processEvent({
      type,
      projectId: task.projectId,
      data: {
        task: context,
        project: result.project,
        comment: result.comment,
        oldStatus: result.oldStatus,
        newStatus: task.status,
      },
      userId: actor.id,
      userName: actor.name,
    }).catch(() =>
      console.warn("[tasks] Automation hint failed after command acceptance"),
    );
  }
}
