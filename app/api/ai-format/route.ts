import {
  AiProviderHttpError,
  fetchUpstreamAiResponse,
  MAX_AI_INPUT_LENGTH,
  mapAiError,
} from "../../_lib/ai-format-client";
import { openRouterConfig } from "../../_lib/formatter-constants";
import { isSameOriginRequest, validateSafeRemoteUrl } from "../../_lib/server-security";
import type { AiProviderType } from "../../_types/formatter";

export const maxDuration = 60;

export async function POST(req: Request) {
  if (!isSameOriginRequest(req)) {
    return Response.json({ error: "拒绝跨站请求" }, { status: 403 });
  }

  try {
    const body = await req.json();
    const { markdown, providerType, baseUrl, apiKey, model } = body as {
      markdown?: string;
      providerType?: AiProviderType;
      baseUrl?: string;
      apiKey?: string;
      model?: string;
    };

    if (!markdown || typeof markdown !== "string" || !markdown.trim()) {
      return Response.json({ error: "请提供需要排版的 Markdown 内容" }, { status: 400 });
    }

    if (markdown.length > MAX_AI_INPUT_LENGTH) {
      return Response.json(
        {
          error: `内容过长（${markdown.length} 字符），请控制在 ${MAX_AI_INPUT_LENGTH} 字符以内`,
        },
        { status: 400 },
      );
    }

    const trimmedApiKey = apiKey?.trim();
    if (!trimmedApiKey) {
      return Response.json({ error: "请先填写 API Key" }, { status: 400 });
    }

    const selectedProvider: AiProviderType =
      providerType === "anthropic" || providerType === "openai" ? providerType : "openrouter";

    const trimmedBaseUrl = baseUrl?.trim() || openRouterConfig.baseUrl;
    if (selectedProvider !== "openrouter" && !baseUrl?.trim()) {
      return Response.json({ error: "请先填写 API 地址" }, { status: 400 });
    }

    try {
      validateSafeRemoteUrl(trimmedBaseUrl, { allowHttp: false, allowLocalInDev: true });
    } catch (urlErr: unknown) {
      return Response.json(
        { error: `API 地址无效：${urlErr instanceof Error ? urlErr.message : "请检查格式"}` },
        { status: 400 },
      );
    }

    const trimmedModel = model?.trim();
    if (!trimmedModel) {
      return Response.json({ error: "请先填写 AI 模型名称" }, { status: 400 });
    }

    const upstreamRes = await fetchUpstreamAiResponse(
      {
        markdown,
        providerType: selectedProvider,
        baseUrl: trimmedBaseUrl,
        apiKey: trimmedApiKey,
        model: trimmedModel,
      },
      { directBrowser: false, signal: req.signal },
    );

    // 直接透传上游 SSE/JSON 流到前端解析：
    // 1) 减少服务端解析 SSE 的 Fluid Active CPU 开销
    // 2) 完整保留流内截断（length/max_tokens）与限流错误帧，避免被服务端断流掩盖为泛化网络错误
    const upstreamContentType =
      upstreamRes.headers.get("content-type") || "text/event-stream; charset=utf-8";

    return new Response(upstreamRes.body, {
      headers: {
        "Content-Type": upstreamContentType,
        "Cache-Control": "no-store",
        "X-TypeZen-Stream-Format": "raw-upstream",
      },
    });
  } catch (err: unknown) {
    if (err instanceof AiProviderHttpError) {
      return Response.json({ error: err.message }, { status: err.status });
    }

    console.error("AI format error:", err);

    const message = err instanceof Error ? err.message : "";
    const mapped = mapAiError(500, message);
    return Response.json({ error: mapped.message }, { status: mapped.status });
  }
}
