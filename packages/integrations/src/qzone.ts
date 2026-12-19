export type QZonePublishInput = {
  tenantId: string;
  postId: string;
  targetId: string;
  targetName: string;
  text: string;
  renderedCard?: Uint8Array;
  renderedCards?: Uint8Array[];
  imageUrls: string[];
  images?: Array<{
    name: string;
    bytes: Uint8Array;
  }>;
  // 按稿件分组的图片序列：每组 = 该稿件的渲染卡片 + 其配图。设置后按组依次交错上传，
  // 即「稿件1渲染图、稿件1配图…、稿件2渲染图、稿件2配图…」。优先于 renderedCards/images。
  imageGroups?: QZonePublishImageGroup[];
  cookies?: Record<string, string> | null;
};

export type QZoneHttpLog = {
  label: string;
  durationMs?: number;
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: Record<string, string>;
  };
  response?: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    body: string;
    parsed?: unknown;
  };
  error?: string;
};

const qzoneRequestCredentialKeys = new Set([
  "skey",
  "p_skey",
  "cookie",
  "authorization",
  "access_token",
  "refresh_token",
]);

export function redactQZoneRequestBodyForLog(
  body: URLSearchParams,
  overrides: Record<string, string> = {},
) {
  const entries = Object.fromEntries(body.entries());
  for (const key of Object.keys(entries)) {
    if (qzoneRequestCredentialKeys.has(key.toLowerCase())) {
      entries[key] = "[REDACTED]";
    }
  }
  return { ...entries, ...overrides };
}

export type QZonePublishVerbose = {
  mode: "real-qzone";
  targetName: string;
  renderedBytes: number;
  imageCount: number;
  renderedImageIncluded: boolean;
  uploadedImages: Array<{
    name: string;
    bytes: number;
    picBo: string;
    richval: string;
  }>;
  cookieStatus: "available" | "missing";
  cookieNames: string[];
  uin: string | null;
  qzoneTid: string | null;
  publishedAt: string | null;
  http: QZoneHttpLog[];
  note?: string;
};

export type QZonePublishResult = {
  externalId: string;
  qzoneTid: string | null;
  verbose: QZonePublishVerbose;
};

export type QZoneRecallInput = {
  targetName: string;
  externalId: string;
  cookies?: Record<string, string> | null;
};

export type QZoneRecallVerbose = {
  mode: "real-qzone-recall";
  targetName: string;
  externalId: string;
  cookieStatus: "available" | "missing";
  cookieNames: string[];
  uin: string | null;
  recalledAt: string | null;
  http: QZoneHttpLog[];
  note?: string;
};

export type QZoneRecallResult = {
  externalId: string;
  verbose: QZoneRecallVerbose;
};

export type QZoneCommentDeleteInput = {
  targetName: string;
  /** 说说 tid */
  externalId: string;
  commentId: string;
  cookies?: Record<string, string> | null;
  /** 删除请求超时毫秒数，默认 10 秒 */
  timeoutMs?: number;
};

export type QZoneCommentDeleteVerbose = {
  mode: "real-qzone-comment-delete";
  targetName: string;
  externalId: string;
  commentId: string;
  cookieStatus: "available" | "missing";
  cookieNames: string[];
  uin: string | null;
  deletedAt: string | null;
  http: QZoneHttpLog[];
  note?: string;
};

export type QZoneCommentDeleteResult = {
  externalId: string;
  commentId: string;
  verbose: QZoneCommentDeleteVerbose;
};

export type QZoneCommentPublishInput = {
  targetName: string;
  /** 说说 tid */
  externalId: string;
  content: string;
  cookies?: Record<string, string> | null;
  timeoutMs?: number;
  /** 真实 @ 目标 QQ 号（uin）；不传则纯文本 */
  atUin?: string;
  /** 回复某条评论（楼中楼）时的父评论 tid；顶层发表不传 */
  replyToCommentId?: string;
  /** 被回复评论的作者 QQ 号（addreply_ugc 必填，填错会返回 -10049） */
  replyToCommentUin?: string;
};

export type QZoneCommentPublishVerbose = {
  mode: "real-qzone-comment-publish";
  targetName: string;
  externalId: string;
  replyToCommentId: string | null;
  cookieStatus: "available" | "missing";
  cookieNames: string[];
  uin: string | null;
  viaAt: boolean;
  publishedAt: string | null;
  http: QZoneHttpLog[];
  note?: string;
};

export type QZoneCommentPublishResult = {
  externalId: string;
  /** 接口返回则带回；否则由上层通过 msgdetail 解析 */
  commentId: string | null;
  publishedAt: string;
  viaAt: boolean;
  verbose: QZoneCommentPublishVerbose;
};

export type QZoneCommentPublishErrorKind = "at_rejected" | "rejected" | "auth" | "network" | "unknown";

export class QZoneCommentPublishError extends Error {
  kind: QZoneCommentPublishErrorKind;
  verbose: QZoneCommentPublishVerbose;

  constructor(message: string, kind: QZoneCommentPublishErrorKind, verbose: QZoneCommentPublishVerbose) {
    super(message);
    this.name = "QZoneCommentPublishError";
    this.kind = kind;
    this.verbose = verbose;
  }
}

export type QZoneEmotionMetricsInput = {
  uin: string;
  tid: string;
  cookies?: Record<string, string> | null;
  timeoutMs?: number;
};

export type QZoneEmotionMetricsVerbose = {
  mode: "real-qzone-emotion-metrics";
  uin: string;
  tid: string;
  cookieStatus: "available" | "missing";
  cookieNames: string[];
  checkedAt: string | null;
  http: QZoneHttpLog[];
  note?: string;
};

export type QZoneEmotionMetricsResult = {
  // PRD = 浏览量（阅读数）。部分账号不返回时为 null。
  visitorCount: number | null;
  likeCount: number;
  commentCount: number;
  forwardCount: number;
  verbose: QZoneEmotionMetricsVerbose;
};

export type QZoneCommentReply = {
  id: string;
  uin: string;
  name: string;
  content: string;
  images: string[];
  createdAt: string | null;
};

export type QZoneComment = {
  id: string;
  uin: string;
  name: string;
  content: string;
  images: string[];
  createdAt: string | null;
  replies: QZoneCommentReply[];
};

export type QZoneEmotionCommentsResult = {
  comments: QZoneComment[];
  verbose: QZoneEmotionMetricsVerbose;
};

export class QZonePublishError extends Error {
  verbose: QZonePublishVerbose;

  constructor(message: string, verbose: QZonePublishVerbose) {
    super(message);
    this.name = "QZonePublishError";
    this.verbose = verbose;
  }
}

export function isAmbiguousQZonePublishTimeout(http: QZoneHttpLog[]) {
  for (let index = http.length - 1; index >= 0; index -= 1) {
    const exchange = http[index];
    if (!exchange) {
      continue;
    }
    if (exchange.label !== "publish_emotion") {
      continue;
    }
    // Once the non-idempotent final POST has been issued, every transport/body
    // failure without a parsed HTTP response is ambiguous. Retrying may duplicate
    // a post that the upstream accepted before the connection failed locally.
    return !exchange.response;
  }
  return false;
}

export class QZoneCommentDeleteError extends Error {
  verbose: QZoneCommentDeleteVerbose;

  constructor(message: string, verbose: QZoneCommentDeleteVerbose) {
    super(message);
    this.name = "QZoneCommentDeleteError";
    this.verbose = verbose;
  }
}

export class QZoneRecallError extends Error {
  verbose: QZoneRecallVerbose;

  constructor(message: string, verbose: QZoneRecallVerbose) {
    super(message);
    this.name = "QZoneRecallError";
    this.verbose = verbose;
  }
}

export class QZoneEmotionMetricsError extends Error {
  verbose: QZoneEmotionMetricsVerbose;

  constructor(message: string, verbose: QZoneEmotionMetricsVerbose) {
    super(message);
    this.name = "QZoneEmotionMetricsError";
    this.verbose = verbose;
  }
}

