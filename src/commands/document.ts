import { ObjectId, type ClientSession, type Document } from "mongodb";
import { z } from "zod";
import { getDB, withTransaction } from "../config/db.js";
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
import {
  documentEditSchema,
  applyNativeEdit,
  boundedJson,
  seedNative,
  validateContent,
} from "./documentContent.js";
import {
  withCollabCommand,
  type CollabKind,
} from "../collab/notebookCollab.js";

const id = z
  .string()
  .regex(/^[a-f\d]{24}$/i)
  .transform((value) => value.toLowerCase());
const name = z.string().max(250).trim().min(1);
const common = { projectId: id, operationId: z.string().uuid() };
const target = { ...common, id };
const reviewed = { ...target, revision: z.number().int().min(0) };
const content = z
  .unknown()
  .refine(
    (value) =>
      boundedJson(value) &&
      Buffer.byteLength(JSON.stringify(value)) <= 7 * 1024 * 1024,
    "Invalid document content",
  );
export const documentCommandSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...common,
      type: z.literal("document.create"),
      kind: z.enum(["notebook", "design", "workflow"]),
      name,
      content: content.optional(),
      clientId: z.string().min(1).max(200).optional(),
    })
    .strict(),
  z.object({ ...reviewed, type: z.literal("document.rename"), name }).strict(),
  z
    .object({
      ...reviewed,
      type: z.literal("document.replace-content"),
      content,
      name: name.optional(),
    })
    .strict(),
  z
    .object({
      ...reviewed,
      type: z.literal("document.sharing"),
      visibility: z.enum(["private", "project", "public"]).optional(),
      generalAccess: z.enum(["view", "edit"]).optional(),
      addToCollab: z.boolean().optional(),
      collaborators: z
        .array(
          z
            .object({
              userId: z.string().min(1).max(200),
              access: z.enum(["view", "edit", "admin"]),
            })
            .strict(),
        )
        .max(100)
        .optional(),
    })
    .strict(),
  z
    .object({
      ...reviewed,
      type: z.literal("document.pin"),
      pinned: z.boolean(),
    })
    .strict(),
  z.object({ ...reviewed, type: z.literal("document.delete") }).strict(),
  z
    .object({
      ...target,
      type: z.literal("document.star"),
      starred: z.boolean(),
    })
    .strict(),
  z
    .object({ ...target, type: z.literal("document.save"), saved: z.boolean() })
    .strict(),
  z
    .object({
      ...target,
      type: z.literal("document.content"),
      target: z.enum(["document", "task"]).default("document"),
      baseSequence: z.number().int().min(0),
      revision: z.number().int().min(0).optional(),
      edit: documentEditSchema,
    })
    .strict(),
]);
type Command = z.infer<typeof documentCommandSchema>;
export type DocumentActor = CommandActor & { email?: string };
export type DocumentResult = {
  document: Document;
  event: string;
  contentChange?: unknown;
  sequence?: number;
  versionId?: string;
  created?: boolean;
  target?: string;
  sharingOpened?: boolean;
};
type DocumentOutcome = DocumentResult & {
  replayed: boolean;
  receiptId: string;
  broadcast?: { seq: number; update: Uint8Array };
};
type ContentPreview = {
  alreadyApplied: boolean;
  before?: unknown;
  after?: unknown;
};

