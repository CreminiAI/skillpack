import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ConversationService } from "../src/runtime/services/conversation.js";
import { continueChannelSession } from "../src/runtime/pi/pi-session-reader.js";

test("conversation service detects feishu platform from channel id", () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillpack-conversations-"));
  const service = new ConversationService(rootDir);

  const [conversation] = service.listConversations(new Set(["feishu-oc_test_chat"]));

  assert.equal(conversation?.channelId, "feishu-oc_test_chat");
  assert.equal(conversation?.platform, "feishu");
});

test("history follows the active branch across compaction and shows image-only prompts", (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "skillpack-history-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const sessionDir = path.join(rootDir, "data", "sessions", "web");
  fs.mkdirSync(sessionDir, { recursive: true });
  const date = "2026-01-01T00:00:00.000Z";
  const header = { type: "session", id: "history", version: 3, timestamp: date, cwd: "/previous/workspace" };
  const message = (id: string, parentId: string | null, role: string, content: unknown, extra = {}) =>
    ({ type: "message", id, parentId, timestamp: date, message: { role, content, ...extra } });
  const content = (text: string) => [{ type: "text", text }];
  const oldFile = path.join(sessionDir, "newer-name.jsonl");
  const latest = path.join(sessionDir, "older-name.jsonl");
  fs.writeFileSync(oldFile, [header, message("stale-file", null, "user", "Older file")].map((item) => JSON.stringify(item)).join("\n"));
  fs.utimesSync(oldFile, new Date(0), new Date(0));
  fs.writeFileSync(latest, [
    header,
    message("system", null, "system", content("Internal system context")),
    message("early", "system", "user", "Before compaction"),
    message("tool", "early", "assistant", [
      { type: "toolCall", id: "call-fixture", name: "fixture_echo", arguments: {} },
    ], { stopReason: "toolUse" }),
    message("result", "tool", "toolResult", content("echo result"), { toolCallId: "call-fixture", isError: false }),
    message("first", "result", "assistant", content("Early reply"), { stopReason: "stop" }),
    message("other", "early", "assistant", content("Abandoned branch"), { stopReason: "stop" }),
    { type: "compaction", id: "compact", parentId: "first", timestamp: date,
      firstKeptEntryId: "first", tokensBefore: 100_000, summary: "Summary for the model" },
    message("image", "compact", "user", [{ type: "image", data: "AQ==", mimeType: "image/png" }]),
    message("retry", "image", "assistant", content("STALE-"), { stopReason: "error" }),
    { type: "context_edit", id: "omit", parentId: "retry", timestamp: date, targetId: "retry", replacement: null },
    message("valid", "omit", "assistant", content("Current reply"), { stopReason: "stop" }),
  ].map((item) => JSON.stringify(item)).join("\n"));

  const service = new ConversationService(rootDir);
  const messages = service.getMessages("web");
  assert.deepEqual(messages.map((entry) => entry.text), [
    "Before compaction", "Early reply", "[Image attachment]", "Current reply",
  ]);
  assert.equal(messages[1].blocks?.[0]?.type, "tool");
  const tool = messages[1].blocks?.[0];
  assert.equal(tool?.type === "tool" && tool.result, "echo result");
  const [summary] = service.listConversations(new Set());
  assert.equal(summary.messageCount, messages.length);
  assert.equal(summary.lastMessagePreview, "Current reply");
  assert.equal(summary.sessionFile, latest);
  assert.equal(continueChannelSession(rootDir, sessionDir).getSessionFile(), latest);
  assert.equal(service.getMessages("web", 1)[0].text, "Current reply");
});