const publishEndpoint = "https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_publish_v6";
const emotionDetailEndpoint = "https://h5.qzone.qq.com/proxy/domain/taotao.qq.com/cgi-bin/emotion_cgi_msgdetail_v6";
const emotionUpdateEndpoint = "https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_update";
// 实测（2026-10）有效的删除评论端点：delcomment_ugc，域名是 taotao.qzone.qq.com；
// topicId 必须带 QQ 前缀（hostUin_tid），裸 tid 或旧端点 emotion_cgi_delete_comment 都会被网关直接 500。
const emotionDeleteCommentEndpoint = "https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_delcomment_ugc";
// 发表顶层评论走 re_feeds（评论接口）；楼中楼回复走 addreply_ugc（必须带一级评论 commentId + commentUin）。
const emotionCommentPublishEndpoint = "https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_re_feeds";
const emotionCommentReplyEndpoint = "https://user.qzone.qq.com/proxy/domain/taotao.qzone.qq.com/cgi-bin/emotion_cgi_addreply_ugc";
const emotionMetricsEndpoint = "https://user.qzone.qq.com/proxy/domain/r.qzone.qq.com/cgi-bin/user/qz_opcnt2";
const uploadImageEndpoint = "https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image";
const userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

export const qzonePublishRequestTimeoutMs = 30_000;

function combineQZoneAbortSignals(signals: AbortSignal[]) {
  const controller = new AbortController();
  const listeners = new Map<AbortSignal, () => void>();

  const abortFrom = (signal: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(signal.reason);
    }
    for (const [source, listener] of listeners) {
      source.removeEventListener("abort", listener);
    }
    listeners.clear();
  };
  for (const signal of signals) {
    if (signal.aborted) {
      abortFrom(signal);
      break;
    }
    const listener = () => abortFrom(signal);
    listeners.set(signal, listener);
    signal.addEventListener("abort", listener, { once: true });
  }
  return controller.signal;
}

