import { describe, expect, it } from "vitest";
import { transformToOllama } from "../../open-sse/utils/ollamaTransform.js";

const encoder = new TextEncoder();

// Build an SSE body whose content is `text`, then split the raw bytes so the
// cut lands `cutInto` bytes INTO `marker`'s UTF-8 sequence (e.g. 你 = E4 BD A0,
// cutInto 1 = split after E4). JSON.stringify leaves non-ASCII as raw bytes,
// so the marker's encoded form appears verbatim in the payload.
function chunkedResponse(text, marker, cutInto) {
  const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;
  const bytes = encoder.encode(payload);
  const markerBytes = encoder.encode(marker);
  let at = -1;
  outer: for (let i = 0; i <= bytes.length - markerBytes.length; i++) {
    for (let j = 0; j < markerBytes.length; j++) {
      if (bytes[i + j] !== markerBytes[j]) continue outer;
    }
    at = i;
    break;
  }
  expect(at).toBeGreaterThanOrEqual(0);
  const cut = at + cutInto;
  expect(cut).toBeGreaterThan(0);
  expect(cut).toBeLessThan(bytes.length);
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, cut));
      controller.enqueue(bytes.slice(cut));
      controller.close();
    },
  }));
}

async function readContent(response) {
  const raw = await response.text();
  return raw.trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((frame) => frame.message?.content || "")
    .join("");
}

// Regression: the Ollama-compatibility response transform rebuilt a TextDecoder
// for every network chunk, so any multi-byte UTF-8 character straddling a chunk
// boundary decoded as U+FFFD and the client received mangled text (CJK answers
// and emoji are the common victims).
describe("transformToOllama: multi-byte characters split across chunks", () => {
  it.each([
    ["你好世界", "你", 1],
    ["你好世界 🚀", "🚀", 1],
    ["accentué", "é", 1],
  ])("keeps the content intact when a character is split (%s)", async (text, marker, cutInto) => {
    const out = await readContent(transformToOllama(chunkedResponse(text, marker, cutInto), "test"));
    expect(out).toBe(text);
  });

  it("still terminates the stream with a done frame", async () => {
    const out = await transformToOllama(chunkedResponse("你好", "你", 1), "test").text();
    expect(out).toContain('"done":true');
  });
});
