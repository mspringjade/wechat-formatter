import { SITE_BRAND, SITE_URL } from "@/lib/site-config";
import type { AiProviderType } from "../_types/formatter";
import { openRouterConfig } from "./formatter-constants";

export const MAX_AI_INPUT_LENGTH = 15000;

export const AI_FORMAT_SYSTEM_PROMPT = `你是一个微信公众号 Markdown 排版专家。你的任务是优化用户提供的 Markdown 文本的**排版结构**，使其更适合微信公众号阅读体验。

## 你必须遵守的规则

1. **绝不改写原文内容**：不修改任何句子的语义、不增减事实、不润色措辞。
2. **绝不删除任何内容**：所有原文段落、图片、链接、代码块、表格都必须完整保留。
3. **只调整排版结构**，具体包括：
   - 修正标题层级（确保 h1 → h2 → h3 逐级递进，不跳级）
   - 在段落之间补充合理的空行
   - 将松散的列举内容整理为有序/无序列表
   - 为关键词或核心观点添加 **加粗** 标记
   - 适当使用 > 引用来突出金句或重要提示
   - 在内容分界处添加 --- 分隔线
4. **保持原有的 Markdown 语法**：图片 ![alt](url)、链接 [text](url)、代码块 \`\`\`lang ... \`\`\`、表格等原样保留。
5. **只输出最终的 Markdown 文本**，不要输出解释、注释或任何多余内容。不要用代码块包裹整个输出。`;

export type AiFormatRequestParams = {
  markdown: string;
  providerType: AiProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
};

export class AiProviderHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "AiProviderHttpError";
    this.status = status;
  }
}

export function buildProviderEndpoint(providerType: AiProviderType, baseUrl: string): string {
  const cleanBase = (baseUrl.trim() || openRouterConfig.baseUrl).replace(/\/+$/, "");

  try {
    const parsed = new URL(cleanBase);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");

    if (providerType === "anthropic") {
      if (!cleanPath.endsWith("/messages")) {
        if (parsed.hostname === "api.anthropic.com" && cleanPath === "") {
          parsed.pathname = "/v1/messages";
        } else {
          parsed.pathname = `${cleanPath}/messages`;
        }
      }
      return parsed.toString();
    }

    if (!cleanPath.endsWith("/chat/completions")) {
      if (parsed.hostname === "api.openai.com" && cleanPath === "") {
        parsed.pathname = "/v1/chat/completions";
      } else {
        parsed.pathname = `${cleanPath}/chat/completions`;
      }
    }
    return parsed.toString();
  } catch {
    if (providerType === "anthropic") {
      return cleanBase.endsWith("/messages") ? cleanBase : `${cleanBase}/messages`;
    }
    return cleanBase.endsWith("/chat/completions") ? cleanBase : `${cleanBase}/chat/completions`;
  }
}

function normalizeModelName(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const slashIndex = trimmed.lastIndexOf("/");
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
}

function isOpenAiReasoningModel(model: string): boolean {
  const normalized = normalizeModelName(model);
  return (
    normalized.startsWith("o1") ||
    normalized.startsWith("o3") ||
    normalized.startsWith("o4-mini") ||
    (normalized.startsWith("gpt-5") && !normalized.startsWith("gpt-5-chat"))
  );
}

function isAnthropicSamplingDisabled(model: string): boolean {
  const normalized = normalizeModelName(model).replace(/\./g, "-");
  return normalized.includes("claude-opus-4-7") || normalized.includes("claude-4-7-opus");
}

function resolveAnthropicMaxTokens(model: string): number {
  const normalized = normalizeModelName(model).replace(/\./g, "-");

  if (
    normalized.includes("claude-opus-4-7") ||
    normalized.includes("claude-4-7-opus") ||
    normalized.includes("claude-sonnet-4-6") ||
    normalized.includes("claude-opus-4-6") ||
    normalized.includes("claude-sonnet-4-5") ||
    normalized.includes("claude-opus-4-5") ||
    normalized.includes("claude-haiku-4-5") ||
    normalized.includes("claude-sonnet-4-")
  ) {
    return 64000;
  }

  if (normalized.includes("claude-opus-4-")) {
    return 32000;
  }

  if (normalized.includes("claude-3-5") || normalized.includes("claude-3-7")) {
    return 8192;
  }

  if (normalized.includes("claude-3-") || normalized.includes("claude-2")) {
    return 4096;
  }

  return 8192;
}

