// Issue #215 (gmplout): capability detection and the degradation layer did not
// recurse into tool outputs. An image handed back BY A TOOL (Claude
// tool_result.content[], Responses function_call_output.output[]) was invisible
// to detectRequiredCapabilities() → the combo never auto-switched to a vision
// member and the image was replaced by a placeholder ("无法读取图片").
//
//   1) combo.js      — detectRequiredCapabilities() only looked at a block's own
//                      `type`, never inside a tool output's payload array.
//   2) modality.js   — filterBlocks() only looked at the top level of
//                      msg.content[], so a nested image was neither recognized
//                      nor replaced with a placeholder.
//   3) combo.js      — a combo whose capable member dies mid-request dropped the
//                      request onto a member that cannot read the media; the
//                      capacity-adapter pool is now a last-resort seat.
import { describe, expect, it } from "vitest";
import { detectRequiredCapabilities, handleComboChat } from "../../open-sse/services/combo.js";
import { stripUnsupportedModalities } from "../../open-sse/translator/concerns/modality.js";
import { getCapabilityFallbackModels } from "../../open-sse/services/capacityAdapter.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// The reporter's reproduction: user asks to look at a picture, the assistant
// calls a tool, the tool answers with the picture.
function claudeToolResultBody() {
  return {
    messages: [
      { role: "user", content: "看图" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "读" },
          { type: "tool_use", id: "tu_1", name: "Read", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: [
              { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
              { type: "text", text: "只输出图中的编号" },
            ],
          },
        ],
      },
    ],
  };
}

describe("issue #215 — capability detection recurses into tool outputs", () => {
  it("counts an image nested in a Claude tool_result", () => {
    const caps = detectRequiredCapabilities(claudeToolResultBody());
    expect(caps.has("vision")).toBe(true);
  });

  it("counts a document nested in a Claude tool_result", () => {
    const body = claudeToolResultBody();
    body.messages[2].content[0].content = [
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBER" } },
    ];
    const caps = detectRequiredCapabilities(body);
    expect(caps.has("pdf")).toBe(true);
  });

  it("ignores a tool_result from an earlier turn (history must not pin a vision model)", () => {
    const body = claudeToolResultBody();
    body.messages.push({ role: "assistant", content: [{ type: "text", text: "编号是 3" }] });
    expect(detectRequiredCapabilities(body).size).toBe(0);
  });

  it("counts an image nested in a Responses function_call_output", () => {
    const body = {
      input: [
        { role: "user", content: [{ type: "input_text", text: "看图" }] },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [
            { type: "input_image", image_url: "data:image/png;base64," + PNG },
            { type: "input_text", text: "只输出图中的编号" },
          ],
        },
      ],
    };
    expect(detectRequiredCapabilities(body).has("vision")).toBe(true);
  });

  it("counts an image nested in a Responses custom_tool_call_output", () => {
    const body = {
      input: [
        { role: "user", content: [{ type: "input_text", text: "看图" }] },
        {
          type: "custom_tool_call_output",
          call_id: "call_1",
          output: [{ type: "input_image", image_url: "data:image/png;base64," + PNG }],
        },
      ],
    };
    expect(detectRequiredCapabilities(body).has("vision")).toBe(true);
  });

  it("needs nothing for a tool_result carrying plain text", () => {
    const body = claudeToolResultBody();
    body.messages[2].content[0].content = [{ type: "text", text: "文件里有三张图" }];
    expect(detectRequiredCapabilities(body).size).toBe(0);
  });
});

