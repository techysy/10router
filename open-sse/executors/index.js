import { AntigravityExecutor } from "./antigravity.js";
import { AzureExecutor } from "./azure.js";
import { GeminiCLIExecutor } from "./gemini-cli.js";
import { GithubExecutor } from "./github.js";
import { IFlowExecutor } from "./iflow.js";
import { QoderExecutor } from "./qoder.js";
import { QwenWorkExecutor } from "./qwenwork.js";
import { QODER_CN_GATEWAY_BASE } from "../shared/qoder/constants.js";
import { KiroExecutor } from "./kiro.js";
import { KimchiExecutor } from "./kimchi.js";
import { CodexExecutor } from "./codex.js";
import { CursorExecutor } from "./cursor.js";
import { VertexExecutor } from "./vertex.js";
import { OpenCodeExecutor } from "./opencode.js";
import { OpenCodeGoExecutor } from "./opencode-go.js";
import { OpenCodeZenExecutor } from "./opencode-zen.js";
import { GrokWebExecutor } from "./grok-web.js";
import { GrokCliExecutor } from "./grok-cli.js";
import { PerplexityWebExecutor } from "./perplexity-web.js";
import { OllamaLocalExecutor } from "./ollama-local.js";
import { CommandCodeExecutor } from "./commandcode.js";
import { XiaomiTokenplanExecutor } from "./xiaomi-tokenplan.js";
import { XiaomiMimoExecutor } from "./xiaomi-mimo.js";
import { MimoFreeExecutor } from "./mimo-free.js";
import { CodeBuddyExecutor } from "./codebuddy-cn.js";
import { CodeBuddyIntlExecutor } from "./codebuddy-intl.js";
import { ClineExecutor } from "./cline.js";
import TraeExecutor from "./trae.js";
import ZedExecutor from "./zed.js";
import WindsurfExecutor from "./windsurf.js";
import { DefaultExecutor } from "./default.js";
import { DevinCliExecutor } from "./devin-cli.js";
import { VeoAiFreeWebExecutor } from "./veoaifree-web.js";
import { UcWebExecutor } from "./uc-web.js";
import { ChatGptWebExecutor } from "./chatgpt-web.js";
import { GeminiWebExecutor } from "./gemini-web.js";
import { MuseWebExecutor } from "./muse-web.js";
import { DumateExecutor } from "./dumate.js";
import { LingxiExecutor } from "./lingxi.js";
import { CapyExecutor } from "./capy.js";
import { AmazonQuickExecutor } from "./amazonquick.js";
import { JunieExecutor } from "./junie.js";
import { OrcaTermExecutor } from "./orcaterm.js";
import { AutoclawExecutor } from "./autoclaw.js";
import { AtomCodeExecutor } from "./atomcode.js";
import { ClixadExecutor } from "./clixad.js";
import { FreePiExecutor } from "./freepi.js";
import { LobsterAIExecutor } from "./lobsterai.js";
import { TeleagentExecutor } from "./teleagent.js";
import { PhanthyCodeExecutor } from "./phanthycode.js";

