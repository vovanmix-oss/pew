import type { ChatClient } from "./types.ts";

/**
 * Runs `fn` while sending periodic typing indicators on `client` / `conversationId`.
 * Shared by Telegram message handling and cron (same UX, no duplicated timer logic).
 */
export async function withTypingWhile<T>(
  client: ChatClient | undefined,
  conversationId: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!client || !conversationId) {
    return fn();
  }

  const sendTypingOnce = () => {
    client.sendTyping(conversationId).catch(() => {});
  };
  sendTypingOnce();
  const typingTimer: ReturnType<typeof setInterval> = setInterval(sendTypingOnce, 4000);

  try {
    return await fn();
  } finally {
    clearInterval(typingTimer);
  }
}