function parse(input: unknown): Command {
  const parsed = documentCommandSchema.safeParse(input);
  if (!parsed.success)
    throw ApiError.badRequest(
      parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    );
  if (
    parsed.data.type === "document.sharing" &&
    !["visibility", "generalAccess", "addToCollab", "collaborators"].some(
      (key) => key in parsed.data,
    )
  )
    throw ApiError.badRequest("Choose a sharing change");
  return parsed.data;
}
export function documentSummary(
  record: Document,
  userId: string,
): Document & { _id: string } {
  return {
    _id: record._id.toString(),
    projectId: record.projectId,
    type: record.type,
    name: record.name,
    ownerId: record.ownerId,
    revision: record.revision ?? 0,
    pinned: record.pinned ?? false,
    starred: record.starredBy?.includes(userId) ?? false,
    isSavedByMe:
      record.ownerId === userId || (record.savedBy?.includes(userId) ?? false),
    updatedAt: record.updatedAt,
    deleted: !!record.deletedAt,
  };
}
export async function authorizedDocument(
  id: string,
  projectId: string | undefined,
  actorId: string,
  mode: "read" | "write" | "admin" | "owner" = "read",
  session?: ClientSession,
  includeDeleted = false,
) {
  if (!/^[a-f\d]{24}$/i.test(id))
    throw ApiError.badRequest("Invalid document ID");
  const record = await getDB()
    .collection("documents")
    .findOne(
      {
        _id: new ObjectId(id),
        ...(projectId ? { projectId } : {}),
        ...(!includeDeleted ? { deletedAt: null } : {}),
      },
      { session },
    );
  if (!record || !["notebook", "design", "workflow"].includes(record.type))
    throw ApiError.notFound("Document not found");
  await assertActiveProject(
    record.projectId,
    actorId,
    mode !== "read",
    session,
  );
  const owner = record.ownerId === actorId,
    collaborator = record.collaborators?.find(
      (member: { userId: string }) => member.userId === actorId,
    );
  const shared = ["project", "public"].includes(record.sharing?.visibility);
  const allowed =
    mode === "owner"
      ? owner
      : mode === "admin"
        ? owner || collaborator?.access === "admin"
        : mode === "write"
          ? owner ||
            ["edit", "admin"].includes(collaborator?.access) ||
            (shared && record.sharing?.generalAccess === "edit")
          : owner || !!collaborator || shared;
  if (!allowed) throw ApiError.forbidden("No document access");
  return record;
}
async function authorize(
  command: Command,
  actor: DocumentActor,
  session?: ClientSession,
  read = false,
) {
  if (command.type === "document.create") {
    const project = await assertActiveProject(
      command.projectId,
      actor.id,
      !read,
      session,
    );
    if (!read) assertProjectRole(project, actor.id, "documents");
    return null;
  }
  if (command.type === "document.content" && command.target === "task") {
    const task = await getDB()
      .collection("tasks")
      .findOne(
        {
          _id: new ObjectId(command.id),
          projectId: command.projectId,
          deletedAt: null,
        },
        { session },
      );
    if (!task) throw ApiError.notFound("Task not found");
    const project = await assertActiveProject(
      command.projectId,
      actor.id,
      !read,
      session,
    );
    if (!read) assertProjectRole(project, actor.id, "tasks");
    return { ...task, type: "task" };
  }
  const mode =
    read || ["document.star", "document.save"].includes(command.type)
      ? "read"
      : command.type === "document.delete"
        ? "owner"
        : ["document.sharing", "document.pin"].includes(command.type)
          ? "admin"
          : "write";
  if (!read && ["document.star", "document.save"].includes(command.type))
    await assertActiveProject(command.projectId, actor.id, true, session);
  return authorizedDocument(
    command.id,
    command.projectId,
    actor.id,
    mode,
    session,
    command.type === "document.delete" && read,
  );
}
function revision(command: Command, record: Document | null) {
  if (
    "revision" in command &&
    command.type !== "document.content" &&
    command.revision !== (record?.revision ?? 0)
  )
    throw ApiError.conflict(
      "This document changed. Refresh and review the latest version",
    );
}
async function sharing(
  record: Document,
  command: Extract<Command, { type: "document.sharing" }>,
  actor: DocumentActor,
  session?: ClientSession,
) {
  const project = await assertActiveProject(
    command.projectId,
    actor.id,
    true,
    session,
  );
  const owner = project.members?.find(
    (member) => member.userId === record.ownerId,
  );
  const ownerEntry = {
    userId: record.ownerId,
    name: owner?.name ?? record.ownerName ?? "Owner",
    email: owner?.email ?? "",
    avatar: owner?.avatar ?? null,
    access: "admin",
  };
  const requested = command.collaborators ?? record.collaborators ?? [];
  if (
    new Set(requested.map((item: { userId: string }) => item.userId)).size !==
    requested.length
  )
    throw ApiError.badRequest("Duplicate collaborator");
  const collaborators = [ownerEntry];
  for (const item of requested) {
    if (item.userId === record.ownerId) continue;
    const member = project.members?.find(
      (member) => member.userId === item.userId,
    );
    if (!member)
      throw ApiError.badRequest("Collaborators must belong to this project");
    collaborators.push({
      userId: member.userId,
      name: member.name ?? "Teammate",
      email: member.email ?? "",
      avatar: member.avatar ?? null,
      access: item.access,
    });
  }
  const visibility =
    command.visibility ?? record.sharing?.visibility ?? "private";
  const result = {
    ...record.sharing,
    ...(command.addToCollab !== undefined
      ? { addToCollab: command.addToCollab }
      : {}),
    visibility,
    generalAccess:
      visibility === "private"
        ? "view"
        : (command.generalAccess ?? record.sharing?.generalAccess ?? "view"),
  };
  const allowed = new Set(collaborators.map((item) => item.userId));
  return {
    sharing: result,
    collaborators,
    ...(visibility === "private"
      ? {
          savedBy: (record.savedBy ?? []).filter((userId: string) =>
            allowed.has(userId),
          ),
        }
      : {}),
  };
}

