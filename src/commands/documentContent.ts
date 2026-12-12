import { createHash } from "node:crypto";
import * as Y from "yjs";
import { BlockNoteEditor, type PartialBlock } from "@blocknote/core";
import { blocksToYDoc, yXmlFragmentToBlocks } from "@blocknote/core/yjs";
import { z } from "zod";
import { ApiError } from "../utils/apiError.js";
import {
  applySceneChange,
  materializeScene,
  type SceneContent,
  type SceneItem,
} from "../collab/scene.js";
import { NOTEBOOK_FRAGMENT, checkUpdate } from "../collab/notebookCollab.js";

const key = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) => !["__proto__", "constructor", "prototype"].includes(value),
    "Invalid content ID",
  );
const text = z.string().max(32000);
const point = z.number().finite().min(-1e7).max(1e7);
const color = z.string().regex(/^(#[a-f\d]{3,8}|transparent)$/i);
const block = z
  .object({
    id: key.optional(),
    type: z
      .enum([
        "paragraph",
        "heading",
        "bulletListItem",
        "numberedListItem",
        "checkListItem",
        "codeBlock",
      ])
      .default("paragraph"),
    text,
    level: z.number().int().min(1).max(3).optional(),
  })
  .strict();
const shape = z
  .object({
    id: key.optional(),
    type: z.enum(["rectangle", "ellipse", "diamond", "text"]),
    x: point,
    y: point,
    width: z.number().finite().positive().max(1e6).default(200),
    height: z.number().finite().positive().max(1e6).default(100),
    text: text.optional(),
    strokeColor: color.default("#1e1e1e"),
    backgroundColor: color.default("transparent"),
    fontSize: z.number().min(8).max(500).default(20),
  })
  .strict();
const patch = z
  .object({
    id: key,
    x: point.optional(),
    y: point.optional(),
    width: z.number().finite().positive().max(1e6).optional(),
    height: z.number().finite().positive().max(1e6).optional(),
    angle: z.number().finite().optional(),
    strokeColor: color.optional(),
    backgroundColor: color.optional(),
    opacity: z.number().min(0).max(100).optional(),
    text: text.optional(),
  })
  .strict();
const json = z
  .unknown()
  .refine(
    (value) => boundedJson(value),
    "Content must be bounded JSON without reserved keys",
  );
const node = z
  .object({
    id: key,
    type: z.string().min(1).max(100).optional(),
    position: z.object({ x: point, y: point }).strict(),
    data: z.record(z.string(), json),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
  })
  .passthrough();
const edge = z
  .object({
    id: key,
    source: key,
    target: key,
    type: z.string().max(100).optional(),
    label: z.string().max(2000).optional(),
    data: z.record(z.string(), json).optional(),
  })
  .passthrough();
export const documentEditSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("blocks"),
      append: z.array(block).max(100).default([]),
      replace: z
        .array(z.object({ id: key, text }).strict())
        .max(100)
        .default([]),
      removeIds: z.array(key).max(100).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("design"),
      add: z.array(shape).max(100).default([]),
      patch: z.array(patch).max(100).default([]),
      removeIds: z.array(key).max(100).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("workflow"),
      nodes: z.array(node).max(100).default([]),
      edges: z.array(edge).max(200).default([]),
      removeNodeIds: z.array(key).max(100).default([]),
      removeEdgeIds: z.array(key).max(200).default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("native-update"),
      update: z.string().max(10 * 1024 * 1024),
      schemaVersion: z.literal(1),
    })
    .strict(),
]);
export type DocumentEdit = z.infer<typeof documentEditSchema>;
let editor: ReturnType<typeof BlockNoteEditor.create> | undefined;
const blockEditor = () => (editor ??= BlockNoteEditor.create({}));

