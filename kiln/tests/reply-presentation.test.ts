import assert from "node:assert/strict";
import test from "node:test";
import { createReplyPresentation } from "../lib/kiln/reply-presentation.ts";

test("reveals buffered text in multiple updates even when the snapshot arrives immediately", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const text = "12345👩‍💻一段需要逐步展开的中文回复".repeat(10);
  const updates: string[] = [];
  const reply = createReplyPresentation(visible => updates.push(visible));
  let completed = false;
  reply.append(text.slice(0, 40));
  reply.append(text.slice(40));
  reply.finish(text, () => { completed = true; });
  assert.equal(updates.length, 0);
  t.mock.timers.tick(32);
  assert.ok(updates[0].startsWith("12345👩‍💻"));
  assert.notEqual(updates[0], text);
  assert.equal(completed, false);
  while (!completed && updates.length < 100) t.mock.timers.tick(32);
  assert.equal(updates.at(-1), text);
  assert.equal(completed, true);
});

test("cancels queued presentation when the conversation is left", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reply = createReplyPresentation(() => assert.fail("Cancelled text was shown"));
  reply.finish("待显示内容", () => assert.fail("Cancelled snapshot was presented"));
  reply.reset();
  t.mock.timers.runAll();
});
