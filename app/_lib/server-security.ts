/**
 * 服务端安全边界工具：同源校验、公网 URL / SSRF 防护与安全远程抓取。
 */

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }

  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;

  return false;
}

export function isPrivateOrLocalHostname(rawHostname: string): boolean {
  const hostname = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!hostname) return true;

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal"
  ) {
    return true;
  }

  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    return isPrivateIpv4(hostname);
  }

  // 纯数字或十六进制单段 IP 写法（如 0x7f000001 / 2130706433）直接拒绝
  if (/^(0x[0-9a-f]+|\d+)$/i.test(hostname)) {
    return true;
  }

  // IPv6 本地/私网/链路本地/IPv4 映射地址
  if (hostname.includes(":")) {
    if (hostname === "::" || hostname === "::1") return true;
    if (/^(fc|fd|fe[89ab])/i.test(hostname)) return true;

    const v4MappedDotted = hostname.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
    if (v4MappedDotted) {
      return isPrivateIpv4(v4MappedDotted[1]);
    }

    const v4MappedHex = hostname.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (v4MappedHex) {
      const hi = Number.parseInt(v4MappedHex[1], 16);
      const lo = Number.parseInt(v4MappedHex[2], 16);
      const ip = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return isPrivateIpv4(ip);
    }
  }

  return false;
}

export function validateSafeRemoteUrl(
  rawUrl: string,
  options?: { allowHttp?: boolean; allowLocalInDev?: boolean },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("URL 格式无效");
  }

  if (parsed.username || parsed.password) {
    throw new Error("不允许包含认证信息的 URL");
  }

  const isDev = process.env.NODE_ENV !== "production";
  const allowLocal = Boolean(options?.allowLocalInDev && isDev);

  if (parsed.protocol !== "https:") {
    const canUseHttp =
      parsed.protocol === "http:" &&
      (options?.allowHttp || (allowLocal && isPrivateOrLocalHostname(parsed.hostname)));
    if (!canUseHttp) {
      throw new Error("仅支持 HTTPS 协议地址");
    }
  }

  if (!allowLocal && isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error("不允许访问本地或内网地址");
  }

  return parsed;
}

function normalizeHostPort(rawHost: string, protocol?: string): string {
  const host = rawHost.trim().toLowerCase();
  if (!host) return "";
  if (protocol === "https:" && host.endsWith(":443")) {
    return host.slice(0, -4);
  }
  if (protocol === "http:" && host.endsWith(":80")) {
    return host.slice(0, -3);
  }
  if (!protocol) {
    if (host.endsWith(":443")) return host.slice(0, -4);
    if (host.endsWith(":80")) return host.slice(0, -3);
  }
  return host;
}

export function isSameOriginRequest(req: Request): boolean {
  if (process.env.NODE_ENV !== "production") {
    return true;
  }

  const fetchSite = (req.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return false;
  }

  // 仅在 Vercel 或显式信任反代时采用 x-forwarded-host，避免裸机自托管被客户端伪造
  const trustForwardedHost = process.env.VERCEL === "1" || process.env.TRUST_PROXY === "true";
  const rawHost = trustForwardedHost
    ? req.headers.get("x-forwarded-host") || req.headers.get("host") || ""
    : req.headers.get("host") || "";
  const requestHost = normalizeHostPort(rawHost.split(",")[0] || "");

  const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  const originOrReferer = req.headers.get("origin") || req.headers.get("referer");
  if (!originOrReferer) {
    // 部分隐私浏览器/WebView 可能省略 Origin/Referer，但仍发送 Sec-Fetch-Site: same-origin
    return fetchSite === "same-origin";
  }

  try {
    const parsed = new URL(originOrReferer);
    if (allowedOrigins.includes(parsed.origin.toLowerCase())) {
      return true;
    }
    if (!requestHost) {
      return false;
    }
    return normalizeHostPort(parsed.host, parsed.protocol) === requestHost;
  } catch {
    return false;
  }
}

export function decodeSafeBase64Image(dataUrl: string, maxBytes: number): Buffer {
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex < 0) {
    throw new Error("Base64 图片格式无效");
  }

  const base64Body = dataUrl.slice(commaIndex + 1).trim();
  if (!base64Body) {
    throw new Error("Base64 图片内容为空");
  }

  // 在 Buffer.from 分配内存前先估算解码字节数，避免超大载荷触发 OOM
  const estimatedBytes = Math.ceil((base64Body.length * 3) / 4);
  if (estimatedBytes > maxBytes) {
    throw new Error(`图片体积超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`);
  }

  const buffer = Buffer.from(base64Body, "base64");
  if (buffer.length > maxBytes) {
    throw new Error(`图片体积超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`);
  }

  return buffer;
}

/**
 * 安全抓取远程二进制资源：
 * - 每一跳 3xx 重定向都会经过 validateSafeRemoteUrl 复检（防止 302 指向内网/云元数据）
 * - 流式读取并严格限制最大字节数（即使上游省略 Content-Length 也不会撑爆内存）
 */
export async function fetchSafeRemoteBuffer(
  rawUrl: string,
  options: { timeoutMs: number; maxBytes: number; maxRedirects?: number; allowHttp?: boolean },
): Promise<Buffer> {
  const maxRedirects = options.maxRedirects ?? 3;
  const allowHttp = options.allowHttp ?? true;
  const deadline = Date.now() + options.timeoutMs;
  let currentUrl = validateSafeRemoteUrl(rawUrl, { allowHttp }).toString();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error("图片下载超时");
    }

    const response = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(remainingMs),
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      if (!location || hop === maxRedirects) {
        throw new Error("图片重定向次数过多或目标无效");
      }
      const resolvedNext = new URL(location, currentUrl).toString();
      currentUrl = validateSafeRemoteUrl(resolvedNext, { allowHttp }).toString();
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`图片下载失败 (HTTP ${response.status})`);
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredSize = Number(contentLengthHeader);
      if (Number.isFinite(declaredSize) && declaredSize > options.maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`图片体积超过 ${Math.round(options.maxBytes / 1024 / 1024)}MB 上限`);
      }
    }

    if (!response.body) {
      const arr = await response.arrayBuffer();
      if (arr.byteLength > options.maxBytes) {
        throw new Error(`图片体积超过 ${Math.round(options.maxBytes / 1024 / 1024)}MB 上限`);
      }
      return Buffer.from(arr);
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > options.maxBytes) {
          await reader.cancel();
          throw new Error(`图片体积超过 ${Math.round(options.maxBytes / 1024 / 1024)}MB 上限`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    return Buffer.concat(chunks, totalBytes);
  }

  throw new Error("图片重定向次数过多");
}
