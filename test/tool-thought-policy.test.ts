import assert from "node:assert/strict";
import test from "node:test";
import { buildToolStepMessages, CANONICAL_WEB_SEARCH_VARIANT } from "../src/shared/tool-schema.js";
import type { ToolStep } from "../src/shared/types.js";

const steps: ToolStep[] = [1, 3, 7].map((stepNo) => ({
  stepNo, toolName: "web_search", arguments: { query: `query-${stepNo}` },
  toolOutput: `receipt-${stepNo}`, preCallThought: `原稿_NATIVE_${stepNo}`,
}));

for (const format of ["inline", "reasoning_content"] as const) {
  test(`tool thought policy ${format}: omit is default and ignores overrides`, () => {
    for (const thoughtPolicy of [undefined, "omit"] as const) {
      const messages = buildToolStepMessages(steps, CANONICAL_WEB_SEARCH_VARIANT, {
        format, thoughtPolicy, preCallThoughts: new Map([[1, "reviewed"]]),
      });
      assert.doesNotMatch(JSON.stringify(messages), /NATIVE|reviewed/);
      assert.deepEqual(messages.filter((message) => message.role === "tool").map((message) => message.content),
        steps.map((step) => step.toolOutput));
    }
  });

  test(`tool thought policy ${format}: reviewed-only never falls back for missing, null or blank values`, () => {
    const overrides = [
      undefined,
      new Map<number, string>(),
      new Map([[1, ""], [3, "  "], [7, "\n"]]),
      [undefined, null, "   "],
    ];
    for (const preCallThoughts of overrides) {
      const messages = buildToolStepMessages(steps, CANONICAL_WEB_SEARCH_VARIANT, {
        format, thoughtPolicy: "reviewed-only", preCallThoughts,
      });
      for (const message of messages.filter((item) => item.tool_calls)) {
        assert.equal(message.content, "");
        assert.equal(message.reasoning_content, undefined);
      }
      assert.doesNotMatch(JSON.stringify(messages), /NATIVE/);
    }
  });

  test(`tool thought policy ${format}: reviewed-only uses step-number maps and positional arrays`, () => {
    for (const preCallThoughts of [new Map([[3, " reviewed middle "]]), [undefined, " reviewed middle "]]) {
      const messages = buildToolStepMessages(steps, CANONICAL_WEB_SEARCH_VARIANT, {
        format, thoughtPolicy: "reviewed-only", preCallThoughts,
      });
      const calls = messages.filter((message) => message.tool_calls);
      assert.equal(calls[0].content, "");
      assert.equal(calls[2].content, "");
      assert.deepEqual(
        { content: calls[1].content, reasoning_content: calls[1].reasoning_content },
        format === "inline"
          ? { content: "<think>\nreviewed middle\n</think>\n", reasoning_content: undefined }
          : { content: "", reasoning_content: "reviewed middle" },
      );
      assert.doesNotMatch(JSON.stringify(messages), /NATIVE/);
    }
  });

  test(`tool thought policy ${format}: native projection is explicit`, () => {
    const messages = buildToolStepMessages(steps, CANONICAL_WEB_SEARCH_VARIANT, { format, thoughtPolicy: "native" });
    assert.match(JSON.stringify(messages), /NATIVE_1/);
  });
}