export function qzoneFetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = qzonePublishRequestTimeoutMs,
  fetcher: typeof fetch = globalThis.fetch,
) {
  // 不直接用 AbortSignal.timeout：它依赖一个 unref 定时器，在没有其他 ref 定时器时
  // （例如一个永不 settle 的 fetch 占着事件循环）不会触发，超时就彻底失效。
  // 这里用显式 setTimeout（unref，不阻止进程退出）+ AbortController；
  // 定时器不能随响应头返回就清除，因为读取响应 body 同样可能永不结束。
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`QZone request timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);
  timer.unref?.();
  const signal = init.signal
    ? combineQZoneAbortSignals([init.signal, controller.signal])
    : controller.signal;
  return fetcher(input, { ...init, signal });
}

export async function getQZoneEmotionMetrics(input: QZoneEmotionMetricsInput): Promise<QZoneEmotionMetricsResult> {
  const cookieNames = input.cookies ? Object.keys(input.cookies).sort() : [];
  const cookieHeader = input.cookies ? toCookieHeader(input.cookies) : "";
  const verbose: QZoneEmotionMetricsVerbose = {
    mode: "real-qzone-emotion-metrics",
    uin: input.uin,
    tid: input.tid,
    cookieStatus: input.cookies && cookieNames.length > 0 ? "available" : "missing",
    cookieNames,
    checkedAt: null,
    http: [],
    note: "互动数据来自 QZone qz_opcnt2（appid=311 才会返回 newdata）：LIKE 点赞，PRD 浏览量，PVS 访客，CS 评论，ZS 转发。",
  };

  // 接口要求登录态 + g_tk 签名，缺一不可（无 g_tk 会直接 HTTP 500，无 cookie 返回 login error）。
  if (!input.cookies || cookieNames.length === 0) {
    throw new QZoneEmotionMetricsError("缺少 QZone cookies，无法获取单条互动数据", verbose);
  }
  const pSkey = input.cookies.p_skey || input.cookies.skey;
  if (!pSkey) {
    throw new QZoneEmotionMetricsError("QZone cookies 缺少 p_skey/skey，无法计算 g_tk", verbose);
  }
  const gtk = generateGtk(pSkey);
  const referer = `https://user.qzone.qq.com/${input.uin}`;
  const requestHeaders = {
    cookie: redactCookieHeader(cookieHeader),
    referer,
    "user-agent": userAgent,
  };
  const timeoutMs = input.timeoutMs ?? 10_000;

  // 关键：必须带 appid=311，否则响应不含 newdata 块（拿不到 PRD 浏览量 / CS 评论）。一个接口拿全所有计数。
  const unikey = `http://user.qzone.qq.com/${input.uin}/mood/${input.tid}`;
  const opcntUrl = `${emotionMetricsEndpoint}?g_tk=${encodeURIComponent(String(gtk))}&_stp=${encodeURIComponent(String(Math.floor(Date.now() / 1000)))}&unikey=${encodeURIComponent(unikey)}&appid=311&face=0&fupdate=1`;
  const opcntLog: QZoneHttpLog = {
    label: "emotion_opcnt",
    request: { method: "GET", url: opcntUrl, headers: requestHeaders },
  };
  verbose.http.push(opcntLog);

  const opcntStartedAt = Date.now();
  try {
    const response = await fetch(opcntUrl, {
      headers: { ...requestHeaders, cookie: cookieHeader },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const parsed = parseQZoneResponse(text);
    opcntLog.durationMs = Date.now() - opcntStartedAt;
    opcntLog.response = {
      status: response.status,
      statusText: response.statusText,
      headers: pickResponseHeaders(response.headers),
      body: truncate(text, 8_000),
      parsed,
    };
    if (!response.ok) {
      throw new QZoneEmotionMetricsError(`QZone 互动数据 HTTP ${response.status} ${response.statusText || ""}`.trim(), verbose);
    }
    const counts = parseQZoneEmotionMetricsPayload(parsed);
    verbose.checkedAt = new Date().toISOString();
    return {
      visitorCount: counts.visitorCount,
      likeCount: counts.likeCount,
      commentCount: counts.commentCount,
      forwardCount: counts.forwardCount,
      verbose,
    };
  } catch (caught) {
    if (caught instanceof QZoneEmotionMetricsError) {
      throw caught;
    }
    opcntLog.durationMs = Date.now() - opcntStartedAt;
    opcntLog.error = caught instanceof Error ? caught.message : String(caught);
    throw new QZoneEmotionMetricsError(`QZone 互动数据获取失败：${opcntLog.error}`, verbose);
  }
}

// 拉取单条说说的评论列表（emotion_cgi_msgdetail_v6，含楼中楼 list_3）。仅在已知有评论时调用，避免无谓请求。
export async function getQZoneEmotionComments(input: QZoneEmotionMetricsInput & { num?: number }): Promise<QZoneEmotionCommentsResult> {
  const cookieNames = input.cookies ? Object.keys(input.cookies).sort() : [];
  const cookieHeader = input.cookies ? toCookieHeader(input.cookies) : "";
  const verbose: QZoneEmotionMetricsVerbose = {
    mode: "real-qzone-emotion-metrics",
    uin: input.uin,
    tid: input.tid,
    cookieStatus: input.cookies && cookieNames.length > 0 ? "available" : "missing",
    cookieNames,
    checkedAt: null,
    http: [],
    note: "评论列表来自 emotion_cgi_msgdetail_v6 的 commentlist；楼中楼回复在每条评论的 list_3 中。",
  };

  if (!input.cookies || cookieNames.length === 0) {
    throw new QZoneEmotionMetricsError("缺少 QZone cookies，无法获取评论列表", verbose);
  }
  const pSkey = input.cookies.p_skey || input.cookies.skey;
  if (!pSkey) {
    throw new QZoneEmotionMetricsError("QZone cookies 缺少 p_skey/skey，无法计算 g_tk", verbose);
  }
  const gtk = generateGtk(pSkey);
  const referer = `https://user.qzone.qq.com/${input.uin}`;
  const requestHeaders = {
    cookie: redactCookieHeader(cookieHeader),
    referer,
    "user-agent": userAgent,
  };
  const timeoutMs = input.timeoutMs ?? 10_000;
  const num = Math.min(Math.max(input.num ?? 20, 1), 100);
  const random = Math.random().toString();
  const url = `${emotionDetailEndpoint}?r=${encodeURIComponent(random)}&not_adapt_outpic=1&random=${encodeURIComponent(random)}&tid=${encodeURIComponent(input.tid)}&uin=${encodeURIComponent(input.uin)}&t1_source=1&not_trunc_con=1&need_right=1&pos=0&num=${num}&need_private_comment=1&g_tk=${encodeURIComponent(String(gtk))}`;
  const log: QZoneHttpLog = {
    label: "emotion_comments",
    request: { method: "GET", url, headers: requestHeaders },
  };
  verbose.http.push(log);

  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      headers: { ...requestHeaders, cookie: cookieHeader },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const parsed = parseQZoneResponse(text);
    log.durationMs = Date.now() - startedAt;
    log.response = {
      status: response.status,
      statusText: response.statusText,
      headers: pickResponseHeaders(response.headers),
      body: truncate(text, 8_000),
      parsed,
    };
    if (!response.ok) {
      throw new QZoneEmotionMetricsError(`QZone 评论列表 HTTP ${response.status} ${response.statusText || ""}`.trim(), verbose);
    }
    const comments = parseQZoneCommentList(parsed);
    verbose.checkedAt = new Date().toISOString();
    return { comments, verbose };
  } catch (caught) {
    if (caught instanceof QZoneEmotionMetricsError) {
      throw caught;
    }
    log.durationMs = Date.now() - startedAt;
    log.error = caught instanceof Error ? caught.message : String(caught);
    throw new QZoneEmotionMetricsError(`QZone 评论列表获取失败：${log.error}`, verbose);
  }
}

export type QZoneUploadImage = { name: string; bytes: Uint8Array };

// 一条稿件的图片分组：渲染卡片（可选）+ 该稿件的配图（按原顺序）。
export type QZonePublishImageGroup = { renderedCard?: Uint8Array | undefined; images?: QZoneUploadImage[] | undefined };

/**
 * 构造一条说说要上传的图片序列：先所有渲染卡片图（按顺序），再所有投稿原图。
 * 单条模式渲染卡片只有 1 张；批量模式可有多张（每条稿件一张卡片）。
 */
export function buildPublishImageList(renderedCards: Uint8Array[], images?: QZoneUploadImage[]): QZoneUploadImage[] {
  return [
    ...renderedCards.map((bytes, index) => ({ name: `rendered-card-${index + 1}.jpg`, bytes })),
    ...(images ?? []),
  ];
}

/**
 * 按稿件分组交错构造图片序列：每条稿件先放它自己的渲染卡片，紧跟它自己的配图，
 * 再到下一条稿件——即「稿件1渲染图、稿件1配图…、稿件2渲染图、稿件2配图…」。
 * 这样多条稿件批量发到一条说说时，图片不会出现「所有渲染图在前、所有配图在后」的错乱顺序。
 */
export function buildPublishImageListFromGroups(groups: QZonePublishImageGroup[]): QZoneUploadImage[] {
  const result: QZoneUploadImage[] = [];
  groups.forEach((group, groupIndex) => {
    if (group.renderedCard) {
      result.push({ name: `rendered-card-${groupIndex + 1}.jpg`, bytes: group.renderedCard });
    }
    for (const image of group.images ?? []) {
      result.push(image);
    }
  });
  return result;
}

export async function publishToQZone(input: QZonePublishInput): Promise<QZonePublishResult> {
  const cookieNames = input.cookies ? Object.keys(input.cookies).sort() : [];
  const uin = normalizeUin(input.cookies);
  const groups = input.imageGroups;
  const renderedCards = groups
    ? groups.flatMap((group) => (group.renderedCard ? [group.renderedCard] : []))
    : input.renderedCards ?? (input.renderedCard ? [input.renderedCard] : []);
  // 优先使用按稿件分组的交错顺序；否则退回旧的「先全部渲染图再全部配图」。
  const imagesToUpload = groups
    ? buildPublishImageListFromGroups(groups)
    : buildPublishImageList(renderedCards, input.images);
  const renderedBytes = renderedCards.reduce((sum, card) => sum + card.byteLength, 0);
  const originalImageCount = groups
    ? groups.reduce((sum, group) => sum + (group.images?.length ?? 0), 0)
    : input.images?.length ?? input.imageUrls.length;
  const verbose: QZonePublishVerbose = {
    mode: "real-qzone",
    targetName: input.targetName,
    renderedBytes,
    imageCount: renderedCards.length + originalImageCount,
    renderedImageIncluded: renderedCards.length > 0,
    uploadedImages: [],
    cookieStatus: input.cookies && cookieNames.length > 0 ? "available" : "missing",
    cookieNames,
    uin,
    qzoneTid: null,
    publishedAt: null,
    http: [],
    note: "发布正文来自机器人配文模板；稿件正文会进入渲染图，渲染图和投稿原图会作为 QZone 说说图片上传。",
  };

  if (!input.cookies || cookieNames.length === 0) {
    throw new QZonePublishError("缺少 QZone cookies，无法发布到 QQ 空间", verbose);
  }

  const pSkey = input.cookies.p_skey || input.cookies.skey;
  if (!pSkey) {
    throw new QZonePublishError("QZone cookies 缺少 p_skey/skey，无法计算 g_tk", verbose);
  }

  if (!uin) {
    throw new QZonePublishError("QZone cookies 缺少 uin/ptui_loginuin，无法确定发布账号", verbose);
  }

  const gtk = generateGtk(pSkey);
  const url = `${publishEndpoint}?g_tk=${encodeURIComponent(String(gtk))}`;
  const cookieHeader = toCookieHeader(input.cookies);
  const referer = `https://user.qzone.qq.com/${uin}`;
  const requestHeaders = {
    "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
    cookie: redactCookieHeader(cookieHeader),
    origin: "https://user.qzone.qq.com",
    referer,
    "user-agent": userAgent,
  };
  const uploadResults = [];
  for (const image of imagesToUpload) {
    uploadResults.push(await uploadQZoneImage({ image, cookies: input.cookies, cookieHeader, headers: requestHeaders, gtk, uin, verbose }));
  }

  const body = createPublishBody(input, uin, uploadResults);
  const log: QZoneHttpLog = {
    label: "publish_emotion",
    request: {
      method: "POST",
      url,
      headers: requestHeaders,
      body: Object.fromEntries(body.entries()),
    },
  };
  verbose.http.push(log);

  const startedAt = Date.now();
  try {
    const response = await qzoneFetchWithTimeout(url, {
      method: "POST",
      headers: {
        ...requestHeaders,
        cookie: cookieHeader,
      },
      body,
    });
    const text = await response.text();
    const parsed = parseQZoneResponse(text);
    log.durationMs = Date.now() - startedAt;
    log.response = {
      status: response.status,
      statusText: response.statusText,
      headers: pickResponseHeaders(response.headers),
      body: truncate(text, 8_000),
      parsed,
    };

    const success = isPublishSuccess(response, parsed);
    if (!success.ok) {
      throw new QZonePublishError(success.message, verbose);
    }

    verbose.publishedAt = new Date().toISOString();
    verbose.qzoneTid = success.qzoneTid;
    return {
      externalId: success.externalId,
      qzoneTid: success.qzoneTid,
      verbose,
    };
  } catch (caught) {
    if (caught instanceof QZonePublishError) {
      throw caught;
    }
    log.durationMs = Date.now() - startedAt;
    log.error = caught instanceof Error ? caught.message : String(caught);
    throw new QZonePublishError(`QZone 发布请求失败：${log.error}`, verbose);
  }
}

export async function setQZoneEmotionPrivate(input: QZoneRecallInput): Promise<QZoneRecallResult> {
  const cookieNames = input.cookies ? Object.keys(input.cookies).sort() : [];
  const uin = normalizeUin(input.cookies);
  const verbose: QZoneRecallVerbose = {
    mode: "real-qzone-recall",
    targetName: input.targetName,
    externalId: input.externalId,
    cookieStatus: input.cookies && cookieNames.length > 0 ? "available" : "missing",
    cookieNames,
    uin,
    recalledAt: null,
    http: [],
    note: "撤回不会删除 QQ 空间说说，而是通过 QZone 访问权限把说说改为仅自己可见。",
  };

  if (!input.cookies || cookieNames.length === 0) {
    throw new QZoneRecallError("缺少 QZone cookies，无法撤回 QQ 空间说说", verbose);
  }

  const pSkey = input.cookies.p_skey || input.cookies.skey;
  if (!pSkey) {
    throw new QZoneRecallError("QZone cookies 缺少 p_skey/skey，无法计算 g_tk", verbose);
  }

  if (!uin) {
    throw new QZoneRecallError("QZone cookies 缺少 uin/ptui_loginuin，无法确定发布账号", verbose);
  }

  const gtk = generateGtk(pSkey);
  const cookieHeader = toCookieHeader(input.cookies);
  const requestHeaders = {
    "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
    cookie: redactCookieHeader(cookieHeader),
    origin: "https://user.qzone.qq.com",
    referer: `https://user.qzone.qq.com/${uin}/main`,
    "user-agent": userAgent,
  };

  const detail = await getQZoneEmotionDetail({
    tid: input.externalId,
    uin,
    gtk,
    cookieHeader,
    headers: requestHeaders,
    verbose,
  });
  await updateQZoneEmotionRight({
    tid: input.externalId,
    uin,
    gtk,
    cookieHeader,
    headers: requestHeaders,
    detail,
    verbose,
  });

  verbose.recalledAt = new Date().toISOString();
  return {
    externalId: input.externalId,
    verbose,
  };
}

/**
 * 删除说说的顶层评论（会连带楼中楼回复）。
 * 需要说说作者（即墙号 bot）本人的 cookies。
 */
export async function deleteQZoneEmotionComment(input: QZoneCommentDeleteInput): Promise<QZoneCommentDeleteResult> {
  const cookieNames = input.cookies ? Object.keys(input.cookies).sort() : [];
  // QZone 页面请求里 hostUin 从不带前导 0（cookies 里的 uin 是 0xxxxxxxxx 形式）。
  const rawUin = normalizeUin(input.cookies);
  const uin = rawUin ? (rawUin.replace(/^0+/, "") || rawUin) : "";
  const verbose: QZoneCommentDeleteVerbose = {
    mode: "real-qzone-comment-delete",
    targetName: input.targetName,
    externalId: input.externalId,
    commentId: input.commentId,
    cookieStatus: input.cookies && cookieNames.length > 0 ? "available" : "missing",
    cookieNames,
    uin,
    deletedAt: null,
    http: [],
    note: "通过墙号（说说作者）身份删除指定评论，顶层评论删除会连带楼中楼。",
  };

  if (!input.cookies || cookieNames.length === 0) {
    throw new QZoneCommentDeleteError("缺少 QZone cookies，无法删除评论", verbose);
  }
  const pSkey = input.cookies.p_skey || input.cookies.skey;
  if (!pSkey) {
    throw new QZoneCommentDeleteError("QZone cookies 缺少 p_skey/skey，无法计算 g_tk", verbose);
  }
  if (!uin) {
    throw new QZoneCommentDeleteError("QZone cookies 缺少 uin/ptui_loginuin，无法确定操作账号", verbose);
  }

  const gtk = generateGtk(pSkey);
  const cookieHeader = toCookieHeader(input.cookies);
  const url = `${emotionDeleteCommentEndpoint}?g_tk=${encodeURIComponent(String(gtk))}`;
  const body = new URLSearchParams();
  body.set("uin", uin);
  body.set("hostUin", uin);
  // UGC 删除接口的 topicId 是全局标识：hostUin_tid
  body.set("topicId", `${uin}_${input.externalId}`);
  body.set("commentId", input.commentId);
  body.set("inCharset", "");
  body.set("outCharset", "");
  body.set("ref", "");
  body.set("hostuin", uin);
  body.set("code_version", "1");
  body.set("format", "fs");
  body.set("qzreferrer", "https://user.qzone.qq.com/proxy/domain/qzs.qq.com/qzone/app/mood_v6/html/index.html");

  const log: QZoneHttpLog = {
    label: "comment_delete",
    request: {
      method: "POST",
      url,
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        cookie: redactCookieHeader(cookieHeader),
        origin: "https://user.qzone.qq.com",
        referer: `https://user.qzone.qq.com/${uin}/main`,
        "user-agent": userAgent,
      },
      body: Object.fromEntries(body.entries()),
    },
  };
  verbose.http.push(log);

  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...log.request.headers,
        cookie: cookieHeader,
      },
      body,
      // 删除请求必须限时：挂起的响应会拖住整个删除路由，也占着租约外的调用现场。
      signal: AbortSignal.timeout(input.timeoutMs ?? 10_000),
    });
    const text = await response.text();
    // delcomment_ugc 返回 HTML 包裹的 frameElement.callback(JSON)
    const parsed = parseQZoneFrameCallbackResponse(text);
    log.durationMs = Date.now() - startedAt;
    log.response = {
      status: response.status,
      statusText: response.statusText,
      headers: pickResponseHeaders(response.headers),
      body: truncate(text, 8_000),
      parsed,
    };

    const success = isCommentDeleteSuccess(response, parsed, text);
    if (!success.ok) {
      throw new QZoneCommentDeleteError(success.message, verbose);
    }
    verbose.deletedAt = new Date().toISOString();
    return {
      externalId: input.externalId,
      commentId: input.commentId,
      verbose,
    };
  } catch (caught) {
    if (caught instanceof QZoneCommentDeleteError) {
      throw caught;
    }
    log.durationMs = Date.now() - startedAt;
    log.error = caught instanceof Error ? caught.message : String(caught);
    throw new QZoneCommentDeleteError(`QZone 评论删除请求失败：${log.error}`, verbose);
  }
}

