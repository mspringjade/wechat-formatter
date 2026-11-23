import axios from "axios";
import { decodeSafeBase64Image, fetchSafeRemoteBuffer } from "../../_lib/server-security";
import { getWeChatAccessToken, WECHAT_API_BASE, WeChatApiError } from "./auth";

export { getWeChatAccessToken, WeChatApiError };

const MAX_SYNC_IMAGES = 20;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

type SharpFn = typeof import("sharp");

let sharpLoader: Promise<SharpFn> | null = null;

/**
 * 按需加载 sharp 并限制为单线程并发，防止多线程编码放大 Fluid Active CPU 的多核累计时长
 */
async function getSharp(): Promise<SharpFn> {
  if (!sharpLoader) {
    sharpLoader = import("sharp")
      .then((mod) => {
        const sharpFn = ("default" in mod ? mod.default : mod) as SharpFn;
        sharpFn.concurrency(1);
        return sharpFn;
      })
      .catch((err) => {
        // 加载失败时清空缓存，避免单个容器生命周期内永久锁死在 rejected Promise
        sharpLoader = null;
        throw err;
      });
  }
  return sharpLoader;
}

/**
 * 上传正文图片到微信服务器
 */
export async function uploadImageToWeChat(
  accessToken: string,
  imageBuffer: Buffer,
  filename: string,
): Promise<string> {
  // 微信要求图片 < 1MB 且仅支持 jpg/png
  let processedBuffer = imageBuffer;

  try {
    // 仅当图片 > 1MB 时才按需加载 sharp 压缩，减少 native 模块调用压力
    if (imageBuffer.length > 1024 * 1024) {
      const sharp = await getSharp();
      processedBuffer = await sharp(imageBuffer)
        .resize(1080, undefined, { withoutEnlargement: true })
        .toFormat("jpeg", { quality: 80 })
        .toBuffer();
    }
  } catch (e) {
    console.error("Sharp processing failed, attempting original upload:", e);
    // 如果 sharp 失败但原图 < 1MB，依然可以尝试上传
    if (imageBuffer.length > 1024 * 1024) {
      throw new Error("图片过大且压缩失败，请手动减小图片体积后再试");
    }
  }

  const url = `${WECHAT_API_BASE}/media/uploadimg?access_token=${accessToken}`;
  const formData = new FormData();
  const blob = new Blob([new Uint8Array(processedBuffer)], { type: "image/jpeg" });
  formData.append(
    "media",
    blob,
    filename.endsWith(".png") || filename.endsWith(".jpg") ? filename : `${filename}.jpg`,
  );

  const res = await fetch(url, {
    method: "POST",
    body: formData,
    signal: AbortSignal.timeout(15000), // 15秒超时
  });

  const data = await res.json();
  if (data.errcode) {
    throw new Error(`图片上传失败: ${data.errmsg}`);
  }

  return data.url;
}

/**
 * 上传封面图（永久素材）
 */
export async function uploadCoverToWeChat(
  accessToken: string,
  imageBuffer: Buffer,
  filename: string,
): Promise<string> {
  let processedBuffer = imageBuffer;

  try {
    // 封面图强制进行比例裁剪和压缩以符合微信推荐规格 (900x383)
    const sharp = await getSharp();
    processedBuffer = await sharp(imageBuffer)
      .resize(900, 383, { fit: "cover" })
      .toFormat("jpeg", { quality: 85 })
      .toBuffer();
  } catch (e) {
    console.error("Cover sharp processing failed:", e);
    // 封面图如果不处理，微信后台可能会拒绝或显示异常，但我们可以尝试直接传原图
  }

  const url = `${WECHAT_API_BASE}/material/add_material?access_token=${accessToken}&type=image`;
  const formData = new FormData();
  const blob = new Blob([new Uint8Array(processedBuffer)], { type: "image/jpeg" });
  formData.append("media", blob, filename);

  const res = await fetch(url, {
    method: "POST",
    body: formData,
    signal: AbortSignal.timeout(20000),
  });

  const data = await res.json();
  if (data.errcode) {
    throw new Error(`封面上传失败: ${data.errmsg}`);
  }

  return data.media_id;
}