export function mapAiError(status: number, rawMessage: string): { status: number; message: string } {
  if (
    status === 401 ||
    status === 403 ||
    /auth|api key|unauthorized|invalid_api_key/i.test(rawMessage)
  ) {
    return { status: 401, message: "API Key 无效或无权限，请检查后重试" };
  }

  if (status === 404 || /model.*not found|does not exist|not_found_error/i.test(rawMessage)) {
    return { status: 400, message: "模型不可用，请检查模型名称是否正确" };
  }

  if (
    status === 402 ||
    status === 429 ||
    /quota|credit|billing|insufficient|payment|rate_limit/i.test(rawMessage)
  ) {
    return { status: 429, message: "模型服务额度不足或请求过于频繁，请检查服务商账户状态" };
  }

  const safeStatus = status >= 400 && status < 600 ? status : 500;
  return {
    status: safeStatus,
    message: rawMessage || "AI 排版服务异常，请稍后重试",
  };
}

function extractErrorMessage(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";

  try {
    const parsed = JSON.parse(trimmed) as {
      error?: string | { message?: string };
      message?: string;
    };
    if (typeof parsed.error === "string") return parsed.error;
    if (typeof parsed.error?.message === "string") return parsed.error.message;
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // Use plain text fallback when error response is not JSON.
  }

  return trimmed.slice(0, 300);
}

const TRUNCATION_ERROR_MESSAGE =
  "内容超出模型单次输出上限，已保留原文，请分段排版或更换更大输出上限的模型";

function extractOpenAiDeltaText(payload: unknown): string {
  const data = payload as {
    error?: string | { message?: unknown; code?: unknown };
    choices?: Array<{
      finish_reason?: unknown;
      delta?: { content?: unknown };
      message?: { content?: unknown };
    }>;
  } | null;

  if (data?.error) {
    const rawMsg =
      typeof data.error === "string"
        ? data.error
        : typeof data.error.message === "string"
          ? data.error.message
          : "模型服务返回错误";
    const numericCode =
      typeof data.error === "object" && typeof data.error.code === "number"
        ? data.error.code
        : 500;
    const mapped = mapAiError(numericCode, rawMsg);
    throw new AiProviderHttpError(mapped.message, mapped.status);
  }

  const choice = data?.choices?.[0];
  if (choice?.finish_reason === "error") {
    throw new AiProviderHttpError("模型生成过程中断，已保留原文，请重试", 502);
  }

  const content = choice?.delta?.content ?? choice?.message?.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("");
  }

  if (choice?.finish_reason === "length") {
    throw new AiProviderHttpError(TRUNCATION_ERROR_MESSAGE, 422);
  }

  return text;
}

function extractAnthropicEventText(payload: unknown): string {
  const data = payload as {
    type?: unknown;
    stop_reason?: unknown;
    delta?: { type?: unknown; text?: unknown; stop_reason?: unknown };
    content?: Array<{ type?: unknown; text?: unknown }>;
    error?: { message?: unknown };
  } | null;

  if (data?.type === "error") {
    const rawMsg = typeof data.error?.message === "string" ? data.error.message : "模型服务返回错误";
    const mapped = mapAiError(500, rawMsg);
    throw new AiProviderHttpError(mapped.message, mapped.status);
  }

  if (data?.type === "message_delta" && data.delta?.stop_reason === "max_tokens") {
    throw new AiProviderHttpError(TRUNCATION_ERROR_MESSAGE, 422);
  }

  if (data?.stop_reason === "max_tokens") {
    throw new AiProviderHttpError(TRUNCATION_ERROR_MESSAGE, 422);
  }

  if (
    data?.type === "content_block_delta" &&
    data.delta?.type === "text_delta" &&
    typeof data.delta.text === "string"
  ) {
    return data.delta.text;
  }

  if (Array.isArray(data?.content)) {
    return data.content
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text as string)
      .join("");
  }

  return "";
}

function createTextStreamFromSse(
  body: ReadableStream<Uint8Array>,
  providerType: AiProviderType,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      reader = body.getReader();
      let buffer = "";

      const processLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line || !line.startsWith("data:")) return;

        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === "[DONE]") return;

        let parsed: unknown;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          return;
        }

        const text =
          providerType === "anthropic"
            ? extractAnthropicEventText(parsed)
            : extractOpenAiDeltaText(parsed);

        if (text) {
          controller.enqueue(encoder.encode(text));
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            processLine(line);
          }
        }

        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const line of buffer.split(/\r?\n/)) {
            processLine(line);
          }
        }

        controller.close();
      } catch (err) {
        controller.error(err);
      } finally {
        reader?.releaseLock();
      }
    },
    cancel() {
      return reader?.cancel();
    },
  });
}

