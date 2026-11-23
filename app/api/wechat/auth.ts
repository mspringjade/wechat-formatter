import axios from "axios";

export const WECHAT_API_BASE = "https://api.weixin.qq.com/cgi-bin";

export class WeChatApiError extends Error {
  readonly errcode: number;
  readonly detectedIp: string;
  readonly rawMessage: string;

  constructor(message: string, errcode: number, detectedIp = "", rawMessage = "") {
    super(message);
    this.name = "WeChatApiError";
    this.errcode = errcode;
    this.detectedIp = detectedIp;
    this.rawMessage = rawMessage || message;
  }
}

/**
 * 获取微信 Access Token（无 sharp 依赖，避免轻量接口冷启动打包 libvips）
 */
export async function getWeChatAccessToken(appId: string, appSecret: string): Promise<string> {
  const url = `${WECHAT_API_BASE}/token?grant_type=client_credential&appid=${appId}&secret=${appSecret}`;
  const res = await axios.get(url, { timeout: 10000 });

  if (res.data.errcode) {
    const errMsg: string = res.data.errmsg || "";
    const errcode: number = res.data.errcode;
    if (errcode === 40164) {
      const ipMatch = errMsg.match(/invalid ip ([0-9.]+)/);
      const detectedIp = ipMatch ? ipMatch[1] : "";
      throw new WeChatApiError(
        detectedIp ? `IP白名单错误：请将 IP [${detectedIp}] 加入微信后台白名单` : errMsg,
        40164,
        detectedIp,
        errMsg,
      );
    }
    throw new WeChatApiError(`获取授权失败: ${errMsg} (${errcode})`, errcode, "", errMsg);
  }

  return res.data.access_token;
}