export async function previewDocumentCommand(
  input: unknown,
  actor: DocumentActor,
) {
  const command = parse(input);
  await authorize(command, actor, undefined, true);
  const prior = await commandReceipt<DocumentResult>(command, actor);
  if (prior)
    return {
      command,
      alreadyApplied: true,
      document: prior.value.document,
      receiptId: prior.receiptId,
    };
  const record = await authorize(command, actor);
  revision(command, record);
  if (command.type === "document.content")
    return { command, ...(await contentCommand(command, actor, true)) };
  if (
    command.type === "document.create" ||
    command.type === "document.replace-content"
  )
    validateContent(
      command.type === "document.create" ? command.kind : record!.type,
      command.content ?? {},
    );
  if (command.type === "document.replace-content" && record?.collab?.enabled)
    throw ApiError.conflict(
      "Live content must be edited through document.content",
    );
  const after =
    command.type === "document.sharing"
      ? await sharing(record!, command, actor)
      : command;
  return {
    command,
    alreadyApplied: false,
    before: record ? documentSummary(record, actor.id) : null,
    after,
  };
}

function contentCommand(
  command: Extract<Command, { type: "document.content" }>,
  actor: DocumentActor,
  preview: true,
): Promise<ContentPreview>;
function contentCommand(
  command: Extract<Command, { type: "document.content" }>,
  actor: DocumentActor,
  preview: false,
): Promise<DocumentOutcome>;
async function contentCommand(
  command: Extract<Command, { type: "document.content" }>,
  actor: DocumentActor,
  preview: boolean,
): Promise<ContentPreview | DocumentOutcome> {
  await authorize(command, actor, undefined, true);
  const prior = await commandReceipt<DocumentResult>(command, actor);
  if (prior)
    return { ...prior.value, replayed: true, receiptId: prior.receiptId };
  await authorize(command, actor);
  const stored = await authorize(command, actor, undefined, true);
  const kind = stored!.type as CollabKind;
  return withCollabCommand(command.id, kind, async (state) => {
    let broadcast: { seq: number; update: Uint8Array } | undefined;
    const transform = async (session?: ClientSession) => {
      const record = (await authorize(command, actor, session))!;
      if (state.schemaVersion !== 1)
        throw ApiError.conflict(
          "This document requires a newer content adapter",
        );
      if (state.seq !== command.baseSequence)
        throw ApiError.conflict(
          "Document content changed. Read the current sequence and retry",
        );
      if (!state.seq && command.revision !== (record.revision ?? 0))
        throw ApiError.conflict(
          "Legacy content changed. Supply the document revision you reviewed",
        );
      if (!state.seq && command.edit.kind === "native-update")
        throw ApiError.conflict(
          "Initialize this document through its native editor or a typed content command before applying native updates",
        );
      if (
        !state.seq &&
        (kind === "task"
          ? record.descriptionCollab?.enabled
          : record.collab?.enabled)
      )
        throw ApiError.conflict("Live document state is unavailable");
      state.reset();
      if (!state.seq)
        seedNative(
          state.doc,
          kind,
          kind === "task"
            ? { description: record.description ?? [] }
            : (record.content ?? {}),
        );
      const change = applyNativeEdit(
        state.doc,
        kind,
        command.edit,
        command.operationId,
      );
      return { record, change };
    };
    if (preview) {
      const { record, change } = await transform();
      return {
        alreadyApplied: false,
        before: {
          sequence: state.seq,
          ...(kind === "task"
            ? { _id: command.id, title: record.title }
            : documentSummary(record, actor.id)),
        },
        after: change,
      };
    }
    const outcome = await runRecordedCommand<DocumentResult>(
      command,
      actor,
      async (session) => {
        const { record, change } = await transform(session);
        broadcast = await state.persist(
          session,
          actor.id,
          `command:${actor.id}:${command.operationId}`,
        );
        const now = new Date().toISOString(),
          versionId = new ObjectId().toString();
        await getDB()
          .collection(kind === "task" ? "tasks" : "documents")
          .updateOne(
            { _id: new ObjectId(command.id), deletedAt: null },
            {
              $set: { updatedAt: now },
              ...(kind !== "task"
                ? {
                    $push: {
                      versions: {
                        $each: [
                          {
                            id: versionId,
                            timestamp: now,
                            userId: actor.id,
                            userName: actor.name,
                            action: "edited",
                            sequence: broadcast.seq,
                          },
                        ],
                        $slice: -50,
                      },
                    },
                  }
                : {}),
            } as Document,
            { session },
          );
        const document =
          kind === "task"
            ? {
                _id: command.id,
                projectId: command.projectId,
                type: "task",
                title: record.title,
                revision: record.revision ?? 0,
                updatedAt: now,
              }
            : { ...documentSummary(record, actor.id), updatedAt: now };
        return {
          value: {
            document,
            event: "content",
            contentChange: change,
            sequence: broadcast.seq,
            versionId,
            target: command.target,
          },
          resourceId: command.id,
          revision: broadcast.seq,
        };
      },
    );
    if (outcome.replayed) await authorize(command, actor, undefined, true);
    return {
      ...outcome.value,
      replayed: outcome.replayed,
      receiptId: outcome.receiptId,
      ...(outcome.replayed ? {} : { broadcast }),
    };
  });
}

