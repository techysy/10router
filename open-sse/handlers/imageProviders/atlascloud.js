// Atlas Cloud — async submit (/model/generateImage) + /model/prediction/{id} polling
import { sleep, nowSec, POLL_INTERVAL_MS, POLL_TIMEOUT_MS } from "./_base.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";

const BASE_URL = PROVIDER_MEDIA["atlascloud"]?.imageConfig?.baseUrl;

export default {
  async: true,
  buildUrl: () => `${BASE_URL}/model/generateImage`,
  buildHeaders: (creds) => {
    const key = creds?.apiKey || creds?.accessToken;
    return { "Content-Type": "application/json", "Authorization": `Bearer ${key}` };
  },
  buildBody: (model, body) => {
    const req = { model, prompt: body.prompt };
    // n / size are only forwarded for OpenAI gpt-image models (WIDTHxHEIGHT, same as the OpenAI API);
    // other models use their own size formats, so they get the prompt only.
    if (model.startsWith("openai/")) {
      if (body.n) req.n = body.n;
      if (body.size) req.size = body.size;
    }
    return req;
  },
  async parseResponse(response, { headers }) {
    const submitted = (await response.json())?.data;
    if (!submitted?.id) throw new Error("Atlas Cloud: no prediction id returned");
    const pollUrl = `${BASE_URL}/model/prediction/${submitted.id}`;
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS);
      const r = await fetch(pollUrl, { headers });
      if (!r.ok) throw new Error(`Atlas Cloud status ${r.status}`);
      const s = (await r.json())?.data || {};
      if (s.status === "completed" || s.status === "succeeded") return s;
      if (s.status === "failed") throw new Error(s.error || "Atlas Cloud generation failed");
    }
    throw new Error("Atlas Cloud polling timeout");
  },
  normalize: (responseBody) => {
    const outputs = Array.isArray(responseBody.outputs) ? responseBody.outputs : [];
    return { created: nowSec(), data: outputs.map((url) => ({ url })) };
  },
};
