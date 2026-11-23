import { track } from "@vercel/analytics";
import { useCallback, useState } from "react";
import {
  AiProviderHttpError,
  createUpstreamAiStream,
  MAX_AI_INPUT_LENGTH,
  parseUpstreamAiResponseStream,
} from "../_lib/ai-format-client";
import type { AiProviderType } from "../_types/formatter";
import type { ShowToast } from "./use-toast";

const DIRECT_CONNECT_TIMEOUT_MS = 6000;
const DIRECT_FAILURE_TTL_MS = 10 * 60 * 1000;
const directConnectFailedUntil = new Map<string, number>();

type UseAiFormatParams = {
  inputText: string;
  setInputText: (value: string) => void;
  aiProviderType: AiProviderType;
  aiBaseUrl: string;
  aiApiKey: string;
  aiModel: string;
  setShowAiConfigModal: (value: boolean) => void;
  showToast: ShowToast;
};

function isLocalOrPrivateHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host === "::"
  ) {
    return true;
  }

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  return /^(fc|fd|fe[89ab])/i.test(host);
}

async function readTextStream(
  stream: ReadableStream<Uint8Array>,
  onUpdate: (text: string) => void,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let streamedText = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      streamedText += decoder.decode(value, { stream: true });
      onUpdate(streamedText);
    }

    streamedText += decoder.decode();
    return streamedText.trim();
  } finally {
    reader.releaseLock();
  }
}

async function requestViaProxyFallback(params: {
  markdown: string;
  providerType: AiProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
}): Promise<ReadableStream<Uint8Array>> {
  const res = await fetch("/api/ai-format", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });

  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new AiProviderHttpError(data?.error || "AI 排版失败，请重试", res.status);
  }

  if (!res.body) {
    throw new AiProviderHttpError("AI 排版服务未返回流式内容，请重试", 502);
  }

  const streamFormat = res.headers.get("x-typezen-stream-format");
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (
    streamFormat === "raw-upstream" ||
    contentType.includes("text/event-stream") ||
    contentType.includes("application/json")
  ) {
    return parseUpstreamAiResponseStream(res, params.providerType);
  }

  return res.body;
}

export function useAiFormat({
  inputText,
  setInputText,
  aiProviderType,
  aiBaseUrl,
  aiApiKey,
  aiModel,
  setShowAiConfigModal,
  showToast,
}: UseAiFormatParams) {
  const [isAiFormatting, setIsAiFormatting] = useState(false);

  const handleAiFormat = useCallback(async () => {
    if (!inputText.trim() || isAiFormatting) return;

    if (inputText.length > MAX_AI_INPUT_LENGTH) {
      showToast(
        `内容过长（${inputText.length} 字符），请控制在 ${MAX_AI_INPUT_LENGTH} 字符以内`,
        "error",
      );
      return;
    }

    const trimmedBaseUrl = aiBaseUrl.trim();
    const trimmedApiKey = aiApiKey.trim();
    const trimmedModel = aiModel.trim();
    if (!trimmedBaseUrl || !trimmedApiKey || !trimmedModel) {
      setShowAiConfigModal(true);
      showToast("请先配置 AI 服务地址、API Key 和模型", "error");
      return;
    }

    let parsedBaseUrl: URL;
    try {
      parsedBaseUrl = new URL(trimmedBaseUrl);
      if (parsedBaseUrl.protocol !== "https:" && parsedBaseUrl.protocol !== "http:") {
        throw new Error("invalid protocol");
      }
    } catch {
      setShowAiConfigModal(true);
      showToast("API 地址格式无效，请填写以 https:// 开头的完整地址", "error");
      return;
    }

    const isHttpsPage = typeof window !== "undefined" && window.location.protocol === "https:";
    const blockedForServerProxy =
      isHttpsPage &&
      (parsedBaseUrl.protocol !== "https:" || isLocalOrPrivateHost(parsedBaseUrl.hostname));

    setIsAiFormatting(true);
    track("ai_format_started", { provider: aiProviderType });
    const originalText = inputText;
    const requestParams = {
      markdown: inputText,
      providerType: aiProviderType,
      baseUrl: trimmedBaseUrl,
      apiKey: trimmedApiKey,
      model: trimmedModel,
    };

    try {
      let stream: ReadableStream<Uint8Array>;
      const originKey = parsedBaseUrl.origin;
      const shouldSkipDirect =
        !blockedForServerProxy && (directConnectFailedUntil.get(originKey) ?? 0) > Date.now();

      if (shouldSkipDirect) {
        stream = await requestViaProxyFallback(requestParams);
      } else {
        try {
          // 优先由浏览器直连模型服务，建连/响应头限时 6 秒避免无 VPN 网络长时间挂起
          stream = await createUpstreamAiStream(requestParams, {
            directBrowser: true,
            connectTimeoutMs: DIRECT_CONNECT_TIMEOUT_MS,
          });
        } catch (directErr: unknown) {
          if (directErr instanceof AiProviderHttpError) {
            throw directErr;
          }
          if (blockedForServerProxy) {
            throw new AiProviderHttpError(
              "浏览器无法直连非 HTTPS 或本地内网地址，且服务端出于安全策略仅支持转发公网 HTTPS 接口",
              400,
            );
          }
          if (typeof navigator !== "undefined" && navigator.onLine === false) {
            throw directErr;
          }
          // 仅在确认服务端可达后再记录该源站直连失败，避免短暂断网污染 10 分钟缓存
          try {
            stream = await requestViaProxyFallback(requestParams);
            directConnectFailedUntil.set(originKey, Date.now() + DIRECT_FAILURE_TTL_MS);
          } catch (proxyErr: unknown) {
            if (proxyErr instanceof AiProviderHttpError) {
              directConnectFailedUntil.set(originKey, Date.now() + DIRECT_FAILURE_TTL_MS);
            }
            throw proxyErr;
          }
        }
      }

      setInputText("");
      const finalText = await readTextStream(stream, setInputText);

      if (!finalText) {
        setInputText(originalText);
        showToast("AI 返回内容为空，请重试", "error");
        return;
      }

      setInputText(finalText);
      showToast("AI 排版完成");
      track("ai_format_succeeded", { provider: aiProviderType });
    } catch (err: unknown) {
      setInputText(originalText);
      if (err instanceof AiProviderHttpError) {
        showToast(err.message, "error");
      } else {
        showToast("网络错误，请稍后重试", "error");
      }
    } finally {
      setIsAiFormatting(false);
    }
  }, [
    inputText,
    isAiFormatting,
    aiProviderType,
    aiBaseUrl,
    aiApiKey,
    aiModel,
    setInputText,
    setShowAiConfigModal,
    showToast,
  ]);

  return { isAiFormatting, handleAiFormat };
}