async function submitQZoneEmotionComment(input: QZoneCommentPublishInput): Promise<QZoneCommentPublishResult> {
  const cookieNames = input.cookies ? Object.keys(input.cookies).sort() : [];
  const rawUin = normalizeUin(input.cookies);
  const uin = rawUin ? (rawUin.replace(/^0+/, "") || rawUin) : "";
  const isReply = Boolean(input.replyToCommentId);
  const atUin = input.atUin ? input.atUin.replace(/\D/g, "") : "";
  const verbose: QZoneCommentPublishVerbose = {
    mode: "real-qzone-comment-publish",
    targetName: input.targetName,
    externalId: input.externalId,
    replyToCommentId: input.replyToCommentId ?? null,
    cookieStatus: input.cookies && cookieNames.length > 0 ? "available" : "missing",
    cookieNames,
    uin: uin || null,
    viaAt: Boolean(atUin),
    publishedAt: null,
    http: [],
    note: isReply
      ? "楼中楼回复走 emotion_cgi_addreply_ugc（commentId=一级评论 tid，commentUin=被回复评论作者 QQ）。"
      : "顶层评论走 emotion_cgi_re_feeds（评论接口），topicId 为 hostUin_tid__1。",
  };

  if (!input.cookies || cookieNames.length === 0) {
    throw new QZoneCommentPublishError("缺少 QZone cookies，无法发表评论", "auth", verbose);
  }
  const pSkey = input.cookies.p_skey || input.cookies.skey;
  if (!pSkey) {
    throw new QZoneCommentPublishError("QZone cookies 缺少 p_skey/skey，无法计算 g_tk", "auth", verbose);
  }
  if (!uin) {
    throw new QZoneCommentPublishError("QZone cookies 缺少 uin/ptui_loginuin，无法确定操作账号", "auth", verbose);
  }
  if (isReply && !input.replyToCommentUin?.replace(/\D/g, "")) {
    throw new QZoneCommentPublishError("回复评论缺少被回复者 QQ 号（commentUin）", "rejected", verbose);
  }

  const gtk = generateGtk(pSkey);
  const cookieHeader = toCookieHeader(input.cookies);
  const endpoint = isReply ? emotionCommentReplyEndpoint : emotionCommentPublishEndpoint;
  const url = `${endpoint}?g_tk=${encodeURIComponent(String(gtk))}`;
  const body = new URLSearchParams();
  body.set("topicId", `${uin}_${input.externalId}__1`);
  body.set("feedsType", "100");
  body.set("inCharset", "utf-8");
  body.set("outCharset", "utf-8");
  body.set("plat", "qzone");
  body.set("source", "ic");
  body.set("hostUin", uin);
  body.set("isSignIn", "");
  body.set("platformid", "50");
  body.set("uin", uin);
  body.set("format", "fs");
  body.set("ref", "feeds");
  body.set("content", input.content);
  body.set("richval", "");
  body.set("richtype", "");
  body.set("private", "0");
  body.set("paramstr", "1");
  body.set("code_version", "1");
  body.set("qzreferrer", `https://user.qzone.qq.com/${uin}`);
  if (atUin) {
    body.set("atUin", atUin);
  }
  if (isReply && input.replyToCommentId) {
    body.set("commentId", input.replyToCommentId);
    body.set("commentUin", (input.replyToCommentUin ?? "").replace(/\D/g, ""));
  }

  const log: QZoneHttpLog = {
    label: isReply ? "comment_reply" : "comment_publish",
    request: {
      method: "POST",
      url,
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        cookie: redactCookieHeader(cookieHeader),
        origin: "https://user.qzone.qq.com",
        referer: `https://user.qzone.qq.com/${uin}/main`,
        "user-agent": userAgent,
      },
      body: Object.fromEntries(body.entries()),
    },
  };
  verbose.http.push(log);

  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...log.request.headers,
        cookie: cookieHeader,
      },
      body,
      signal: AbortSignal.timeout(input.timeoutMs ?? 10_000),
    });
    const text = await response.text();
    const parsed = parseQZoneFrameCallbackResponse(text);
    log.durationMs = Date.now() - startedAt;
    log.response = {
      status: response.status,
      statusText: response.statusText,
      headers: pickResponseHeaders(response.headers),
      body: truncate(text, 8_000),
      parsed,
    };

    if (response.status === 401 || response.status === 403) {
      throw new QZoneCommentPublishError(`QZone 评论发表 HTTP ${response.status}`, "auth", verbose);
    }
    const outcome = isCommentPublishSuccess(response, parsed, text, Boolean(atUin), isReply);
    if (!outcome.ok) {
      throw new QZoneCommentPublishError(outcome.message, outcome.kind, verbose);
    }
    verbose.publishedAt = new Date().toISOString();
    return {
      externalId: input.externalId,
      commentId: outcome.commentId,
      publishedAt: verbose.publishedAt,
      viaAt: Boolean(atUin),
      verbose,
    };
  } catch (caught) {
    if (caught instanceof QZoneCommentPublishError) {
      throw caught;
    }
    log.durationMs = Date.now() - startedAt;
    log.error = caught instanceof Error ? caught.message : String(caught);
    const isTimeout = caught instanceof Error && /timeout|timed out|abort/i.test(caught.message);
    throw new QZoneCommentPublishError(
      `QZone 评论发表请求失败：${log.error}`,
      isTimeout ? "network" : "unknown",
      verbose,
    );
  }
}

