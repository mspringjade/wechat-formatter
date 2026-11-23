import { openRouterConfig } from "../../_lib/formatter-constants";
import { normalizeOpenRouterModels } from "../../_lib/openrouter-models";

export const maxDuration = 15;

const CDN_CACHE_HEADERS = {
  "Cache-Control": "public, max-age=300",
  "Vercel-CDN-Cache-Control": "public, max-age=1800, stale-while-revalidate=86400, stale-if-error=86400",
};

export async function GET() {
  try {
    const response = await fetch(openRouterConfig.modelsApiUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      return Response.json(
        { error: "OpenRouter 模型列表暂时不可用，请稍后重试" },
        { status: response.status },
      );
    }

    const payload = await response.json();
    const models = normalizeOpenRouterModels(payload);

    if (models.length === 0) {
      return Response.json(
        { error: "OpenRouter 返回的模型列表为空，请稍后重试" },
        { status: 502 },
      );
    }

    return Response.json({ models }, { headers: CDN_CACHE_HEADERS });
  } catch {
    return Response.json(
      { error: "OpenRouter 模型列表加载失败，请检查网络后重试" },
      { status: 500 },
    );
  }
}