export async function fetchUpstreamAiResponse(
  params: AiFormatRequestParams,
  options?: { directBrowser?: boolean; signal?: AbortSignal; connectTimeoutMs?: number },
): Promise<Response> {
  const { markdown, providerType, baseUrl, apiKey, model } = params;
  const endpoint = buildProviderEndpoint(providerType, baseUrl);
  const directBrowser = options?.directBrowser ?? false;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  let body: Record<string, unknown>;

  if (providerType === "anthropic") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    if (directBrowser) {
      headers["anthropic-dangerous-direct-browser-access"] = "true";
    }
    body = {
      model,
      max_tokens: resolveAnthropicMaxTokens(model),
      ...(isAnthropicSamplingDisabled(model) ? {} : { temperature: 0.3 }),
      stream: true,
      system: AI_FORMAT_SYSTEM_PROMPT,
      messages: [{ role: "user", content: markdown }],
    };
  } else {
    headers.Authorization = `Bearer ${apiKey}`;
    if (providerType === "openrouter") {
      headers["HTTP-Referer"] =
        typeof window !== "undefined" && window.location?.origin ? window.location.origin : SITE_URL;
      headers["X-Title"] = SITE_BRAND;
    }
    const reasoningModel = isOpenAiReasoningModel(model);
    const omitTemperature = reasoningModel || isAnthropicSamplingDisabled(model);
    const systemRole = providerType === "openai" && reasoningModel ? "developer" : "system";
    body = {
      model,
      ...(omitTemperature ? {} : { temperature: 0.3 }),
      stream: true,
      messages: [
        { role: systemRole, content: AI_FORMAT_SYSTEM_PROMPT },
        { role: "user", content: markdown },
      ],
    };
  }

  // 仅对建连与响应头阶段生效的超时；外部 signal 在流式读取期间保持生效
  let fetchSignal = options?.signal;
  let connectController: AbortController | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  const onExternalAbort = () => connectController?.abort(options?.signal?.reason);

  if (options?.connectTimeoutMs && options.connectTimeoutMs > 0) {
    connectController = new AbortController();
    fetchSignal = connectController.signal;
    if (options.signal) {
      if (options.signal.aborted) {
        connectController.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    connectTimer = setTimeout(() => {
      connectController?.abort(new Error("AI_CONNECT_TIMEOUT"));
    }, options.connectTimeoutMs);
  }

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: fetchSignal,
      // 服务端兜底模式禁用自动跟随重定向，防止公网 URL 经 302 跳转内网绕过 SSRF 校验
      ...(directBrowser ? {} : { redirect: "manual" as const }),
    });
  } catch (err) {
    if (options?.signal && connectController) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
    throw err;
  } finally {
    if (connectTimer) clearTimeout(connectTimer);
  }

  if (!directBrowser && response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new AiProviderHttpError("API 地址发生重定向，请填写最终的直连 HTTPS 接口地址", 400);
  }

  if (!response.ok) {
    const rawText = await response.text().catch(() => "");
    const rawMessage = extractErrorMessage(rawText);
    const mapped = mapAiError(response.status, rawMessage);
    throw new AiProviderHttpError(mapped.message, mapped.status);
  }

  return response;
}

export async function parseUpstreamAiResponseStream(
  response: Response,
  providerType: AiProviderType,
): Promise<ReadableStream<Uint8Array>> {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("application/json")) {
    const payload = await response.json().catch(() => null);
    const fullText =
      providerType === "anthropic"
        ? extractAnthropicEventText(payload)
        : extractOpenAiDeltaText(payload);

    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (fullText) {
          controller.enqueue(encoder.encode(fullText));
        }
        controller.close();
      },
    });
  }

  if (!response.body) {
    throw new AiProviderHttpError("AI 排版服务未返回流式内容，请重试", 502);
  }

  return createTextStreamFromSse(response.body, providerType);
}

export async function createUpstreamAiStream(
  params: AiFormatRequestParams,
  options?: { directBrowser?: boolean; signal?: AbortSignal; connectTimeoutMs?: number },
): Promise<ReadableStream<Uint8Array>> {
  const response = await fetchUpstreamAiResponse(params, options);
  return parseUpstreamAiResponseStream(response, params.providerType);
}