/**
 * 处理正文内容：转存图片并替换 URL (轻量化 Regex 版本)
 */
export async function processHtmlImages(accessToken: string, html: string): Promise<string> {
  /**
   * 放弃内存沉重的 JSDOM，改用 Regex 全局查找并替换 img 标签
   * 这种方式内存占用极低，能有效防止 Vercel 500/OOM 错误
   */
  const imgRegex = /<img[^>]+src="([^">]+)"/gi;
  let finalHtml = html;
  const allMatches = Array.from(html.matchAll(imgRegex));

  // 先过滤可转存图片并按 src 去重（跳过已是微信官方图床的图片）
  const uniqueSources: string[] = [];
  const seenSources = new Set<string>();
  for (const match of allMatches) {
    const src = match[1];
    if (!src) continue;
    if (!src.startsWith("data:image") && !src.startsWith("http")) continue;
    if (/^https?:\/\/mmbiz\.qpic\.cn\//i.test(src)) continue;
    if (!seenSources.has(src)) {
      seenSources.add(src);
      uniqueSources.push(src);
    }
  }

  if (uniqueSources.length > MAX_SYNC_IMAGES) {
    throw new Error(
      `正文包含 ${uniqueSources.length} 张待转存图片，超过单次同步上限（${MAX_SYNC_IMAGES} 张），请精简图片或分篇同步`,
    );
  }

  const uploadedUrlMap = new Map<string, string>();
  for (const src of uniqueSources) {
    try {
      let imageBuffer: Buffer;
      let filename = "image.jpg";

      if (src.startsWith("data:image")) {
        imageBuffer = decodeSafeBase64Image(src, MAX_IMAGE_BYTES);
        const mime = src.match(/data:image\/([^;]+);/)?.[1] || "jpeg";
        filename = `image.${mime}`;
      } else {
        imageBuffer = await fetchSafeRemoteBuffer(src, {
          timeoutMs: 8000,
          maxBytes: MAX_IMAGE_BYTES,
          maxRedirects: 3,
          allowHttp: true,
        });
        filename = src.split("/").pop()?.split("?")[0] || "image.jpg";
      }

      const wechatUrl = await uploadImageToWeChat(accessToken, imageBuffer, filename);
      uploadedUrlMap.set(src, wechatUrl);
    } catch (err) {
      console.error(`Skipping image [${src.slice(0, 120)}] due to error:`, err);
    }
  }

  for (const match of allMatches) {
    const fullTag = match[0];
    const src = match[1];
    const wechatUrl = src ? uploadedUrlMap.get(src) : undefined;
    if (!wechatUrl) continue;

    // 生成新的标签，保留原有的 class/style 等属性，仅替换 src 和增加 data-src
    const newTag = fullTag
      .replace(/src="[^">]+"/i, `src="${wechatUrl}"`)
      .replace(/>$/, ` data-src="${wechatUrl}">`);

    finalHtml = finalHtml.replace(fullTag, newTag);
  }

  return finalHtml;
}

/**
 * 新建草稿
 */
export async function addWeChatDraft(
  accessToken: string,
  title: string,
  content: string,
  thumbMediaId: string,
  author: string = "",
  digest: string = "",
): Promise<string> {
  const url = `${WECHAT_API_BASE}/draft/add?access_token=${accessToken}`;

  const res = await axios.post(url, {
    articles: [
      {
        title,
        author,
        digest,
        content,
        thumb_media_id: thumbMediaId,
        need_open_comment: 0,
        only_fans_can_comment: 0,
      },
    ],
  });

  if (res.data.errcode) {
    throw new Error(`新建草稿失败: ${res.data.errmsg} (${res.data.errcode})`);
  }

  return res.data.media_id;
}