const executors = {
  antigravity: new AntigravityExecutor(),
  azure: new AzureExecutor(),
  capy: new CapyExecutor(),
  amazonquick: new AmazonQuickExecutor(),
  aq: new AmazonQuickExecutor(), // Alias for amazonquick
  junie: new JunieExecutor(),
  orcaterm: new OrcaTermExecutor(),
  autoclaw: new AutoclawExecutor("autoclaw"),
  "autoclaw-cn": new AutoclawExecutor("autoclaw-cn"),
  atomcode: new AtomCodeExecutor(),
  clixad: new ClixadExecutor(),
  freepi: new FreePiExecutor(),
  lobsterai: new LobsterAIExecutor(),
  phanthycode: new PhanthyCodeExecutor(),
  pc: new PhanthyCodeExecutor(), // Alias for phanthycode
  "gemini-cli": new GeminiCLIExecutor(),
  github: new GithubExecutor(),
  iflow: new IFlowExecutor(),
  qoder: new QoderExecutor(),
  "qoder-cn": new QoderExecutor("qoder-cn", QODER_CN_GATEWAY_BASE),
  qwenwork: new QwenWorkExecutor(),
  "qwenwork-cn": new QwenWorkExecutor("qwenwork-cn"),
  kiro: new KiroExecutor(),
  kimchi: new KimchiExecutor(),
  codex: new CodexExecutor(),
  cursor: new CursorExecutor(),
  cu: new CursorExecutor(), // Alias for cursor
  vertex: new VertexExecutor("vertex"),
  "vertex-partner": new VertexExecutor("vertex-partner"),
  opencode: new OpenCodeExecutor(),
  "opencode-go": new OpenCodeGoExecutor(),
  "opencode-zen": new OpenCodeZenExecutor(),
  "grok-web": new GrokWebExecutor(),
  "grok-cli": new GrokCliExecutor(),
  gcli: new GrokCliExecutor(), // Alias
  gb: new GrokCliExecutor(), // Alias (Grok Build)
  "perplexity-web": new PerplexityWebExecutor(),
  "ollama-local": new OllamaLocalExecutor(),
  commandcode: new CommandCodeExecutor(),
  "xiaomi-tokenplan": new XiaomiTokenplanExecutor(),
  "xiaomi-mimo": new XiaomiMimoExecutor(),
  // Same executor, different card: the Desktop-exclusive Preview models are keyed
  // on the model id, so old `xiaomi-mimo/mimo-x-*` combos and new
  // `mimo-desktop/mimo-x-*` ones both land on the account-service route.
  "mimo-desktop": new XiaomiMimoExecutor("mimo-desktop"),
  "mimo-free": new MimoFreeExecutor(),
  mmf: new MimoFreeExecutor(), // Alias for mimo-free
  "codebuddy-cn": new CodeBuddyExecutor(),
  "codebuddy-intl": new CodeBuddyIntlExecutor(),
  cline: new ClineExecutor(),
  cl: new ClineExecutor(),
  trae: new TraeExecutor(),
  "trae-cn": new TraeExecutor("trae-cn"),
  zed: new ZedExecutor(),
  windsurf: new WindsurfExecutor(),
  "devin-cli": new DevinCliExecutor(),
  "veoaifree-web": new VeoAiFreeWebExecutor(),
  "veo-free": new VeoAiFreeWebExecutor(),
  "uc-web": new UcWebExecutor(),
  uc: new UcWebExecutor(),
  "chatgpt-web": new ChatGptWebExecutor(),
  cg: new ChatGptWebExecutor(),
  "gemini-web": new GeminiWebExecutor(),
  gweb: new GeminiWebExecutor(),
  "muse-web": new MuseWebExecutor(),
  dumate: new DumateExecutor(),
  lingxi: new LingxiExecutor(),
  lx: new LingxiExecutor(), // Alias for lingxi
  mu: new MuseWebExecutor(),
  teleagent: new TeleagentExecutor(),
};

const defaultCache = new Map();

export function getExecutor(provider) {
  if (executors[provider]) return executors[provider];
  if (!defaultCache.has(provider)) defaultCache.set(provider, new DefaultExecutor(provider));
  return defaultCache.get(provider);
}

export function hasSpecializedExecutor(provider) {
  return !!executors[provider];
}

export { BaseExecutor } from "./base.js";
export { AntigravityExecutor } from "./antigravity.js";
export { AzureExecutor } from "./azure.js";
export { GeminiCLIExecutor } from "./gemini-cli.js";
export { GithubExecutor } from "./github.js";
export { IFlowExecutor } from "./iflow.js";
export { QoderExecutor } from "./qoder.js";
export { QwenWorkExecutor } from "./qwenwork.js";
export { KiroExecutor } from "./kiro.js";
export { KimchiExecutor } from "./kimchi.js";
export { CodexExecutor } from "./codex.js";
export { CursorExecutor } from "./cursor.js";
export { VertexExecutor } from "./vertex.js";
export { DefaultExecutor } from "./default.js";
export { OpenCodeExecutor } from "./opencode.js";
export { OpenCodeGoExecutor } from "./opencode-go.js";
export { OpenCodeZenExecutor } from "./opencode-zen.js";
export { GrokWebExecutor } from "./grok-web.js";
export { GrokCliExecutor } from "./grok-cli.js";
export { PerplexityWebExecutor } from "./perplexity-web.js";
export { OllamaLocalExecutor } from "./ollama-local.js";
export { CommandCodeExecutor } from "./commandcode.js";
export { XiaomiTokenplanExecutor } from "./xiaomi-tokenplan.js";
export { XiaomiMimoExecutor } from "./xiaomi-mimo.js";
export { MimoFreeExecutor } from "./mimo-free.js";
export { CodeBuddyExecutor } from "./codebuddy-cn.js";
export { CodeBuddyIntlExecutor } from "./codebuddy-intl.js";
export { ClineExecutor } from "./cline.js";
export { default as TraeExecutor } from "./trae.js";
export { default as ZedExecutor } from "./zed.js";
export { default as WindsurfExecutor } from "./windsurf.js";
export { DevinCliExecutor } from "./devin-cli.js";
export { CapyExecutor } from "./capy.js";
export { AmazonQuickExecutor } from "./amazonquick.js";
export { TeleagentExecutor } from "./teleagent.js";
export { PhanthyCodeExecutor } from "./phanthycode.js";
