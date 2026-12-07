/**
 * custom-provider 共享类型（对应 custom-provider.json 的结构）。
 * 单独成文件，供 index.ts 与 add.ts 共用。
 */

export const KNOWN_APIS = [
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
  "mistral-conversations",
  "google-generative-ai",
  "google-vertex",
  "bedrock-converse-stream",
] as const;

export interface ModelConfig {
  id: string;
  name?: string;
  /** 模型级 API 类型覆盖（默认继承 provider.api） */
  api?: string;
  /** 模型级 baseUrl 覆盖 */
  baseUrl?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input?: Array<"text" | "image">;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  contextWindow?: number;
  maxTokens?: number;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  /**
   * 内部标记：该模型由 fetchModels 从远端拉取后写回本地配置。
   * 下次刷新时此类模型会被远端最新结果整体替换；去掉该标记（或手动定义同 id 模型）
   * 则视为显式定义，优先保留。注册到 pi 时该字段会被剥离。
   */
  fetched?: boolean;
}

export interface ProviderConfig {
  id: string;
  name?: string;
  baseUrl: string;
  /** 支持 $ENV / ${ENV} / !command 形式（由 pi 解析），也可留空 */
  apiKey?: string;
  /** 流式 API 类型，默认 "openai-completions" */
  api?: string;
  /** 非标准 API 时强制添加 Authorization: Bearer 头 */
  authHeader?: boolean;
  headers?: Record<string, string>;
  models?: ModelConfig[];
  /**
   * true 或 "/v1/models" 等路径：执行 /custom-provider-sync 时
   * 从服务端拉取最新模型列表，与显式定义的 models 合并（同 id 显式定义优先），
   * 并把合并结果写回本地配置文件中该 provider 的 models 字段。
   * 默认启动时不拉取，仅使用本地配置。
   */
  fetchModels?: boolean | string;
  /** fetchModels 拉取时服务端未返回字段时的默认值 */
  defaultContextWindow?: number;
  defaultMaxTokens?: number;
  /**
   * provider-throttle 扩展读取的限流字段：每分钟最多请求数。
   * 本扩展只负责解析与展示，实际限流由 provider-throttle 扩展执行。
   */
  rpm?: number;
  /** 限流窗口长度（毫秒），默认 60000 */
  windowMs?: number;
  /** 单次限流最多等待多久（毫秒），超过则直接放行，默认 90000 */
  maxWaitMs?: number;
}

export interface RootConfig {
  providers: ProviderConfig[];
}