describe("issue #215 — modality stripping recurses into tool outputs", () => {
  const NO_VISION = { vision: false, audioInput: true, pdf: true };

  it("replaces an image nested in a Claude tool_result with a placeholder", () => {
    const body = claudeToolResultBody();
    stripUnsupportedModalities(body, FORMATS.CLAUDE, NO_VISION);
    const toolResult = body.messages[2].content[0];
    expect(toolResult.type).toBe("tool_result");
    // The image is gone; the placeholder sits INSIDE the tool result payload.
    expect(toolResult.content).toEqual([
      { type: "text", text: "只输出图中的编号" },
      { type: "text", text: "[image omitted: model has no vision support]" },
    ]);
  });

  it("keeps the tool result block and adds no placeholder to the outer message", () => {
    const body = claudeToolResultBody();
    stripUnsupportedModalities(body, FORMATS.CLAUDE, NO_VISION);
    expect(body.messages[2].content).toHaveLength(1);
    expect(body.messages[2].content[0].type).toBe("tool_result");
  });

  it("replaces an image nested in a Responses function_call_output payload", () => {
    const body = {
      input: [
        { role: "user", content: [{ type: "input_text", text: "看图" }] },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [
            { type: "input_image", image_url: "data:image/png;base64," + PNG },
            { type: "input_text", text: "只输出图中的编号" },
          ],
        },
      ],
    };
    stripUnsupportedModalities(body, FORMATS.OPENAI_RESPONSES, NO_VISION);
    expect(body.input[1].output).toEqual([
      { type: "input_text", text: "只输出图中的编号" },
      { type: "input_text", text: "[image omitted: model has no vision support]" },
    ]);
  });

  it("leaves a nested image alone when the model can read images", () => {
    const body = claudeToolResultBody();
    stripUnsupportedModalities(body, FORMATS.CLAUDE, { vision: true, audioInput: true, pdf: true });
    expect(body.messages[2].content[0].content[0].type).toBe("image");
  });
});

describe("issue #215 — capacity-adapter pool as last-resort seat", () => {
  it("lists only pool models that satisfy every required capability", () => {
    const settings = {
      capacityAdapter: {
        vision: { enabled: true, models: ["cmc/moonshotai/Kimi-K3"] },
        pdf: { enabled: false, models: [] },
      },
    };
    expect(getCapabilityFallbackModels(new Set(["vision"]), settings)).toEqual(["cmc/moonshotai/Kimi-K3"]);
    // A pool model that cannot read images is no vision fallback.
    expect(
      getCapabilityFallbackModels(new Set(["vision"]), {
        capacityAdapter: { vision: { enabled: true, models: ["deepseek/deepseek-chat"] } },
      })
    ).toEqual([]);
    // No required capability → no fallback seats.
    expect(getCapabilityFallbackModels(new Set(), settings)).toEqual([]);
  });

  const mkResult = (status, payload) =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  const okResult = () => mkResult(200, { choices: [{ message: { content: "pong" }, finish_reason: "stop" }] });

  it("keeps the combo's capable member in front and only uses the pool after it fails", async () => {
    const tried = [];
    const handleSingleModel = async (_b, m) => {
      tried.push(m);
      return m === "openai/gpt-4o" ? mkResult(503, { error: { message: "upstream 503" } }) : okResult();
    };
    await handleComboChat({
      body: claudeToolResultBody(),
      models: ["openai/gpt-4o", "deepseek/deepseek-chat"],
      capabilityFallbacks: ["oc/mimo-v2.6-flash-free"],
      handleSingleModel,
      log: { info() {}, warn() {}, error() {} },
      comboName: "issue215",
      comboStrategy: "fallback",
    });
    // The capable member comes first; the pool model takes the seat BEFORE the
    // member that cannot read the image.
    expect(tried).toEqual(["openai/gpt-4o", "oc/mimo-v2.6-flash-free"]);
  });

  it("does not touch the pool model when the capable member answers", async () => {
    const tried = [];
    const handleSingleModel = async (_b, m) => {
      tried.push(m);
      return okResult();
    };
    await handleComboChat({
      body: claudeToolResultBody(),
      models: ["openai/gpt-4o", "deepseek/deepseek-chat"],
      capabilityFallbacks: ["oc/mimo-v2.6-flash-free"],
      handleSingleModel,
      log: { info() {}, warn() {}, error() {} },
      comboName: "issue215-ok",
      comboStrategy: "fallback",
    });
    expect(tried).toEqual(["openai/gpt-4o"]);
  });

  it("a failing pool seat never ends the round — the remaining members still run", async () => {
    const tried = [];
    const handleSingleModel = async (_b, m) => {
      tried.push(m);
      if (m === "openai/gpt-4o") return mkResult(503, { error: { message: "upstream 503" } });
      if (m === "oc/mimo-v2.6-flash-free") return mkResult(400, { error: { message: "bad request" } });
      return okResult();
    };
    await handleComboChat({
      body: claudeToolResultBody(),
      models: ["openai/gpt-4o", "deepseek/deepseek-chat"],
      capabilityFallbacks: ["oc/mimo-v2.6-flash-free"],
      handleSingleModel,
      log: { info() {}, warn() {}, error() {} },
      comboName: "issue215-fail",
      comboStrategy: "fallback",
    });
    expect(tried).toEqual(["openai/gpt-4o", "oc/mimo-v2.6-flash-free", "deepseek/deepseek-chat"]);
  });
});