export function boundedJson(
  value: unknown,
  depth = 0,
  budget = { count: 0 },
): boolean {
  if (depth > 30 || ++budget.count > 100000) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value))
    return value.every((item) => boundedJson(item, depth + 1, budget));
  if (typeof value !== "object") return false;
  return Object.entries(value).every(
    ([name, item]) =>
      !["__proto__", "constructor", "prototype"].includes(name) &&
      boundedJson(item, depth + 1, budget),
  );
}
export function validateContent(type: string, value: unknown) {
  if (
    !boundedJson(value) ||
    Buffer.byteLength(JSON.stringify(value)) > 7 * 1024 * 1024 ||
    !value ||
    Array.isArray(value) ||
    typeof value !== "object"
  )
    throw ApiError.badRequest("Invalid document content");
  const content = value as Record<string, unknown>;
  const arrays =
    type === "notebook"
      ? ["blocks"]
      : type === "design"
        ? ["elements"]
        : ["nodes", "edges"];
  if (
    arrays.some(
      (name) => content[name] !== undefined && !Array.isArray(content[name]),
    )
  )
    throw ApiError.badRequest("Invalid native document content");
  return content;
}
function blockDoc(blocks: PartialBlock[]) {
  try {
    return blocksToYDoc(
      blockEditor(),
      blocks.length ? blocks : [{ type: "paragraph", content: "" }],
      NOTEBOOK_FRAGMENT,
    );
  } catch {
    throw ApiError.conflict(
      "This notebook contains unsupported blocks. Use its original editor to preserve them",
    );
  }
}
export function seedNative(
  doc: Y.Doc,
  type: string,
  content: Record<string, unknown>,
) {
  if (type === "notebook" || type === "task") {
    const blocks =
      ((type === "task"
        ? content.description
        : content.blocks) as PartialBlock[]) ?? [];
    const last = blocks.at(-1);
    // Seed the same trailing paragraph as the native editor so read-only peers
    // never invent housekeeping blocks that cannot be synchronized.
    const hasTrailing =
      last?.type === "paragraph" &&
      (!last.content || last.content.length === 0) &&
      !last.children?.length;
    const seeded = blockDoc(
      hasTrailing ? blocks : [...blocks, { type: "paragraph", content: "" }],
    );
    try {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(seeded));
    } finally {
      seeded.destroy();
    }
  } else
    applySceneChange(
      doc,
      type === "design"
        ? {
            elements: (content.elements as SceneItem[]) ?? [],
            files: (content.files as Record<string, unknown>) ?? {},
            appState: (content.appState as Record<string, unknown>) ?? {},
          }
        : {
            nodes: (content.nodes as SceneItem[]) ?? [],
            edges: (content.edges as SceneItem[]) ?? [],
          },
    );
}
export function materializeNative(doc: Y.Doc, type: string) {
  if (type !== "notebook" && type !== "task")
    return materializeScene(doc, type as "design" | "workflow");
  try {
    return {
      blocks: yXmlFragmentToBlocks(
        blockEditor(),
        doc.getXmlFragment(NOTEBOOK_FRAGMENT),
      ),
    };
  } catch {
    throw ApiError.conflict("This notebook requires a newer editor");
  }
}
const stableId = (operationId: string, index: number) =>
  `ai-${operationId}-${index}`;