/** 发表顶层评论（emotion_cgi_re_feeds）。 */
export async function publishQZoneEmotionComment(input: QZoneCommentPublishInput): Promise<QZoneCommentPublishResult> {
  if (input.replyToCommentId) {
    throw new QZoneCommentPublishError("publishQZoneEmotionComment 不能传 replyToCommentId，请使用 replyQZoneEmotionComment", "rejected", {
      mode: "real-qzone-comment-publish",
      targetName: input.targetName,
      externalId: input.externalId,
      replyToCommentId: input.replyToCommentId,
      cookieStatus: input.cookies && Object.keys(input.cookies).length > 0 ? "available" : "missing",
      cookieNames: input.cookies ? Object.keys(input.cookies).sort() : [],
      uin: null,
      viaAt: false,
      publishedAt: null,
      http: [],
    });
  }
  return submitQZoneEmotionComment(input);
}

/** 回复评论（楼中楼，emotion_cgi_addreply_ugc）。 */
export async function replyQZoneEmotionComment(input: QZoneCommentPublishInput): Promise<QZoneCommentPublishResult> {
  if (!input.replyToCommentId) {
    throw new QZoneCommentPublishError("replyQZoneEmotionComment 缺少 replyToCommentId", "rejected", {
      mode: "real-qzone-comment-publish",
      targetName: input.targetName,
      externalId: input.externalId,
      replyToCommentId: null,
      cookieStatus: input.cookies && Object.keys(input.cookies).length > 0 ? "available" : "missing",
      cookieNames: input.cookies ? Object.keys(input.cookies).sort() : [],
      uin: null,
      viaAt: false,
      publishedAt: null,
      http: [],
    });
  }
  return submitQZoneEmotionComment(input);
}

function isCommentPublishSuccess(
  response: Response,
  parsed: unknown,
  rawText: string,
  requestedAt: boolean,
  isReply: boolean,
): { ok: true; commentId: string | null } | { ok: false; kind: QZoneCommentPublishErrorKind; message: string } {
  if (!response.ok) {
    return { ok: false, kind: "rejected", message: `QZone 评论发表 HTTP ${response.status} ${response.statusText || ""}`.trim() };
  }
  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    const numericFlags = [record.code, record.ret, record.subcode].map(toNumber).filter((value): value is number => value !== null);
    const nonZero = numericFlags.find((value) => value !== 0);
    const message = String(record.message ?? record.msg ?? "");
    if (nonZero !== undefined) {
      const atRejected = requestedAt && /(?:不可|不能|无法).{0,4}@|@.{0,6}(?:失败|拒绝|无效|不合法)|非好友|提及|mention/i.test(message);
      return {
        ok: false,
        kind: atRejected ? "at_rejected" : "rejected",
        message: `QZone 评论发表被拒绝：${message || `返回码 ${nonZero}`}`,
      };
    }
    // 部分响应只有 comment id 或成功标记而没有 code；reply 接口错误码 -10049 表示父评论作者不匹配。
    const commentId = findCommentId(record);
    if (commentId || numericFlags.includes(0)) {
      return { ok: true, commentId };
    }
    if (record.code === undefined && record.ret === undefined && record.subcode === undefined && message) {
      // 只接受完整的正向成功文案，避免「发布不成功」这类包含「成功」的失败提示被误判成功。
      if (/^(?:成功|操作成功|发布成功|评论成功|回复成功|succ(?:ess)?|ok)[!！。.\s]*$/i.test(message.trim())) {
        return { ok: true, commentId: null };
      }
    }
  }
  if (/callback\(\s*0\s*\)/i.test(rawText)) {
    return { ok: true, commentId: null };
  }
  if (isReply && /-10049/.test(rawText)) {
    return { ok: false, kind: "rejected", message: "QZone 回复评论被拒绝：父评论作者 QQ 不匹配（-10049）" };
  }
  return {
    ok: false,
    kind: "unknown",
    message: requestedAt ? "QZone 评论发表响应缺少成功标记（可能 @ 被拒）" : "QZone 评论发表响应缺少成功标记",
  };
}

function findCommentId(record: Record<string, unknown>): string | null {
  const direct = firstString(record.commentId, record.commentid, record.comment_id, record.tid);
  if (direct) return direct;
  const data = record.data;
  if (data && typeof data === "object") {
    const nested = data as Record<string, unknown>;
    return firstString(nested.commentId, nested.commentid, nested.comment_id, nested.tid, nested.id);
  }
  return null;
}

async function uploadQZoneImage({
  image,
  cookies,
  cookieHeader,
  headers,
  gtk,
  uin,
  verbose,
}: {
  image: { name: string; bytes: Uint8Array };
  cookies: Record<string, string>;
  cookieHeader: string;
  headers: Record<string, string>;
  gtk: number;
  uin: string;
  verbose: QZonePublishVerbose;
}) {
  const body = new URLSearchParams();
  body.set("filename", image.name);
  body.set("zzpanelkey", "");
  body.set("uploadtype", "1");
  body.set("albumtype", "7");
  body.set("exttype", "0");
  body.set("skey", cookies.skey || cookies.p_skey || "");
  body.set("zzpaneluin", uin);
  body.set("p_uin", uin);
  body.set("uin", uin);
  body.set("p_skey", cookies.p_skey || cookies.skey || "");
  body.set("output_type", "json");
  body.set("qzonetoken", "");
  body.set("refer", "shuoshuo");
  body.set("charset", "utf-8");
  body.set("output_charset", "utf-8");
  body.set("upload_hd", "1");
  body.set("hd_width", "2048");
  body.set("hd_height", "10000");
  body.set("hd_quality", "96");
  body.set("backUrls", "http://upbak.photo.qzone.qq.com/cgi-bin/upload/cgi_upload_image,http://119.147.64.75/cgi-bin/upload/cgi_upload_image");
  body.set("url", `${uploadImageEndpoint}?g_tk=${gtk}`);
  body.set("base64", "1");
  body.set("picfile", toBase64(image.bytes));

  const log: QZoneHttpLog = {
    label: `upload_image:${image.name}`,
    request: {
      method: "POST",
      url: uploadImageEndpoint,
      headers,
      body: redactQZoneRequestBodyForLog(body, {
        picfile: `<base64 ${image.bytes.byteLength} bytes>`,
      }),
    },
  };
  verbose.http.push(log);

  const startedAt = Date.now();
  try {
    const response = await qzoneFetchWithTimeout(uploadImageEndpoint, {
      method: "POST",
      headers: {
        ...headers,
        cookie: cookieHeader,
      },
      body,
    });
    const text = await response.text();
    const parsed = parseQZoneUploadResponse(text);
    log.durationMs = Date.now() - startedAt;
    log.response = {
      status: response.status,
      statusText: response.statusText,
      headers: pickResponseHeaders(response.headers),
      body: truncate(text, 8_000),
      parsed,
    };

    if (!response.ok) {
      // 非 2xx 响应可能携带 QZone 的明确拒绝（如嵌套的登录错误），优先暴露真实原因
      // （含「登录」才能被发布流程识别为登录态失效）；无法判定拒绝原因时退回笼统的 HTTP 状态错误
      const rejection = findUploadRejectionReason(parsed);
      throw new QZonePublishError(
        rejection ?? `QZone 图片上传 HTTP ${response.status} ${response.statusText || ""}`.trim(),
        verbose,
      );
    }
    const uploadInfo = getPicBoAndRichval(parsed, text);
    const result = {
      name: image.name,
      bytes: image.bytes.byteLength,
      ...uploadInfo,
    };
    verbose.uploadedImages.push(result);
    return result;
  } catch (caught) {
    if (caught instanceof QZonePublishError) {
      throw caught;
    }
    log.durationMs = Date.now() - startedAt;
    log.error = caught instanceof Error ? caught.message : String(caught);
    throw new QZonePublishError(`QZone 图片上传失败：${log.error}`, verbose);
  }
}

