import { describe, it, expect } from "vitest";
import {
  markdownToTelegramHTML,
  stripMarkdown,
  splitMessage,
  sendReply,
} from "./format.ts";

describe("markdownToTelegramHTML", () => {
  it("escapes HTML entities", () => {
    expect(markdownToTelegramHTML("a & b < c > d")).toBe(
      "a &amp; b &lt; c &gt; d",
    );
  });

  it("converts bold", () => {
    expect(markdownToTelegramHTML("**bold**")).toBe("<b>bold</b>");
  });

  it("converts italic", () => {
    expect(markdownToTelegramHTML("*italic*")).toBe("<i>italic</i>");
  });

  it("converts inline code", () => {
    expect(markdownToTelegramHTML("`code`")).toBe("<code>code</code>");
  });

  it("converts code blocks", () => {
    const input = "```js\nconst x = 1;\n```";
    expect(markdownToTelegramHTML(input)).toContain("<pre><code>");
    expect(markdownToTelegramHTML(input)).toContain("const x = 1;");
  });

  it("converts links", () => {
    expect(markdownToTelegramHTML("[text](https://example.com)")).toBe(
      '<a href="https://example.com">text</a>',
    );
  });

  it("converts headers to bold", () => {
    expect(markdownToTelegramHTML("# Header")).toBe("<b>Header</b>");
    expect(markdownToTelegramHTML("## Subheader")).toBe("<b>Subheader</b>");
  });

  it("converts strikethrough", () => {
    expect(markdownToTelegramHTML("~~strike~~")).toBe("<s>strike</s>");
  });

  it("does not convert inline markdown or headers inside fenced code blocks", () => {
    const input = [
      "Outside *italic* and **bold**",
      "```python",
      "# comment heading",
      "val = a * b * c",
      "priv = _secret_name_",
      "old = ~~deprecated~~",
      "link = \"[label](https://example.com/a_b)\"",
      "tpl = `nested_tick`",
      "```",
    ].join("\n");
    const html = markdownToTelegramHTML(input);
    expect(html).toContain("Outside <i>italic</i> and <b>bold</b>");
    expect(html).toContain(
      [
        "<pre><code># comment heading",
        "val = a * b * c",
        "priv = _secret_name_",
        "old = ~~deprecated~~",
        "link = \"[label](https://example.com/a_b)\"",
        "tpl = `nested_tick`</code></pre>",
      ].join("\n"),
    );
  });

  it("does not convert inline markdown inside inline code spans or link URLs", () => {
    const input =
      "Run `rm *foo* _bar_ ~~baz~~ [a](https://x.com)` and visit [docs](https://example.com/foo_bar_baz).";
    const html = markdownToTelegramHTML(input);
    expect(html).toBe(
      'Run <code>rm *foo* _bar_ ~~baz~~ [a](https://x.com)</code> and visit <a href="https://example.com/foo_bar_baz">docs</a>.',
    );
  });
});

describe("stripMarkdown", () => {
  it("strips bold", () => {
    expect(stripMarkdown("**bold**")).toBe("bold");
  });

  it("strips italic", () => {
    expect(stripMarkdown("*italic*")).toBe("italic");
  });

  it("strips inline code", () => {
    expect(stripMarkdown("`code`")).toBe("code");
  });

  it("strips code blocks", () => {
    const result = stripMarkdown("```\ncode\n```");
    expect(result).toContain("code");
    expect(result.trim()).toBe("code");
  });

  it("strips links to plain text with url", () => {
    expect(stripMarkdown("[text](https://x.com)")).toBe("text (https://x.com)");
  });

  it("strips headers", () => {
    expect(stripMarkdown("# Title")).toBe("Title");
  });
});

describe("splitMessage", () => {
  it("returns single chunk when under max length", () => {
    const short = "Hello world";
    expect(splitMessage(short)).toEqual([short]);
  });

  it("splits at paragraph boundaries when possible", () => {
    const long = "a".repeat(100) + "\n\n" + "b".repeat(100);
    const max = 150;
    const chunks = splitMessage(long, max);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join("")).toContain("a");
    expect(chunks.join("")).toContain("b");
  });

  it("splits at line boundaries when no paragraph break", () => {
    const text = "a".repeat(200) + "\n" + "b".repeat(50);
    const chunks = splitMessage(text, 150);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });

  it("respects custom maxLength", () => {
    const text = "x".repeat(100);
    expect(splitMessage(text, 50).length).toBeGreaterThanOrEqual(2);
  });
});

describe("sendReply", () => {
  it("sends single chunk when message is short", async () => {
    const sent: string[] = [];
    const sendFn = async (text: string) => {
      sent.push(text);
    };
    await sendReply(sendFn, "**Hello**");
    expect(sent).toEqual(["<b>Hello</b>"]);
  });

  it("falls back to plain text when HTML parse fails", async () => {
    const sent: { text: string; mode?: string }[] = [];
    const sendFn = async (text: string, parseMode?: "HTML") => {
      if (parseMode === "HTML" && text.includes("invalid")) {
        throw new Error("can't parse entities");
      }
      sent.push({ text, mode: parseMode });
    };
    await sendReply(sendFn, "Text with **invalid** <unclosed tag");
    expect(sent.length).toBeGreaterThanOrEqual(1);
    const last = sent[sent.length - 1];
    expect(last.text).toBeDefined();
  });
});
