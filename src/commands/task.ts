import { ObjectId, type ClientSession, type Document } from "mongodb";
import { z } from "zod";
import { getDB, withTransaction } from "../config/db.js";
import type { TriggerType } from "../automation/engine.js";
import {
  assertActiveProject,
  assertProjectRole,
} from "../middleware/projectAccess.js";
import { ApiError } from "../utils/apiError.js";
import {
  commandReceipt,
  runRecordedCommand,
  type CommandActor,
} from "./runtime.js";

const id = z
  .string()
  .regex(/^[a-f\d]{24}$/i)
  .transform((value) => value.toLowerCase());
const status = z.enum([
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "cancelled",
]);
const priority = z.enum(["urgent", "high", "medium", "low", "none"]);
const date = z
  .string()
  .max(40)
  .refine((value) => Number.isFinite(Date.parse(value)), "Invalid due date");
const fields = z
  .object({
    title: z.string().max(500).trim().min(1).optional(),
    status: status.optional(),
    priority: priority.optional(),
    assigneeId: z.string().min(1).max(200).nullable().optional(),
    labelIds: z
      .array(id)
      .max(100)
      .transform((value) => [...new Set(value)])
      .optional(),
    cycleId: id.nullable().optional(),
    dueDate: date.nullable().optional(),
    estimate: z.number().finite().min(0).max(1_000_000).nullable().optional(),
    parentId: id.nullable().optional(),
    sortOrder: z.number().finite().optional(),
    starred: z.boolean().optional(),
  })
  .strict();
const description = z.unknown().refine((value) => {
  try {
    return (
      value !== undefined &&
      Buffer.byteLength(JSON.stringify(value)) <= 7 * 1024 * 1024
    );
  } catch {
    return false;
  }
}, "Description must be bounded JSON");
const restFields = fields
  .extend({
    description: description.optional(),
    descriptionSeq: z.number().int().min(0).optional(),
  })
  .strict();
const common = { projectId: id, operationId: z.string().uuid() };
const target = { ...common, id };
const commentTarget = {
  ...target,
  commentId: id,
  revision: z.number().int().min(1),
};
const content = z.string().max(10000).trim().min(1);
function schema(rest: boolean) {
  return z.discriminatedUnion("type", [
    z
      .object({
        ...common,
        type: z.literal("task.create"),
        fields: fields
          .extend({
            title: z.string().max(500).trim().min(1),
            description: description.optional(),
          })
          .strict(),
      })
      .strict(),
    z
      .object({
        ...target,
        type: z.literal("task.update"),
        revision: z.number().int().min(0),
        changes: rest ? restFields : fields,
      })
      .strict(),
    z
      .object({ ...target, type: z.literal("task.comment.create"), content })
      .strict(),
    z
      .object({
        ...commentTarget,
        type: z.literal("task.comment.update"),
        content,
      })
      .strict(),
    z
      .object({ ...commentTarget, type: z.literal("task.comment.delete") })
      .strict(),
  ]);
}
export const taskCommandSchema = schema(false);
type Command = z.infer<ReturnType<typeof schema>>;
export type TaskRecord = Document & {
  _id: ObjectId;
  projectId: string;
  revision?: number;
};
type TaskResult = {
  task: Document & { _id: string };
  updates: Document;
  events: TriggerType[];
  oldStatus?: string;
  project: { name?: unknown; identifier?: unknown };
  comment?: Document;
};
const tasks = () =>
  getDB().collection<Document & { activity?: Document[] }>("tasks");
const comments = () => getDB().collection("task_comments");

function parse(input: unknown, rest = false): Command {
  const parsed = (rest ? schema(true) : taskCommandSchema).safeParse(input);
  if (!parsed.success)
    throw ApiError.badRequest(
      parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    );
  if (
    parsed.data.type === "task.update" &&
    !Object.keys(parsed.data.changes).some((key) => key !== "descriptionSeq")
  )
    throw ApiError.badRequest("At least one task field is required");
  return parsed.data;
}
export const presentTask = (
  task: Document,
): Document & { _id: string; revision: number } => ({
  ...task,
  _id: task._id.toString(),
  revision: task.revision ?? 0,
});