export async function executeDocumentCommand(
  input: unknown,
  actor: DocumentActor,
) {
  const command = parse(input);
  await authorize(command, actor, undefined, true);
  if (command.type === "document.content")
    return contentCommand(command, actor, false);
  const outcome = await runRecordedCommand<DocumentResult>(
    command,
    actor,
    async (session) => {
      let record = await authorize(command, actor, session);
      let sharingOpened = false;
      revision(command, record);
      const now = new Date().toISOString(),
        versionId = new ObjectId().toString();
      if (command.type === "document.create") {
        const initial = validateContent(command.kind, command.content ?? {});
        if (command.clientId) {
          const existing = await getDB().collection("documents").findOne(
            {
              projectId: command.projectId,
              ownerId: actor.id,
              type: command.kind,
              clientId: command.clientId,
              deletedAt: null,
            },
            { session },
          );
          if (existing) {
            if (
              existing.name !== command.name ||
              JSON.stringify(existing.content ?? {}) !== JSON.stringify(initial)
            )
              throw ApiError.conflict(
                "This local draft already has a cloud document. Reopen it before creating another copy",
              );
            return {
              value: {
                document: documentSummary(existing, actor.id),
                event: "created",
                created: false,
              },
              resourceId: existing._id.toString(),
              revision: existing.revision ?? 0,
            };
          }
        }
        const created = {
          projectId: command.projectId,
          type: command.kind,
          name: command.name,
          content: initial,
          ownerId: actor.id,
          ownerName: actor.name,
          collaborators: [
            {
              userId: actor.id,
              name: actor.name,
              email: actor.email ?? "",
              access: "admin",
            },
          ],
          sharing: { visibility: "private", generalAccess: "view" },
          savedBy: [actor.id],
          starredBy: [],
          pinned: false,
          revision: 1,
          versions: [
            {
              id: versionId,
              timestamp: now,
              userId: actor.id,
              userName: actor.name,
              action: "created",
            },
          ],
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          ...(command.clientId ? { clientId: command.clientId } : {}),
        };
        const inserted = await getDB()
          .collection("documents")
          .insertOne(created, { session });
        record = { ...created, _id: inserted.insertedId };
      } else {
        let updates: Document = {},
          personal = false;
        if (command.type === "document.rename")
          updates = { name: command.name };
        if (command.type === "document.replace-content") {
          if (record!.collab?.enabled)
            throw ApiError.conflict(
              "Live content must be edited through document.content",
            );
          updates = {
            content: validateContent(record!.type, command.content),
            ...(command.name !== undefined ? { name: command.name } : {}),
          };
        }
        if (command.type === "document.sharing") {
          updates = await sharing(record!, command, actor, session);
          sharingOpened =
            record!.sharing?.visibility === "private" &&
            updates.sharing.visibility !== "private";
        }
        if (command.type === "document.pin")
          updates = { pinned: command.pinned };
        if (command.type === "document.delete") updates = { deletedAt: now };
        if (
          command.type === "document.star" ||
          command.type === "document.save"
        ) {
          personal = true;
          const field =
              command.type === "document.star" ? "starredBy" : "savedBy",
            desired =
              command.type === "document.star"
                ? command.starred
                : command.saved;
          const current = record![field] ?? [];
          updates[field] = desired
            ? [...new Set([...current, actor.id])]
            : current.filter((id: string) => id !== actor.id);
        }
        const version = {
          id: versionId,
          timestamp: now,
          userId: actor.id,
          userName: actor.name,
          action:
            command.type === "document.rename"
              ? "renamed"
              : command.type === "document.sharing"
                ? "shared"
                : "edited",
        };
        record = await getDB()
          .collection("documents")
          .findOneAndUpdate(
            {
              _id: record!._id,
              projectId: command.projectId,
              deletedAt: null,
              ...(personal
                ? {}
                : record!.revision === undefined
                  ? { revision: { $exists: false } }
                  : { revision: record!.revision }),
            },
            {
              $set: { ...updates, updatedAt: now },
              ...(!personal
                ? {
                    $inc: { revision: 1 },
                    $push: { versions: { $each: [version], $slice: -50 } },
                  }
                : {}),
            } as Document,
            { session, returnDocument: "after" },
          );
        if (!record)
          throw ApiError.conflict("This document changed. Refresh and retry");
      }
      return {
        value: {
          document: documentSummary(record!, actor.id),
          event: command.type.split(".")[1],
          versionId,
          sharingOpened,
          ...(command.type === "document.create" ? { created: true } : {}),
        },
        resourceId: record!._id.toString(),
        revision: record!.revision ?? 0,
      };
    },
  );
  // A receipt never grants access after document-level revocation/transfer.
  if (outcome.replayed)
    await authorizedDocument(
      outcome.value.document._id,
      command.projectId,
      actor.id,
      "read",
      undefined,
      command.type === "document.delete",
    );
  return {
    ...outcome.value,
    replayed: outcome.replayed,
    receiptId: outcome.receiptId,
  };
}