async function getQZoneEmotionDetail({
  tid,
  uin,
  gtk,
  cookieHeader,
  headers,
  verbose,
}: {
  tid: string;
  uin: string;
  gtk: number;
  cookieHeader: string;
  headers: Record<string, string>;
  verbose: QZoneRecallVerbose;
}) {
  const random = Math.random().toString();
  const url = `${emotionDetailEndpoint}?r=${encodeURIComponent(random)}&not_adapt_outpic=1&random=${encodeURIComponent(random)}&tid=${encodeURIComponent(tid)}&uin=${encodeURIComponent(uin)}&t1_source=1&not_trunc_con=1&need_right=1&g_tk=${encodeURIComponent(String(gtk))}`;
  const log: QZoneHttpLog = {
    label: "recall_detail",
    request: {
      method: "GET",
      url,
      headers,
    },
  };
  verbose.http.push(log);

  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      headers: {
        ...headers,
        cookie: cookieHeader,
      },
    });
    const text = await response.text();
    const parsed = parseQZoneResponse(text);
    log.durationMs = Date.now() - startedAt;
    log.response = {
      status: response.status,
      statusText: response.statusText,
      headers: pickResponseHeaders(response.headers),
      body: truncate(text, 8_000),
      parsed,
    };
    if (!response.ok) {
      throw new QZoneRecallError(`QZone 说说详情 HTTP ${response.status} ${response.statusText || ""}`.trim(), verbose);
    }
    return parseEmotionDetail(parsed, verbose);
  } catch (caught) {
    if (caught instanceof QZoneRecallError) {
      throw caught;
    }
    log.durationMs = Date.now() - startedAt;
    log.error = caught instanceof Error ? caught.message : String(caught);
    throw new QZoneRecallError(`QZone 说说详情获取失败：${log.error}`, verbose);
  }
}

async function updateQZoneEmotionRight({
  tid,
  uin,
  gtk,
  cookieHeader,
  headers,
  detail,
  verbose,
}: {
  tid: string;
  uin: string;
  gtk: number;
  cookieHeader: string;
  headers: Record<string, string>;
  detail: QZoneEmotionDetail;
  verbose: QZoneRecallVerbose;
}) {
  const url = `${emotionUpdateEndpoint}?g_tk=${encodeURIComponent(String(gtk))}`;
  const body = createRecallBody(tid, uin, detail);
  const log: QZoneHttpLog = {
    label: "recall_update_private",
    request: {
      method: "POST",
      url,
      headers,
      body: Object.fromEntries(body.entries()),
    },
  };
  verbose.http.push(log);

  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        cookie: cookieHeader,
      },
      body,
    });
    const text = await response.text();
    const parsed = parseQZoneResponse(text);
    log.durationMs = Date.now() - startedAt;
    log.response = {
      status: response.status,
      statusText: response.statusText,
      headers: pickResponseHeaders(response.headers),
      body: truncate(text, 8_000),
      parsed,
    };

    const success = isRecallSuccess(response, parsed, text);
    if (!success.ok) {
      throw new QZoneRecallError(success.message, verbose);
    }
  } catch (caught) {
    if (caught instanceof QZoneRecallError) {
      throw caught;
    }
    log.durationMs = Date.now() - startedAt;
    log.error = caught instanceof Error ? caught.message : String(caught);
    throw new QZoneRecallError(`QZone 撤回请求失败：${log.error}`, verbose);
  }
}

function createPublishBody(input: QZonePublishInput, uin: string, uploadedImages: Array<{ picBo: string; richval: string }>) {
  const body = new URLSearchParams();
  body.set("syn_tweet_verson", "1");
  body.set("paramstr", "1");
  body.set("pic_template", "");
  body.set("richtype", "");
  body.set("richval", "");
  body.set("special_url", "");
  body.set("subrichtype", "");
  body.set("who", "1");
  body.set("con", input.text);
  body.set("feedversion", "1");
  body.set("ver", "1");
  body.set("ugc_right", "1");
  body.set("to_sign", "0");
  body.set("hostuin", uin);
  body.set("code_version", "1");
  body.set("format", "json");
  body.set("qzreferrer", `https://user.qzone.qq.com/${uin}`);
  if (uploadedImages.length > 0) {
    body.set("pic_bo", uploadedImages.map((image) => image.picBo).join(","));
    body.set("richtype", "1");
    body.set("richval", uploadedImages.map((image) => image.richval).join("\t"));
  }
  return body;
}

type QZoneEmotionDetail = {
  content: string;
  pictures: Array<{
    picId: string;
    picType: string;
    height: string;
    width: string;
    smallUrl: string;
  }>;
};

function parseEmotionDetail(parsed: unknown, verbose: QZoneRecallVerbose): QZoneEmotionDetail {
  if (!parsed || typeof parsed !== "object") {
    throw new QZoneRecallError("QZone 说说详情没有返回可解析的 JSON", verbose);
  }
  const record = parsed as Record<string, unknown>;
  const code = toNumber(record.code ?? record.ret);
  if (code !== null && code !== 0) {
    throw new QZoneRecallError(`QZone 说说详情被拒绝：${String(record.message ?? record.msg ?? `返回码 ${code}`)}`, verbose);
  }
  const content = firstString(record.content, record.con);
  if (content === null) {
    throw new QZoneRecallError("QZone 说说详情缺少正文内容", verbose);
  }

  const rawPictures = Array.isArray(record.pic) ? record.pic : [];
  const pictures = rawPictures
    .map((item) => {
      if (!item || typeof item !== "object") {
        return null;
      }
      const picture = item as Record<string, unknown>;
      const picId = firstString(picture.pic_id, picture.picId);
      const picType = firstString(picture.pictype, picture.picType, picture.type);
      const height = firstString(picture.height);
      const width = firstString(picture.width);
      const smallUrl = firstString(picture.smallurl, picture.smallUrl, picture.url);
      if (!picId || !picType || !height || !width || !smallUrl) {
        return null;
      }
      return {
        picId,
        picType,
        height,
        width,
        smallUrl,
      };
    })
    .filter((item): item is QZoneEmotionDetail["pictures"][number] => item !== null);

  return {
    content,
    pictures,
  };
}

function createRecallBody(tid: string, uin: string, detail: QZoneEmotionDetail) {
  const body = new URLSearchParams();
  body.set("syn_tweet_verson", "1");
  body.set("tid", tid);
  body.set("paramstr", "1");
  body.set("pic_template", "");
  body.set("richtype", "");
  body.set("richval", "");
  body.set("special_url", "");
  body.set("subrichtype", "");
  body.set("con", detail.content);
  body.set("feedversion", "1");
  body.set("ver", "1");
  body.set("ugc_right", "64");
  body.set("to_sign", "0");
  body.set("ugcright_id", tid);
  body.set("hostuin", uin);
  body.set("code_version", "1");
  body.set("format", "fs");
  body.set("qzreferrer", `https://user.qzone.qq.com/${uin}/main`);

  const richvals: string[] = [];
  const picBos: string[] = [];
  for (const picture of detail.pictures) {
    const parts = picture.picId.split(",");
    const albumId = parts[1];
    const lloc = parts[2];
    if (!albumId || !lloc) {
      continue;
    }
    richvals.push(`,${albumId},${lloc},${lloc},${picture.picType},${picture.height},${picture.width},,0,0`);
    const picBo = extractPicBo(picture.smallUrl);
    if (picBo) {
      picBos.push(picBo);
    }
  }

  if (richvals.length > 0 && picBos.length > 0) {
    body.set("richtype", "1");
    body.set("subrichtype", "1");
    body.set("richval", richvals.join("\t"));
    body.set("pic_bo", picBos.join("\t"));
  }
  return body;
}