async function prepare(
  command: Command,
  actor: CommandActor,
  session?: ClientSession,
) {
  const project = await assertActiveProject(
    command.projectId,
    actor.id,
    true,
    session,
  );
  assertProjectRole(project, actor.id, "tasks");
  const task =
    command.type === "task.create"
      ? null
      : await tasks().findOne(
          {
            _id: new ObjectId(command.id),
            projectId: command.projectId,
            deletedAt: null,
          },
          { session },
        );
  if (command.type !== "task.create" && !task)
    throw ApiError.notFound("Task not found");
  const derivedOnly =
    command.type === "task.update" &&
    task!.descriptionCollab?.enabled &&
    "descriptionSeq" in command.changes &&
    Object.keys(command.changes).every((key) =>
      ["description", "descriptionSeq"].includes(key),
    );
  if (
    command.type === "task.update" &&
    !derivedOnly &&
    (task!.revision ?? 0) !== command.revision
  )
    throw ApiError.conflict("This task changed. Refresh and retry your edit");
  const input: Document =
    command.type === "task.create"
      ? { ...command.fields }
      : command.type === "task.update"
        ? { ...command.changes }
        : {};
  if (input.assigneeId !== undefined) {
    const member =
      input.assigneeId === null
        ? null
        : project.members?.find((member) => member.userId === input.assigneeId);
    if (input.assigneeId !== null && !member)
      throw ApiError.badRequest("Assignee must belong to this project");
    input.assigneeName = member?.name ?? null;
    input.assigneeAvatar = member?.avatar ?? null;
  }
  for (const [field, collection] of [
    ["cycleId", "task_cycles"],
    ["parentId", "tasks"],
  ] as const) {
    if (!input[field]) continue;
    if (field === "parentId" && command.type === "task.update") {
      const seen = new Set([command.id]);
      let parent: string | null = input.parentId;
      while (parent) {
        if (seen.has(parent))
          throw ApiError.badRequest("Task parents cannot form a cycle");
        if (seen.size > 100)
          throw ApiError.badRequest("Task nesting is too deep");
        seen.add(parent);
        const ancestor: Document | null = await tasks().findOne(
          {
            _id: new ObjectId(parent),
            projectId: command.projectId,
            deletedAt: null,
          },
          { session, projection: { parentId: 1 } },
        );
        if (!ancestor)
          throw ApiError.badRequest("Parent task must belong to this project");
        parent = ancestor.parentId ?? null;
      }
    } else if (
      !(await getDB()
        .collection(collection)
        .findOne(
          {
            _id: new ObjectId(input[field]),
            projectId: command.projectId,
            deletedAt: null,
          },
          { session },
        ))
    )
      throw ApiError.badRequest(`${field} must belong to this project`);
  }
  if (input.labelIds?.length) {
    const count = await getDB()
      .collection("task_labels")
      .countDocuments(
        {
          _id: {
            $in: input.labelIds.map((value: string) => new ObjectId(value)),
          },
          projectId: command.projectId,
          deletedAt: null,
        },
        { session },
      );
    if (count !== input.labelIds.length)
      throw ApiError.badRequest("Labels must belong to this project");
  }
  if (input.dueDate) input.dueDate = new Date(input.dueDate).toISOString();
  if (
    task?.descriptionCollab?.enabled &&
    input.description !== undefined &&
    !Number.isSafeInteger(input.descriptionSeq)
  )
    throw ApiError.conflict(
      "This description now uses live editing. Refresh the page to keep editing.",
    );
  let comment: Document | null = null;
  if (
    command.type === "task.comment.update" ||
    command.type === "task.comment.delete"
  ) {
    comment = await comments().findOne(
      {
        _id: new ObjectId(command.commentId),
        taskId: command.id,
        projectId: command.projectId,
        deletedAt: null,
      },
      { session },
    );
    if (!comment) throw ApiError.notFound("Comment not found");
    const role = project.members?.find(
      (member) => member.userId === actor.id,
    )?.role;
    if (
      comment.userId !== actor.id &&
      (command.type !== "task.comment.delete" ||
        !["owner", "admin"].includes(role ?? ""))
    )
      throw ApiError.forbidden("You cannot change this comment");
    if (comment.revision !== command.revision)
      throw ApiError.conflict("This comment changed. Refresh and retry");
  }
  return { project, task, input, comment };
}

export async function previewTaskCommand(input: unknown, actor: CommandActor) {
  const command = parse(input);
  const prior = await commandReceipt<TaskResult>(command, actor);
  if (prior)
    return {
      command,
      alreadyApplied: true,
      receiptId: prior.receiptId,
      task: taskSummary(prior.value.task),
    };
  const prepared = await prepare(command, actor);
  return {
    command,
    alreadyApplied: false,
    before: prepared.task ? taskSummary(presentTask(prepared.task)) : null,
    after:
      command.type === "task.create" || command.type === "task.update"
        ? prepared.input
        : {
            action: command.type,
            ...("content" in command ? { content: command.content } : {}),
          },
  };
}
export function taskSummary(task: Document) {
  const keys = [
    "_id",
    "projectId",
    "identifier",
    "title",
    "status",
    "priority",
    "assigneeId",
    "assigneeName",
    "assigneeAvatar",
    "labelIds",
    "cycleId",
    "parentId",
    "dueDate",
    "estimate",
    "starred",
    "sortOrder",
    "creatorId",
    "creatorName",
    "subscriberIds",
    "revision",
    "commentsRevision",
    "createdAt",
    "updatedAt",
    "completedAt",
    "cancelledAt",
  ];
  return Object.fromEntries(
    keys
      .filter((key) => task[key] !== undefined)
      .map((key) => [key, task[key]]),
  );
}

