import { describe, it, expect } from "vitest";
import { getGlmUsage } from "../../open-sse/services/usage/glm.js";

describe("CD sync fixes (GLM usage)", () => {
  it("getGlmUsage returns clean error when API key is missing", async () => {
    const res = await getGlmUsage("", "glm", null);
    expect(res.message).toMatch(/not available/i);
  });
});
