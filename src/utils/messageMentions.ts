import MarkdownIt from "markdown-it";
import { ApiError } from "./apiError.js";

const markdown = new MarkdownIt("commonmark", { html: false })
  .enable("strikethrough")
  .disable("image");
export interface MessageMentions {
  userIds: string[];
  here: boolean;
  recipientIds: string[];
}

/** Resolve against the current server audience, never a client-supplied list.
 * Code samples, escaped text and external links cannot accidentally mention. */
export function resolveMessageMentions(
  content: string,
  audience: readonly string[],
  senderId: string,
): MessageMentions {
  const allowed = new Set(audience);
  const users = new Set<string>();
  let here = false;
  // Legacy share cards render as cards, so their title/URL fields cannot ping.
  try {
    const card = JSON.parse(content);
    if (card?._shareCard === true)
      return { userIds: [], here: false, recipientIds: [] };
  } catch {
    /* Ordinary text is not JSON. */
  }
  for (const block of markdown.parse(content, {})) {
    const children = block.children ?? [];
    for (let index = 0; index < children.length; index++) {
      const token = children[index];
      if (token.type !== "link_open") continue;
      const end = children.findIndex(
        (child, position) => position > index && child.type === "link_close",
      );
      const label = children
        .slice(index + 1, end)
        .map((child) =>
          child.type === "text" || child.type === "code_inline"
            ? child.content
            : "",
        )
        .join("");
      const href = token.attrGet("href") ?? "";
      if (href === "/_mentions/here" && label.toLowerCase() === "@here") {
        here = true;
        continue;
      }
      const match = /^\/_mentions\/users\/([A-Za-z0-9_-]{1,128})$/.exec(href);
      if (!match || !label.startsWith("@") || !label.slice(1).trim()) continue;
      if (!allowed.has(match[1]))
        throw ApiError.badRequest(
          "A mentioned person no longer has access to this conversation",
        );
      users.add(match[1]);
    }
  }
  const recipients = new Set(here ? audience : users);
  recipients.delete(senderId);
  return { userIds: [...users], here, recipientIds: [...recipients] };
}

/** Conversation previews show readable labels rather than serialized IDs/URLs. */
export function messagePreview(content: string): string {
  const parts: string[] = [];
  for (const block of markdown.parse(content, {})) {
    if (block.children)
      parts.push(
        block.children
          .map((token) =>
            ["text", "code_inline"].includes(token.type)
              ? token.content
              : ["hardbreak", "softbreak"].includes(token.type)
                ? " "
                : "",
          )
          .join(""),
      );
    else if (["fence", "code_block"].includes(block.type))
      parts.push(block.content);
  }
  const text = parts.join(" ").replace(/\s+/g, " ").trim();
  return text.slice(0, 100) + (text.length > 100 ? "..." : "");
}
