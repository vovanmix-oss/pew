const TELEGRAM_MAX_LENGTH = 4096;

/** Convert markdown to Telegram-compatible HTML without mutating code spans/blocks */
export function markdownToTelegramHTML(text: string): string {
  let html = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // Protect <pre><code>...</code></pre> and <code>...</code> spans from inline markdown replacements.
  // Use a prefix guaranteed not to appear in the input and free of markdown characters (*, _, ~, [, ], #, `).
  let prefix = "\u0000PEWCODE";
  while (html.includes(prefix)) {
    prefix += "X";
  }
  const placeholders: string[] = [];
  const stash = (fragment: string): string => {
    const idx = placeholders.length;
    placeholders.push(fragment);
    return `${prefix}${idx}\u0000`;
  };

  html = html.replace(/```[^\n`]*\n([\s\S]*?)```/g, (_m, code) =>
    stash(`<pre><code>${(code as string).trimEnd()}</code></pre>`),
  );
  html = html.replace(/`([^`]+)`/g, (_m, code) => stash(`<code>${code as string}</code>`));

  // Stash link href attributes so underscores/asterisks inside URLs aren't turned into <i> tags.
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
    const trimmed = url.trim();
    if (/^(?:https?:\/\/|mailto:|tg:\/\/)/i.test(trimmed)) {
      const safeUrl = trimmed.replace(/"/g, "&quot;");
      const openTag = stash(`<a href="${safeUrl}">`);
      const closeTag = stash("</a>");
      return `${openTag}${label}${closeTag}`;
    }
    return `${label} (${trimmed})`;
  });

  html = html.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  html = html.replace(/(?<!\w)\*(.+?)\*(?!\w)/g, "<i>$1</i>");
  html = html.replace(/(?<!\w)_(.+?)_(?!\w)/g, "<i>$1</i>");
  html = html.replace(/~~(.+?)~~/g, "<s>$1</s>");
  html = html.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>");

  const restoreRe = new RegExp(`${prefix}(\\d+)\u0000`, "g");
  // Restore twice so stashed tags/code inside links or outer wrappers resolve cleanly.
  html = html.replace(restoreRe, (_m, idxStr: string) => placeholders[Number(idxStr)] ?? "");
  html = html.replace(restoreRe, (_m, idxStr: string) => placeholders[Number(idxStr)] ?? "");

  return html;
}

/** Strip markdown formatting for plain text fallback */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[^\n`]*\n([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(?<!\w)\*(.+?)\*(?!\w)/g, "$1")
    .replace(/(?<!\w)_(.+?)_(?!\w)/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/^#{1,6}\s+/gm, "");
}

/** Split a message into chunks that fit Telegram's 4096-char limit */
export function splitMessage(text: string, maxLength = TELEGRAM_MAX_LENGTH - 96): string[] {
  if (text.length <= maxLength) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    let idx = remaining.lastIndexOf("\n\n", maxLength);
    if (idx === -1 || idx < maxLength / 2) idx = remaining.lastIndexOf("\n", maxLength);
    if (idx === -1 || idx < maxLength / 2) idx = maxLength;
    chunks.push(remaining.slice(0, idx));
    remaining = remaining.slice(idx).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Send a reply through Telegram, handling HTML conversion,
 * message splitting, and plain text fallback.
 */
export async function sendReply(
  sendFn: (text: string, parseMode?: "HTML") => Promise<void>,
  response: string,
): Promise<void> {
  const chunks = splitMessage(response);
  for (const chunk of chunks) {
    try {
      await sendFn(markdownToTelegramHTML(chunk), "HTML");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "";
      if (message.includes("can't parse entities")) {
        await sendFn(stripMarkdown(chunk));
      } else {
        throw err;
      }
    }
  }
}