export async function executeTaskCommand(
  input: unknown,
  actor: CommandActor,
  restDescription = false,
) {
  const command = parse(input, restDescription);
  const work = async (
    session: ClientSession,
  ): Promise<{ value: TaskResult; resourceId: string; revision: number }> => {
    const {
      project,
      task,
      input: changes,
      comment,
    } = await prepare(command, actor, session);
    const now = new Date().toISOString(),
      events: TriggerType[] = [];
    let updated: Document,
      updates: Document = {},
      changedComment: Document | undefined;
    if (command.type === "task.create") {
      const sequenced = await getDB()
        .collection("projects")
        .findOneAndUpdate(
          { _id: new ObjectId(command.projectId) },
          { $inc: { taskSequence: 1 } },
          { session, returnDocument: "after" },
        );
      const created: Document = {
        projectId: command.projectId,
        identifier: `${project.taskPrefix || project.identifier || "TSK"}-${sequenced!.taskSequence}`,
        description: null,
        status: "backlog",
        priority: "none",
        assigneeId: null,
        assigneeName: null,
        assigneeAvatar: null,
        labelIds: [],
        cycleId: null,
        dueDate: null,
        estimate: null,
        parentId: null,
        sortOrder: Date.now(),
        starred: false,
        ...changes,
        creatorId: actor.id,
        creatorName: actor.name,
        subscriberIds: [actor.id],
        comments: [],
        activity: [
          {
            userId: actor.id,
            userName: actor.name,
            action: "created",
            timestamp: now,
          },
        ],
        revision: 1,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        completedAt: changes.status === "done" ? now : null,
        cancelledAt: changes.status === "cancelled" ? now : null,
      };
      const result = await tasks().insertOne(created, { session });
      updated = { ...created, _id: result.insertedId };
      events.push("task-created");
    } else if (command.type === "task.update") {
      const { descriptionSeq, ...requested } = changes;
      if (
        task!.descriptionCollab?.enabled &&
        requested.description !== undefined
      ) {
        if ((task!.descriptionCollab.snapshotSeq ?? -1) > descriptionSeq)
          delete requested.description;
        else updates["descriptionCollab.snapshotSeq"] = descriptionSeq;
      }
      const activity: Document[] = [];
      for (const [field, value] of Object.entries(requested)) {
        if (JSON.stringify(task![field]) === JSON.stringify(value)) continue;
        updates[field] = value;
        if (!["sortOrder", "assigneeName", "assigneeAvatar"].includes(field))
          activity.push({
            userId: actor.id,
            userName: actor.name,
            action: "updated",
            field,
            from:
              field === "description"
                ? "(description)"
                : (task![field] ?? null),
            to: field === "description" ? "(description)" : value,
            timestamp: now,
          });
      }
      if (updates.status !== undefined) {
        updates.completedAt = updates.status === "done" ? now : null;
        updates.cancelledAt = updates.status === "cancelled" ? now : null;
        events.push("task-status-changed");
      }
      // Derived live snapshots are not metadata edits, and cannot invalidate a
      // reviewed task version on every keystroke.
      const metadataChanged =
        Object.keys(updates).some(
          (key) =>
            !["description", "descriptionCollab.snapshotSeq"].includes(key),
        ) ||
        (!task!.descriptionCollab?.enabled &&
          updates.description !== undefined);
      const revision = (task!.revision ?? 0) + (metadataChanged ? 1 : 0);
      updates = { ...updates, revision, updatedAt: now };
      updated = (await tasks().findOneAndUpdate(
        {
          _id: task!._id,
          projectId: command.projectId,
          deletedAt: null,
          ...(task!.revision === undefined
            ? { revision: { $exists: false } }
            : { revision: task!.revision }),
        },
        {
          $set: {
            ...updates,
            ...(activity.length
              ? {
                  activity: [...(task!.activity ?? []), ...activity].slice(
                    -100,
                  ),
                }
              : {}),
          },
        },
        { session, returnDocument: "after" },
      ))!;
      if (!updated)
        throw ApiError.conflict(
          "This task changed. Refresh and retry your edit",
        );
    } else {
      if (command.type === "task.comment.create") {
        const created = {
          projectId: command.projectId,
          taskId: command.id,
          userId: actor.id,
          userName: actor.name,
          userAvatar:
            project.members?.find((member) => member.userId === actor.id)
              ?.avatar ?? null,
          content: command.content,
          revision: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
        const inserted = await comments().insertOne(created, { session });
        changedComment = { ...created, _id: inserted.insertedId.toString() };
        events.push("task-comment-added");
      } else {
        const changed = await comments().findOneAndUpdate(
          { _id: comment!._id, revision: command.revision, deletedAt: null },
          {
            $set: {
              ...(command.type === "task.comment.delete"
                ? { deletedAt: now }
                : { content: command.content }),
              updatedAt: now,
            },
            $inc: { revision: 1 },
          },
          { session, returnDocument: "after" },
        );
        if (!changed)
          throw ApiError.conflict("This comment changed. Refresh and retry");
        changedComment = { ...changed, _id: changed._id.toString() };
      }
      updated = (await tasks().findOneAndUpdate(
        { _id: task!._id, deletedAt: null },
        { $set: { updatedAt: now }, $inc: { commentsRevision: 1 } },
        { session, returnDocument: "after" },
      ))!;
      if (!updated) throw ApiError.notFound("Task not found");
      updates = { updatedAt: now, commentsRevision: updated.commentsRevision };
    }
    if (command.type === "task.create" || command.type === "task.update") {
      if (updated.priority === "urgent" && task?.priority !== "urgent")
        events.push("task-priority-urgent");
      if (updated.assigneeId && task && updated.assigneeId !== task.assigneeId)
        events.push("task-assigned");
      if (
        JSON.stringify(updated.labelIds ?? []) !==
        JSON.stringify(task?.labelIds ?? [])
      )
        events.push("task-label-match");
    }
    // A metadata edit must not duplicate megabytes of inline rich text in each
    // receipt. REST hydrates the current task; MCP returns accepted metadata.
    const outputTask = taskSummary(presentTask(updated)) as Document & {
      _id: string;
    };
    const { description: _snapshot, ...notificationUpdates } = updates;
    return {
      value: {
        task: outputTask,
        updates: notificationUpdates,
        events,
        oldStatus: task?.status,
        project: { name: project.name, identifier: project.identifier },
        ...(changedComment ? { comment: changedComment } : {}),
      },
      resourceId: changedComment?._id ?? updated._id.toString(),
      revision: changedComment?.revision ?? updated.revision ?? 0,
    };
  };
  // Sequence-guarded derived snapshots are naturally repeatable. Avoid storing
  // another full rich-text copy in a durable command receipt on every save.
  const snapshotOnly =
    restDescription &&
    command.type === "task.update" &&
    "descriptionSeq" in command.changes &&
    Object.keys(command.changes).every((key) =>
      ["description", "descriptionSeq"].includes(key),
    );
  const outcome = snapshotOnly
    ? await withTransaction(async (session) => {
        await assertActiveProject(command.projectId, actor.id, true, session);
        await getDB()
          .collection("projects")
          .updateOne(
            { _id: new ObjectId(command.projectId) },
            { $inc: { commandFence: 1 } },
            { session },
          );
        const result = await work(session);
        return { value: result.value, replayed: false, receiptId: null };
      })
    : await runRecordedCommand<TaskResult>(command, actor, work);
  return {
    ...outcome.value,
    replayed: outcome.replayed,
    receiptId: outcome.receiptId,
  };
}

export async function listTaskComments(
  taskId: string,
  userId: string,
  after?: string,
  limit = 25,
) {
  if (
    !/^[a-f\d]{24}$/i.test(taskId) ||
    (after && !/^[a-f\d]{24}$/i.test(after)) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw ApiError.badRequest("Invalid comment page");
  taskId = taskId.toLowerCase();
  const task = await tasks().findOne(
    { _id: new ObjectId(taskId), deletedAt: null },
    { projection: { projectId: 1, comments: 1 } },
  );
  if (!task) throw ApiError.notFound("Task not found");
  await assertActiveProject(task.projectId, userId);
  const records = await comments()
    .find({
      taskId,
      projectId: task.projectId,
      deletedAt: null,
      ...(after ? { _id: { $lt: new ObjectId(after) } } : {}),
    })
    .sort({ _id: -1 })
    .limit(limit + 1)
    .toArray();
  return {
    data: records
      .slice(0, limit)
      .map((record) => ({ ...record, _id: record._id.toString() })),
    nextCursor:
      records.length > limit ? records[limit - 1]._id.toString() : null,
    legacy: !after ? (task.comments ?? []) : [],
  };
}