/** Existing native editors send sequence-guarded derived snapshots. They do not
 * advance metadata revisions or create large command receipts per keystroke. */
export async function saveDocumentSnapshot(
  id: string,
  actor: DocumentActor,
  content: unknown,
  snapshotSeq: unknown,
) {
  return withTransaction(async (session) => {
    const record = await authorizedDocument(
      id,
      undefined,
      actor.id,
      "write",
      session,
    );
    if (!record.collab?.enabled)
      throw ApiError.conflict("Document is not live");
    if (!Number.isSafeInteger(snapshotSeq) || (snapshotSeq as number) < 0)
      throw ApiError.conflict(
        "This file now uses live editing. Refresh the page to keep editing.",
      );
    const value = validateContent(record.type, content);
    await getDB()
      .collection("projects")
      .updateOne(
        { _id: new ObjectId(record.projectId) },
        { $inc: { commandFence: 1 } },
        { session },
      );
    const now = new Date().toISOString();
    const result = await getDB()
      .collection("documents")
      .updateOne(
        {
          _id: record._id,
          deletedAt: null,
          $or: [
            { "collab.snapshotSeq": { $exists: false } },
            { "collab.snapshotSeq": { $lte: snapshotSeq } },
          ],
        },
        {
          $set: {
            content: value,
            "collab.snapshotSeq": snapshotSeq,
            updatedAt: now,
          },
        },
        { session },
      );
    return { success: true, applied: !!result.matchedCount, updatedAt: now };
  });
}