function extractPicBo(value: string) {
  try {
    const parsed = new URL(value);
    const bo = parsed.searchParams.get("bo");
    if (bo) {
      return bo;
    }
  } catch {
    // Fall through to the historical split-based parser.
  }
  return value.split("bo=")[1]?.split("&")[0] ?? null;
}

/** OneBot CQ 码转义：QZone 返回的错误文本会拼进群通知消息，先中和其中的 CQ 语法防止消息段注入 */
function sanitizeCqSyntax(value: string) {
  return value.replaceAll("[", "&#91;").replaceAll("]", "&#93;");
}

/** 从上传响应提取拒绝原因；仅当 ret 是非零数字时返回，否则返回 null 交给上层按 HTTP 状态兜底。 */
function findUploadRejectionReason(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  // QZone 的错误响应可能把 ret/msg 嵌在 data 里（如 {"data":{"ret":-100,"msg":"登录失败…"}}），
  // 成功响应则是顶层 {"ret":0,"data":{...}}，两种形状都要识别。
  const nestedData = record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : null;
  const ret = toNumber(record.ret) ?? (nestedData ? toNumber(nestedData.ret) : null);
  if (ret === null || ret === 0) {
    return null;
  }
  const candidates = [nestedData?.message, nestedData?.msg, record.message, record.msg];
  // 含「登录」的消息优先（无论嵌套还是顶层），保证登录态失效判定总能命中；
  // 其余情况按嵌套 → 顶层取第一个非空值
  const loginMessage = candidates.find((value) => typeof value === "string" && value.includes("登录"));
  const reason = firstString(loginMessage, ...candidates) ?? `错误码 ${ret}`;
  return `QZone 图片上传被拒绝：${sanitizeCqSyntax(reason)}`;
}

function getPicBoAndRichval(parsed: unknown, rawText: string) {
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`QZone 图片上传没有返回可解析的 JSON：${sanitizeCqSyntax(truncate(rawText, 300))}`);
  }
  const rejection = findUploadRejectionReason(parsed);
  if (rejection) {
    throw new Error(rejection);
  }
  const record = parsed as Record<string, unknown>;
  const nestedData = record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : null;
  const ret = toNumber(record.ret) ?? (nestedData ? toNumber(nestedData.ret) : null);
  if (ret === null) {
    throw new Error(`QZone 图片上传无法识别的响应：${sanitizeCqSyntax(truncate(rawText, 300))}`);
  }
  const data = record.data;
  if (!data || typeof data !== "object") {
    throw new Error("QZone 图片上传响应缺少 data");
  }
  const item = data as Record<string, unknown>;
  const url = firstString(item.url);
  const albumid = firstString(item.albumid);
  const lloc = firstString(item.lloc);
  const sloc = firstString(item.sloc);
  const type = firstString(item.type);
  const height = firstString(item.height);
  const width = firstString(item.width);
  const picBo = url?.split("&bo=")[1];
  if (!picBo || !albumid || !lloc || !sloc || !type || !height || !width) {
    throw new Error("QZone 图片上传响应缺少 pic_bo/richval 必要字段");
  }
  return {
    picBo,
    richval: `,${albumid},${lloc},${sloc},${type},${height},${width},,${height},${width}`,
  };
}

function normalizeUin(cookies: Record<string, string> | null | undefined) {
  if (!cookies) {
    return null;
  }
  const candidate = cookies.uin || cookies.ptui_loginuin || cookies.pt2gguin || cookies.qq;
  if (!candidate) {
    return null;
  }
  const digits = candidate.replace(/\D/g, "");
  return digits.length > 0 ? digits : null;
}

function generateGtk(skey: string) {
  let hash = 5381;
  for (let index = 0; index < skey.length; index += 1) {
    hash += (hash << 5) + skey.charCodeAt(index);
  }
  return hash & 0x7fffffff;
}

function toCookieHeader(cookies: Record<string, string>) {
  return Object.entries(cookies)
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function redactCookieHeader(value: string) {
  if (!value) {
    return "";
  }
  return value
    .split(";")
    .map((part) => {
      const [name] = part.trim().split("=");
      return name ? `${name}=<redacted>` : "<redacted>";
    })
    .join("; ");
}

function pickResponseHeaders(headers: Headers) {
  const picked: Record<string, string> = {};
  for (const name of ["content-type", "date", "server", "set-cookie"]) {
    const value = headers.get(name);
    if (value) {
      picked[name] = name === "set-cookie" ? "<redacted>" : value;
    }
  }
  return picked;
}

function parseQZoneResponse(text: string) {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/^[^(]*\((.*)\)\s*;?$/s);
    if (match?.[1]) {
      try {
        return JSON.parse(match[1]);
      } catch {
        return null;
      }
    }
    return null;
  }
}

function parseQZoneFrameCallbackResponse(text: string) {
  const marker = "frameElement.callback(";
  const start = text.indexOf(marker);
  if (start === -1) {
    return parseQZoneResponse(text);
  }
  const from = start + marker.length;
  const braceStart = text.indexOf("{", from);
  const braceEnd = text.lastIndexOf("}");
  if (braceStart === -1 || braceEnd <= braceStart) {
    return null;
  }
  try {
    return JSON.parse(text.slice(braceStart, braceEnd + 1));
  } catch {
    return null;
  }
}

function parseQZoneUploadResponse(text: string) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  const candidate = start >= 0 && end > start ? text.slice(start, end + 1) : text.trim();
  try {
    return JSON.parse(candidate);
  } catch {
    return parseQZoneResponse(text);
  }
}

// 解析 emotion_cgi_msgdetail_v6 的 commentlist：评论人、内容、时间、楼中楼回复（list_3）。
export function parseQZoneCommentList(parsed: unknown): QZoneComment[] {
  if (!parsed || typeof parsed !== "object") {
    throw new Error("QZone 评论列表没有返回可解析的 JSON");
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.code === "number" && record.code !== 0) {
    throw new Error(String(record.message ?? record.msg ?? `QZone 评论列表返回错误码 ${record.code}`));
  }
  const list = Array.isArray(record.commentlist) ? record.commentlist : [];
  const comments: QZoneComment[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const c = raw as Record<string, unknown>;
    const replies: QZoneCommentReply[] = [];
    const replyList = Array.isArray(c.list_3) ? c.list_3 : [];
    for (const rawReply of replyList) {
      if (!rawReply || typeof rawReply !== "object") {
        continue;
      }
      const r = rawReply as Record<string, unknown>;
      replies.push({
        // 楼中楼回复的标识在 tid（兼容老的 id 字段名），删除评论接口使用它。
        id: qzoneCommentRecordId(r),
        uin: r.uin !== undefined && r.uin !== null ? String(r.uin) : "",
        name: typeof r.name === "string" ? r.name : "",
        content: cleanQZoneCommentContent(r.content),
        images: extractQZoneCommentImages(r),
        createdAt: qzoneCommentTime(r),
      });
    }
    comments.push({
      id: qzoneCommentRecordId(c),
      uin: c.uin !== undefined && c.uin !== null ? String(c.uin) : "",
      name: typeof c.name === "string" ? c.name : "",
      content: cleanQZoneCommentContent(c.content),
      images: extractQZoneCommentImages(c),
      createdAt: qzoneCommentTime(c),
      replies,
    });
  }
  return comments;
}

// QZone 评论/楼中楼的唯一标识在 tid 字段（楼层号），部分老响应结构用 id。
function qzoneCommentRecordId(record: Record<string, unknown>): string {
  const value = record.tid ?? record.id;
  return value !== undefined && value !== null ? String(value) : "";
}

function qzoneCommentTime(record: Record<string, unknown>): string | null {
  const epoch = toNumber(record.create_time);
  if (epoch !== null && epoch > 0) {
    return new Date(epoch * 1000).toISOString();
  }
  if (typeof record.createTime2 === "string" && record.createTime2.trim()) {
    return record.createTime2;
  }
  return null;
}

// QZone 评论里的表情码 [em]exxxx[/em] 与 @{uin:x,nick:名字,...} 提及需要清洗成可读文本。
function cleanQZoneCommentContent(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return value
    .replace(/@\{uin:\d+,nick:([^,}]*)[^}]*\}/g, "@$1")
    .replace(/\[em\]e\d+\[\/em\]/g, "[表情]")
    .trim();
}

