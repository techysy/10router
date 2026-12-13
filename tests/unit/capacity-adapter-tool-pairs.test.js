/**
 * stripHistoryForContext drops the middle of a long history for a smaller-context adapter
 * model. It must not orphan tool calls: Anthropic-compatible upstreams answer 400 when a
 * tool_result has no tool_use before it, or a tool_use has no tool_result after it.
 */
import { describe, it, expect } from "vitest";
import { stripHistoryForContext } from "../../open-sse/services/capacityAdapter.js";

const text = (role, t) => ({ role, content: [{ type: "text", text: t }] });
const call = (id) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "read", input: {} }] });
const result = (id) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] });

// start + 5 call/result rounds + a final read_image call and its image result (13 messages)
function history() {
  const msgs = [text("user", "start")];
  for (let n = 0; n < 5; n++) msgs.push(call(`T${n}`), result(`T${n}`));
  msgs.push(call("IMG"), result("IMG"));
  return msgs;
}

function assertPaired(msgs) {
  msgs.forEach((m, idx) => {
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type === "tool_result") {
        const prev = msgs[idx - 1]?.content;
        expect(prev?.some((p) => p.type === "tool_use" && p.id === b.tool_use_id)).toBe(true);
      }
      if (b.type === "tool_use") {
        const next = msgs[idx + 1]?.content;
        expect(next?.some((n) => n.type === "tool_result" && n.tool_use_id === b.id)).toBe(true);
      }
    }
  });
}

describe("stripHistoryForContext tool pairing", () => {
  it("keeps the assistant tool_use that the trailing tool_result answers", () => {
    const out = stripHistoryForContext({ messages: history() }, 200000);
    expect(out.messages.length).toBeLessThan(13);
    assertPaired(out.messages);
    expect(out.messages.at(-1)).toEqual(result("IMG"));
  });

  it("drops a head-end tool_use whose tool_result was cut with the middle", () => {
    const out = stripHistoryForContext({ messages: history() }, 200000);
    expect(out.messages.map((m) => m.content[0].id ?? m.content[0].tool_use_id ?? "start"))
      .not.toContain("T2");
  });

  it("pairs OpenAI tool_calls with role:tool results", () => {
    const msgs = [{ role: "user", content: "start" }];
    for (let n = 0; n < 5; n++) {
      msgs.push({ role: "assistant", content: null, tool_calls: [{ id: `T${n}`, type: "function" }] });
      msgs.push({ role: "tool", tool_call_id: `T${n}`, content: "ok" });
    }
    msgs.push({ role: "assistant", content: null, tool_calls: [{ id: "IMG", type: "function" }] });
    msgs.push({ role: "tool", tool_call_id: "IMG", content: "ok" });
    const out = stripHistoryForContext({ messages: msgs }, 200000).messages;
    expect(out.length).toBeLessThan(msgs.length);
    out.forEach((m, idx) => {
      if (m.role === "tool") expect(out[idx - 1].tool_calls.some((c) => c.id === m.tool_call_id)).toBe(true);
      if (m.tool_calls) expect(out[idx + 1]?.tool_call_id).toBe(m.tool_calls[0].id);
    });
  });

  it("still keeps only the trailing user turn for plain text history", () => {
    const msgs = [];
    for (let n = 0; n < 5; n++) msgs.push(text("user", `u${n}`), text("assistant", `a${n}`));
    msgs.push(text("user", "now with an image"));
    const out = stripHistoryForContext({ messages: msgs }, 200000).messages;
    expect(out.at(-1)).toEqual(msgs.at(-1));
    expect(out.length).toBe(7);
  });
});