function blockContainer(
  input: { id?: string; type: string; text: string; level?: number },
  id: string,
) {
  const converted = blockDoc([
    {
      id: input.id ?? id,
      type: input.type,
      content: input.text,
      ...(input.level ? { props: { level: input.level } } : {}),
    } as PartialBlock,
  ]);
  try {
    return (
      (converted.getXmlFragment(NOTEBOOK_FRAGMENT).get(0) as Y.XmlElement).get(
        0,
      ) as Y.XmlElement
    ).clone();
  } finally {
    converted.destroy();
  }
}
function blocksIn(
  group: Y.XmlFragment,
): Map<string, { container: Y.XmlElement; parent: Y.XmlFragment }> {
  const found = new Map<
    string,
    { container: Y.XmlElement; parent: Y.XmlFragment }
  >();
  const visit = (parent: Y.XmlFragment) => {
    for (const child of parent.toArray())
      if (child instanceof Y.XmlElement) {
        const id = child.getAttribute("id");
        if (id) {
          if (found.has(id))
            throw ApiError.conflict("Notebook contains duplicate block IDs");
          found.set(id, { container: child, parent });
        }
        visit(child);
      }
  };
  visit(group);
  return found;
}
function hasTrailingBlock(group: Y.XmlElement) {
  const last = group.length ? group.get(group.length - 1) : null;
  const tail = last instanceof Y.XmlElement ? last.get(0) : null;
  return (
    last instanceof Y.XmlElement &&
    last.length === 1 &&
    tail instanceof Y.XmlElement &&
    tail.nodeName === "paragraph" &&
    tail
      .toArray()
      .every((child) => child instanceof Y.XmlText && child.length === 0)
  );
}
export function applyNativeEdit(
  doc: Y.Doc,
  type: string,
  edit: DocumentEdit,
  operationId: string,
) {
  if (!boundedJson(edit)) throw ApiError.badRequest("Invalid content edit");
  if (edit.kind === "native-update") {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(edit.update) || edit.update.length % 4)
      throw ApiError.badRequest("Update must be base64");
    const bytes = Buffer.from(edit.update, "base64");
    const check = checkUpdate(
      bytes,
      Y.decodeStateVector(Y.encodeStateVector(doc)),
      type as "notebook" | "task" | "design" | "workflow",
    );
    if (!check.ok) throw ApiError.conflict(check.reason);
    Y.applyUpdate(doc, bytes);
    if (doc.store.pendingDs || doc.store.pendingStructs)
      throw ApiError.conflict("Earlier native changes are missing");
    return { kind: edit.kind };
  }
  if (edit.kind === "blocks") {
    if (!["notebook", "task"].includes(type))
      throw ApiError.badRequest("This document is not a notebook");
    const fragment = doc.getXmlFragment(NOTEBOOK_FRAGMENT);
    const group = fragment.get(0);
    if (!(group instanceof Y.XmlElement) || group.nodeName !== "blockGroup")
      throw ApiError.conflict(
        "Notebook structure requires its original editor",
      );
    const existing = blocksIn(fragment);
    const touched = [...edit.replace.map((item) => item.id), ...edit.removeIds];
    if (new Set(touched).size !== touched.length)
      throw ApiError.badRequest("A block may be edited only once per command");
    for (const id of touched)
      if (!existing.has(id)) throw ApiError.notFound("Block not found");
    const removed = new Set(edit.removeIds);
    for (const id of touched) {
      let parent = existing.get(id)!.container.parent;
      while (parent instanceof Y.XmlElement) {
        if (removed.has(parent.getAttribute("id") ?? ""))
          throw ApiError.badRequest(
            "Cannot edit both a block and its removed ancestor",
          );
        parent = parent.parent;
      }
    }
    for (const item of edit.replace) {
      const target = existing.get(item.id)!.container;
      const current = target.get(0);
      if (
        !(current instanceof Y.XmlElement) ||
        ![
          "paragraph",
          "heading",
          "bulletListItem",
          "numberedListItem",
          "checkListItem",
          "codeBlock",
        ].includes(current.nodeName)
      )
        throw ApiError.badRequest("This block needs a native editor update");
      // Preserve block identity, formatting props and nested child blocks.
      const replacement = new Y.XmlElement(current.nodeName);
      for (const [name, value] of Object.entries(current.getAttributes()))
        if (value !== undefined) replacement.setAttribute(name, value);
      const text = new Y.XmlText();
      text.insert(0, item.text);
      replacement.insert(0, [text]);
      target.delete(0, 1);
      target.insert(0, [replacement]);
    }
    for (const id of edit.removeIds) {
      const { container, parent } = existing.get(id)!;
      const at = parent.toArray().indexOf(container);
      if (at < 0)
        throw ApiError.badRequest(
          "Cannot remove both a block and its ancestor",
        );
      parent.delete(at, 1);
    }
    const addedIds = edit.append.map(
      (item, index) => item.id ?? stableId(operationId, index),
    );
    if (
      new Set(addedIds).size !== addedIds.length ||
      addedIds.some((id) => existing.has(id))
    )
      throw ApiError.conflict("Block ID already exists");
    const hasTrailing = hasTrailingBlock(group);
    edit.append.forEach((item, index) =>
      group.insert(group.length - (hasTrailing ? 1 : 0), [
        blockContainer(item, addedIds[index]),
      ]),
    );
    if (!hasTrailingBlock(group)) {
      let trailingIndex = 1000;
      while (
        existing.has(stableId(operationId, trailingIndex)) ||
        addedIds.includes(stableId(operationId, trailingIndex))
      )
        trailingIndex++;
      group.insert(group.length, [
        blockContainer(
          { type: "paragraph", text: "" },
          stableId(operationId, trailingIndex),
        ),
      ]);
    }
    return {
      kind: edit.kind,
      addedIds,
      replacedIds: edit.replace.map((item) => item.id),
      removedIds: edit.removeIds,
    };
  }
  if (edit.kind === "design") {
    if (type !== "design")
      throw ApiError.badRequest("This document is not a design");
    const before = materializeScene(doc, "design"),
      byId = new Map((before.elements ?? []).map((item) => [item.id, item]));
    const touched = [...edit.patch.map((item) => item.id), ...edit.removeIds];
    if (new Set(touched).size !== touched.length)
      throw ApiError.badRequest(
        "An element may be edited only once per command",
      );
    const stamp = parseInt(
      createHash("sha256").update(operationId).digest("hex").slice(0, 7),
      16,
    );
    for (const id of touched)
      if (!byId.has(id) || byId.get(id)!.isDeleted)
        throw ApiError.notFound("Design element not found");
    edit.patch.forEach(({ id, ...patch }) => {
      const old = byId.get(id)!;
      if (patch.text !== undefined && old.type !== "text")
        throw ApiError.badRequest("Text edits require a text element");
      byId.set(id, {
        ...old,
        ...patch,
        ...(patch.text !== undefined
          ? {
              originalText: patch.text,
              height:
                patch.height ??
                Math.max(1, patch.text.split("\n").length) *
                  Number(old.fontSize ?? 20) *
                  Number(old.lineHeight ?? 1.25),
            }
          : {}),
        version: Number(old.version ?? 0) + 1,
        versionNonce: stamp,
        updated: Date.now(),
      });
    });
    edit.removeIds.forEach((id) =>
      byId.set(id, {
        ...byId.get(id)!,
        isDeleted: true,
        version: Number(byId.get(id)!.version ?? 0) + 1,
        versionNonce: stamp,
        updated: Date.now(),
      }),
    );
    const addedIds = edit.add.map(
      (item, index) => item.id ?? stableId(operationId, index),
    );
    if (
      new Set(addedIds).size !== addedIds.length ||
      addedIds.some((id) => byId.has(id))
    )
      throw ApiError.conflict("Element ID already exists");
    edit.add.forEach((item, index) => {
      const { text, fontSize, ...shape } = item;
      if (item.type === "text" && text === undefined)
        throw ApiError.badRequest("Text element needs text");
      byId.set(addedIds[index], {
        ...shape,
        id: addedIds[index],
        index: null,
        angle: 0,
        strokeWidth: 2,
        strokeStyle: "solid",
        fillStyle: "solid",
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        roundness: null,
        seed: stamp + index,
        version: 1,
        versionNonce: stamp,
        isDeleted: false,
        boundElements: null,
        updated: Date.now(),
        link: null,
        locked: false,
        ...(item.type === "text"
          ? {
              text,
              originalText: text,
              fontSize,
              fontFamily: 1,
              textAlign: "left",
              verticalAlign: "top",
              containerId: null,
              autoResize: true,
              lineHeight: 1.25,
              height: Math.max(1, text!.split("\n").length) * fontSize * 1.25,
            }
          : {}),
      });
    });
    applySceneChange(doc, { ...before, elements: [...byId.values()] }, before);
    return {
      kind: edit.kind,
      addedIds,
      patchedIds: edit.patch.map((item) => item.id),
      removedIds: edit.removeIds,
    };
  }
  if (type !== "workflow")
    throw ApiError.badRequest("This document is not a workflow");
  const before = materializeScene(doc, "workflow");
  const nodes = new Map((before.nodes ?? []).map((item) => [item.id, item])),
    edges = new Map((before.edges ?? []).map((item) => [item.id, item]));
  for (const ids of [
    edit.nodes.map((item) => item.id),
    edit.edges.map((item) => item.id),
    edit.removeNodeIds,
    edit.removeEdgeIds,
  ])
    if (new Set(ids).size !== ids.length)
      throw ApiError.badRequest("Duplicate workflow IDs");
  if (
    edit.nodes.some((item) => edit.removeNodeIds.includes(item.id)) ||
    edit.edges.some((item) => edit.removeEdgeIds.includes(item.id))
  )
    throw ApiError.badRequest(
      "Cannot update and remove the same workflow item",
    );
  for (const id of edit.removeNodeIds) {
    if (!nodes.delete(id)) throw ApiError.notFound("Workflow node not found");
  }
  for (const id of edit.removeEdgeIds) {
    if (!edges.delete(id)) throw ApiError.notFound("Workflow edge not found");
  }
  edit.nodes.forEach((item) =>
    nodes.set(item.id, { ...nodes.get(item.id), ...item } as SceneItem),
  );
  edit.edges.forEach((item) =>
    edges.set(item.id, { ...edges.get(item.id), ...item } as SceneItem),
  );
  for (const [id, edge] of edges)
    if (!nodes.has(String(edge.source)) || !nodes.has(String(edge.target))) {
      if (
        edit.removeNodeIds.includes(String(edge.source)) ||
        edit.removeNodeIds.includes(String(edge.target))
      )
        edges.delete(id);
      else throw ApiError.badRequest("Workflow edge endpoints must exist");
    }
  applySceneChange(
    doc,
    { nodes: [...nodes.values()], edges: [...edges.values()] } as SceneContent,
    before,
  );
  return {
    kind: edit.kind,
    nodeIds: edit.nodes.map((item) => item.id),
    edgeIds: edit.edges.map((item) => item.id),
    removedNodeIds: edit.removeNodeIds,
    removedEdgeIds: [...(before.edges ?? [])]
      .filter((item) => !edges.has(item.id))
      .map((item) => item.id),
  };
}