// 图片评论的正文为空，图片在 pic[]（b_url/o_url/hd_url/s_url）或 rich_info[].burl 中。
// 历史上解析器只取了 content，导致图片评论显示成「(空)」。这里把图片 URL 提取出来。
function extractQZoneCommentImages(record: Record<string, unknown>): string[] {
  const urls: string[] = [];
  const pushUrl = (value: unknown) => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed && /^https?:\/\//i.test(trimmed) && !urls.includes(trimmed)) {
        urls.push(trimmed);
      }
    }
  };
  const pics = Array.isArray(record.pic) ? record.pic : [];
  for (const pic of pics) {
    if (!pic || typeof pic !== "object") {
      continue;
    }
    const p = pic as Record<string, unknown>;
    // 优先大图，依次回退到高清/原图/缩略图。
    const candidate = p.b_url ?? p.o_url ?? p.hd_url ?? p.url1 ?? p.url2 ?? p.url3 ?? p.smallurl ?? p.s_url;
    if (candidate !== undefined) {
      pushUrl(candidate);
    } else {
      // 兜底：取该 pic 对象里第一个 http(s) 字段。
      for (const value of Object.values(p)) {
        if (typeof value === "string" && /^https?:\/\//i.test(value.trim())) {
          pushUrl(value);
          break;
        }
      }
    }
  }
  // rich_info[].burl 作为补充来源（与 pic 去重）。
  const richInfo = Array.isArray(record.rich_info) ? record.rich_info : [];
  for (const item of richInfo) {
    if (!item || typeof item !== "object") {
      continue;
    }
    pushUrl((item as Record<string, unknown>).burl);
  }
  return urls;
}

// qz_opcnt2（带 appid=311）返回 data[0].current.newdata = { LIKE, PRD, PVS, CS, ZS, ... }。
// LIKE=点赞, PRD=浏览量(阅读数), PVS=访客数, CS=评论, ZS=转发。
export function parseQZoneEmotionMetricsPayload(parsed: unknown): {
  visitorCount: number | null;
  likeCount: number;
  commentCount: number;
  forwardCount: number;
} {
  if (!parsed || typeof parsed !== "object") {
    throw new Error("QZone 互动数据没有返回可解析的 JSON");
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.code === "number" && record.code !== 0) {
    throw new Error(String(record.message ?? record.msg ?? `QZone 互动数据返回错误码 ${record.code}`));
  }
  const data = Array.isArray(record.data) ? record.data[0] : null;
  if (!data || typeof data !== "object") {
    throw new Error(String(record.message ?? record.msg ?? "QZone 互动数据缺少 data"));
  }
  const current = (data as Record<string, unknown>).current;
  if (!current || typeof current !== "object") {
    throw new Error("QZone 互动数据缺少 current");
  }
  const currentRecord = current as Record<string, unknown>;
  const newdata = currentRecord.newdata;
  if (!newdata || typeof newdata !== "object") {
    throw new Error("QZone 互动数据缺少 newdata（请确认请求带了 appid=311），可能是 tid 无效或无权访问");
  }
  const nd = newdata as Record<string, unknown>;
  // cntdata 作为点赞的兜底来源（newdata.LIKE 应当一致）。
  const cntdata = (currentRecord.cntdata && typeof currentRecord.cntdata === "object" ? currentRecord.cntdata : {}) as Record<string, unknown>;
  const likeCount = toNumber(nd.LIKE) ?? toNumber(cntdata.like) ?? 0;
  const commentCount = toNumber(nd.CS) ?? 0;
  const forwardCount = toNumber(nd.ZS) ?? ((toNumber(cntdata.forward) ?? 0) + (toNumber(cntdata.share) ?? 0));
  // PRD = 浏览量（阅读数）。部分账号可能不返回该字段（隐私/未开启），此时为 null。
  const visitorCount = toNumber(nd.PRD);
  return {
    visitorCount: visitorCount !== null && visitorCount >= 0 ? visitorCount : null,
    likeCount: likeCount >= 0 ? likeCount : 0,
    commentCount: commentCount >= 0 ? commentCount : 0,
    forwardCount: forwardCount >= 0 ? forwardCount : 0,
  };
}

function isPublishSuccess(response: Response, parsed: unknown): { ok: true; externalId: string; qzoneTid: string | null } | { ok: false; message: string } {
  if (!response.ok) {
    return {
      ok: false,
      message: `QZone 发布 HTTP ${response.status} ${response.statusText || ""}`.trim(),
    };
  }

  if (!parsed || typeof parsed !== "object") {
    return {
      ok: false,
      message: "QZone 发布没有返回可解析的 JSON",
    };
  }

  const record = parsed as Record<string, unknown>;
  const numericFlags = [record.code, record.ret, record.subcode].map(toNumber).filter((value): value is number => value !== null);
  const nonZero = numericFlags.find((value) => value !== 0);
  if (nonZero !== undefined) {
    return {
      ok: false,
      message: `QZone 发布被拒绝：${String(record.message ?? record.msg ?? `返回码 ${nonZero}`)}`,
    };
  }

  const externalId = findExternalId(record);
  if (numericFlags.includes(0) || externalId) {
    return {
      ok: true,
      externalId: externalId ?? `qzone-${Date.now()}`,
      qzoneTid: externalId,
    };
  }

  return {
    ok: false,
    message: "QZone 发布响应缺少成功标记",
  };
}

function findExternalId(record: Record<string, unknown>) {
  const direct = firstString(record.tid, record.feedid, record.cellid, record.id);
  if (direct) {
    return direct;
  }
  const data = record.data;
  if (data && typeof data === "object") {
    return firstString(...Object.values(data as Record<string, unknown>));
  }
  return null;
}

function isCommentDeleteSuccess(response: Response, parsed: unknown, rawText: string): { ok: true } | { ok: false; message: string } {
  if (!response.ok) {
    return {
      ok: false,
      message: `QZone 评论删除 HTTP ${response.status} ${response.statusText || ""}`.trim(),
    };
  }

  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    const numericFlags = [record.code, record.ret, record.subcode].map(toNumber).filter((value): value is number => value !== null);
    const nonZero = numericFlags.find((value) => value !== 0);
    if (nonZero !== undefined) {
      return {
        ok: false,
        message: `QZone 评论删除被拒绝：${String(record.message ?? record.msg ?? `返回码 ${nonZero}`)}`,
      };
    }
    if (numericFlags.includes(0)) {
      return {
        ok: true,
      };
    }
  }

  // 不再从原始文本里嗅探 "code":0 这类宽松成功标记：它可能匹配到无关或嵌套的
  // 零值（例如失败 JSON 里的其他字段）。解析不出结构化结果一律视为失败。
  // 仅保留 callback(0) 这一 QZone 经典纯成功形式（结构化解析器无法表达）。
  if (/callback\(\s*0\s*\)/i.test(rawText)) {
    return {
      ok: true,
    };
  }

  return {
    ok: false,
    message: "QZone 评论删除响应缺少成功标记",
  };
}

function isRecallSuccess(response: Response, parsed: unknown, rawText: string): { ok: true } | { ok: false; message: string } {
  if (!response.ok) {
    return {
      ok: false,
      message: `QZone 撤回 HTTP ${response.status} ${response.statusText || ""}`.trim(),
    };
  }

  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    const numericFlags = [record.code, record.ret, record.subcode].map(toNumber).filter((value): value is number => value !== null);
    const nonZero = numericFlags.find((value) => value !== 0);
    if (nonZero !== undefined) {
      return {
        ok: false,
        message: `QZone 撤回被拒绝：${String(record.message ?? record.msg ?? `返回码 ${nonZero}`)}`,
      };
    }
    if (numericFlags.includes(0)) {
      return {
        ok: true,
      };
    }
  }

  if (/"(?:code|ret|subcode)"\s*:\s*0/.test(rawText) || /callback\(\s*0\s*\)/i.test(rawText)) {
    return {
      ok: true,
    };
  }

  return {
    ok: false,
    message: "QZone 撤回响应缺少成功标记",
  };
}

function firstString(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

function toNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return Number(value);
  }
  return null;
}

function truncate(value: string, maxLength: number) {
  return value.length > maxLength ? `${value.slice(0, maxLength)}\n... <truncated ${value.length - maxLength} chars>` : value;
}

function toBase64(value: Uint8Array) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.slice(offset, offset + chunkSize));
  }
  return btoa(binary);
}
