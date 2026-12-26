import { Buffer } from "node:buffer";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { FONT_FILE_MAP, resolveReadablePostTextColor, resolvePostBgCss, type PostColorPreset } from "@campux/domain";
import type { Browser } from "playwright-core";
import { marked, Tokens } from "marked";

/**
 * 惰性加载 playwright-core 的 chromium。
 *
 * playwright-core 是带原生/外部依赖的重模块，在 `bun build --compile` 单文件形态下，
 * 顶层 `import { chromium } from "playwright-core"` 会被打包器在构建机上「定址」——
 * 它运行时读取自身 package.json 用的是构建时的绝对路径（如 CI 的 /home/runner/work/...），
 * 在用户机上不存在 → 启动即 `Cannot find module '.../playwright-core/package.json'` 崩溃。
 *
 * 改为惰性 `import("playwright-core")`：只有真正渲染配图时才载入。失败由 renderPostCard
 * 的 try/catch 兜底（销毁 browser 并抛出，发布链路把渲染当可选雕花跳过），单文件 server
 * 因此能正常启动。Docker 形态下 playwright-core 正常安装，行为不变。
 */
async function loadChromium() {
  const mod = await import("playwright-core");
  return mod.chromium;
}

// ── 颜色映射 ──────────────────────────────────────────
// 旧版语义名称与租户预设的解析都放在 @campux/domain，未知值回落默认色，
// 不把存储的原始字符串直接拼进样式。

function resolveBgColor(raw: string | null | undefined, presets?: readonly PostColorPreset[]): string {
  return resolvePostBgCss(raw, presets) ?? "#FFFFFF";
}

function resolveTextColor(
  raw: string | null | undefined,
  textPresets: readonly PostColorPreset[] | undefined,
  bgRaw: string | null | undefined,
  bgPresets: readonly PostColorPreset[] | undefined,
): string {
  return resolveReadablePostTextColor(raw, textPresets ?? [], bgRaw, bgPresets ?? []) ?? "#1a1a1a";
}

// 自定义 marked 扩展：++下划线++
const underlineExtension = {
  extensions: [
    {
      name: "underline",
      level: "inline" as const,
      start(src: string) {
        return src.indexOf("++");
      },
      tokenizer(this: { lexer: { inlineTokens(src: string): Tokens.Generic[] } }, src: string): Tokens.Generic | undefined {
        const match = src.match(/^\+\+(.+?)\+\+/);
        if (!match) return;
        const text = match[1]?.trim() ?? "";
        return {
          type: "underline",
          raw: match[0],
          text,
          tokens: this.lexer.inlineTokens(text),
        };
      },
      renderer(this: { parser: { parseInline(tokens: Tokens.Generic[]): string } }, token: Tokens.Generic) {
        const tokens = Array.isArray(token.tokens) ? (token.tokens as Tokens.Generic[]) : [];
        return `<u>${this.parser.parseInline(tokens)}</u>`;
      },
    },
  ],
};

marked.use(underlineExtension);

const cachedFontCssByName = new Map<string, string>();

export function getRenderableFontFiles(): Record<string, string> {
  return { ...FONT_FILE_MAP };
}

/**
 * 定位 font/ 目录。
 *
 * 运行时 CWD 不固定（`bun --cwd apps/server` 等），所以不能用 process.cwd()。
 * 用 import.meta.dirname（本文件所在目录）向上找到项目根再拼接 font。
 *   本文件: packages/render/src/index.ts
 *   → 项目根: packages/render/src/../../..
 *   → font:   <项目根>/font
 */
function resolveFontDir(): string {
  // import.meta.dirname 是 Bun/Node 提供的当前模块目录绝对路径
  const renderDir = import.meta.dirname!;
  const projectRoot = path.resolve(renderDir, "..", "..", "..");
  return path.join(projectRoot, "font");
}

export function getRenderableFontCss(font: string | null | undefined): string {
  if (!font || font === "default") return "";
  const cached = cachedFontCssByName.get(font);
  if (cached !== undefined) return cached;

  const fontDir = resolveFontDir();
  const fileName = FONT_FILE_MAP[font];
  if (!fileName) {
    cachedFontCssByName.set(font, "");
    return "";
  }

  try {
    const filePath = path.join(fontDir, fileName);
    const buffer = readFileSync(filePath);
    const b64 = buffer.toString("base64");
    const css = `@font-face { font-family: "${font}"; src: url("data:font/ttf;base64,${b64}") format("truetype"); }`;
    cachedFontCssByName.set(font, css);
    return css;
  } catch {
    cachedFontCssByName.set(font, "");
    return "";
  }
}

export type RenderPostCardInput = {
  tenantName: string;
  authorName: string;
  authorQq?: string;
  cornerQq?: string | undefined;
  displayHost?: string | null | undefined;
  displayId?: number | undefined;
  text: string;
  createdAt: Date;
  anonymous: boolean;
  /** Base64 data URL of the selected anonymous SVG avatar, or undefined to use the default anonymous avatar. */
  anonymousAvatar: string | null | undefined;
  bgColor?: string | null;
  textColor?: string | null;
  bgColorPresets?: readonly PostColorPreset[];
  textColorPresets?: readonly PostColorPreset[];
  font?: string | null;
  tags?: Array<{ name: string; color?: string | null }> | null;
};

let browserPromise: Promise<Browser> | null = null;

/** 单次卡片渲染的硬超时（含 newPage + setContent + 字体 + screenshot 全过程）。 */
const RENDER_TOTAL_TIMEOUT_MS = 30_000;

/**
 * Windows + Bun 下 playwright 的 CDP 传输（pipe 与 WebSocket 均会）在握手阶段永久挂起，
 * chromium 进程本身能启动但协议层无响应。生产环境（Docker/Linux 或 Node 运行时）不受影响，
 * 因此仅在 `win32 && Bun` 时把渲染路由到真正的 Node 子进程执行。
 */
const RENDER_VIA_NODE_SUBPROCESS = process.platform === "win32" && typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/** Node 子进程渲染的整体硬超时。 */
const RENDER_SUBPROCESS_TIMEOUT_MS = 45_000;

/**
 * 在 Node 子进程里执行的渲染 worker。
 * 通过 stdin 接收 { html, fontCss, executablePath } JSON，渲染成功则向 stdout 输出 base64 JPEG，
 * 失败则写 stderr 并以非零码退出。playwright-core 由 Node 从 cwd 向上解析 node_modules。
 */
const NODE_RENDER_WORKER_SCRIPT = `
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", async () => {
  try {
    const { html, fontCss, executablePath } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
      await page.setContent(html, { waitUntil: "load", timeout: 10000 });
      if (fontCss) {
        await page.addStyleTag({ content: fontCss });
        await page.waitForFunction(() => document.fonts.status === "loaded", undefined, { timeout: 15000 });
        await page.evaluate(() => new Promise(requestAnimationFrame));
      }
      await page.emulateMedia({ reducedMotion: "reduce" });
      const shot = await page.screenshot({ type: "jpeg", quality: 92, fullPage: true, animations: "disabled", caret: "hide" });
      process.stdout.write(shot.toString("base64"));
    } finally {
      await browser.close().catch(() => {});
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
});
`;

export class RenderTimeoutError extends Error {
  constructor(ms: number) {
    super(`渲染卡片超时（>${ms}ms）`);
    this.name = "RenderTimeoutError";
  }
}

/**
 * 给一个 Promise 套一层硬超时。超时后 reject（RenderTimeoutError），
 * 但被包裹的底层操作仍可能在后台继续——调用方负责丢弃/重建相关资源。
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RenderTimeoutError(ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/**
 * 渲染稿件卡片为 JPEG。
 *
 * 稳定性保证（核心发布链路依赖此函数，绝不允许它无限挂起拖垮单 worker 队列）：
 * - 整个渲染过程（newPage→setContent→字体→screenshot）受 RENDER_TOTAL_TIMEOUT_MS 硬超时约束；
 * - 任何超时或异常都会强制销毁当前共享 browser 并重置 browserPromise，
 *   使下一次调用重建一个干净的 chromium 实例（自愈），避免缓存的僵死实例导致后续 newPage 永久阻塞。
 */
export async function renderPostCard(input: RenderPostCardInput): Promise<Uint8Array> {
  if (RENDER_VIA_NODE_SUBPROCESS) {
    return renderPostCardViaNodeSubprocess(input);
  }
  try {
    return await withTimeout(renderPostCardInner(input), RENDER_TOTAL_TIMEOUT_MS);
  } catch (error) {
    // 渲染失败/超时：销毁可能已僵死的 browser，下次 getBrowser() 会重建。
    await resetBrowser();
    throw error;
  }
}

/** Windows + Bun 专用：把渲染放进 Node 子进程执行，绕开 Bun 下 playwright CDP 传输挂起的问题。 */
function renderPostCardViaNodeSubprocess(input: RenderPostCardInput): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    let child: ChildProcessWithoutNullStreams | null = null;
    let stdout = "";
    let stderr = "";

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    // 计时器覆盖 renderPostHtml（含头像抓取）在内的整个流程，任何阶段卡住都能在硬超时内返回。
    const timer = setTimeout(() => {
      if (child) {
        killProcessTree(child);
      }
      finish(() => reject(new RenderTimeoutError(RENDER_SUBPROCESS_TIMEOUT_MS)));
    }, RENDER_SUBPROCESS_TIMEOUT_MS);

    void renderPostHtml(input)
      .then((html) => {
        // 超时已触发时不再构建 payload / 启动 worker，避免留下无人清理的孤儿子进程。
        if (settled) {
          return;
        }
        const executablePath = findChromiumExecutable();
        const payload = Buffer.from(
          JSON.stringify({
            html,
            fontCss: getRenderableFontCss(input.font ?? null),
            executablePath: executablePath || undefined,
          }),
          "utf8",
        );
        child = spawn(resolveNodeExecutable(), ["-e", NODE_RENDER_WORKER_SCRIPT], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.on("error", (error) => {
          finish(() => reject(new Error(`渲染子进程启动失败: ${error.message}`)));
        });
        child.on("close", (code) => {
          finish(() => {
            if (code === 0 && stdout.length > 0) {
              try {
                resolve(new Uint8Array(Buffer.from(stdout.trim(), "base64")));
                return;
              } catch (error) {
                reject(new Error(`渲染子进程输出解析失败: ${error instanceof Error ? error.message : String(error)}`));
                return;
              }
            }
            reject(new Error(`渲染子进程异常退出（exit ${code}）: ${stderr.trim().slice(-1000) || "无输出"}`));
          });
        });

        // worker 提前退出时写入会失败（如 EPIPE）：不能让它成为未处理异常崩溃服务器，
        // 记录原因后由 close 处理器统一拒绝渲染 promise。
        child.stdin.on("error", (error) => {
          stderr += `\nstdin write failed: ${error instanceof Error ? error.message : String(error)}`;
        });
        child.stdin.end(payload);
      })
      .catch((error) => {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      });
  });
}

function resolveNodeExecutable(): string {
  const fromEnv = process.env.RENDER_NODE_EXECUTABLE_PATH;
  if (fromEnv) {
    return fromEnv;
  }
  // 本函数仅在 Windows + Bun 下被调用。独立产物不捆绑 Node，
  // PATH 中找不到 node 时给出明确指引，而不是 spawn ENOENT 的隐晦错误。
  const bun = (globalThis as { Bun?: { which?: (command: string) => string | null } }).Bun;
  const resolved = bun?.which?.("node");
  if (resolved) {
    return resolved;
  }
  throw new Error("未找到 Node.js 可执行文件，无法执行卡片渲染。请安装 Node.js 并加入 PATH，或通过 RENDER_NODE_EXECUTABLE_PATH 指定其路径。");
}

/** 结束渲染子进程的整棵进程树，避免超时后残留 chromium 子进程。 */
function killProcessTree(child: ReturnType<typeof spawn>): void {
  if (process.platform === "win32" && child.pid) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  child.kill("SIGKILL");
}

async function renderPostCardInner(input: RenderPostCardInput): Promise<Uint8Array> {
  const browser = await getBrowser();
  const page = await browser.newPage({
    viewport: {
      width: 1280,
      height: 720,
    },
    deviceScaleFactor: 1,
  });

  try {
    const font = input.font && input.font !== "default" ? input.font : null;
    const fontCss = getRenderableFontCss(font);

    await page.setContent(await renderPostHtml(input), {
      waitUntil: "load",
      timeout: 10_000,
    });

    // 通过 addStyleTag 注入 @font-face（base64 data URI），避免 data: URL 长度限制
    // 注意：不能用 page.evaluate 传大字符串（CDP 序列化可能超时），
    //       addStyleTag 走的是页面内部路径，不会被序列化限制。
    if (fontCss) {
      await page.addStyleTag({ content: fontCss });

      // 等待自定义字体加载并 rasterize
      await page.waitForFunction(() => document.fonts.status === "loaded", undefined, { timeout: 15_000 });
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }

    await page.emulateMedia({ reducedMotion: "reduce" });
    return await page.screenshot({
      type: "jpeg",
      quality: 92,
      fullPage: true,
      animations: "disabled",
      caret: "hide",
    });
  } finally {
    // page.close 本身也可能在僵死实例上挂起，给它一个短超时兜底，绝不阻塞外层。
    await withTimeout(page.close(), 5_000).catch(() => undefined);
  }
}

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = loadChromium().then((chromium) =>
      chromium.launch({
        executablePath: findChromiumExecutable(),
        headless: true,
      }),
    );
  }
  return browserPromise;
}

/** 销毁当前共享 browser 并清空缓存，使下次 getBrowser() 重建一个干净实例。 */
async function resetBrowser() {
  const current = browserPromise;
  browserPromise = null;
  if (!current) {
    return;
  }
  try {
    const browser = await withTimeout(current, 3_000);
    await withTimeout(browser.close(), 5_000).catch(() => undefined);
  } catch {
    // launch 本身就失败/超时 —— 已清空缓存即可，无需额外处理。
  }
}

function findChromiumExecutable() {
  return (
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    process.env.CHROME_PATH ||
    findWindowsChromiumExecutable() ||
    (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : undefined) ||
    (process.platform === "linux" ? "/usr/bin/google-chrome" : undefined) ||
    ""
  );
}

/**
 * Windows 下按常见安装位置探测 Chrome / Edge（Edge 同为 Chromium 内核，可直接用于渲染）。
 * 找不到返回 undefined，让调用方走 playwright 自身的浏览器缓存。
 */
function findWindowsChromiumExecutable(): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }
  const programDirs = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env["LocalAppData"]]
    .filter((dir): dir is string => Boolean(dir));
  const candidates = programDirs.flatMap((dir) => [
    path.join(dir, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(dir, "Microsoft", "Edge", "Application", "msedge.exe"),
  ]);
  return candidates.find((candidate) => existsSync(candidate));
}

async function renderPostHtml(input: RenderPostCardInput) {
  const createdAt = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(input.createdAt);
  const author = input.anonymous ? "匿名" : input.authorName || input.authorQq || "用户";
  const footer = input.anonymous ? `匿名用户 发表于 ${createdAt}` : `${input.authorQq ?? input.authorName} 发表于 ${createdAt}`;
  const postIdTag = typeof input.displayId === "number" ? `#${input.displayId}` : "";
  const displayHost = normalizeDisplayHost(input.displayHost);
  const avatar = input.anonymous
    ? (input.anonymousAvatar ?? anonymousAvatarDataUrl())
    : await qqAvatarDataUrl(input.authorQq);
  const corner = await qqAvatarDataUrl(input.cornerQq ?? process.env.CAMPUX_RENDER_CORNER_QQ);
  const banner = "";
  const bgColor = resolveBgColor(input.bgColor, input.bgColorPresets);
  const textColor = resolveTextColor(input.textColor, input.textColorPresets, input.bgColor, input.bgColorPresets);
  const font = input.font && input.font !== "default" ? input.font : null;
  const tagsHtml = renderTagsHtml(input.tags);

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <style>
    :root {
      font-family: ${font ? `"${font}", ` : ""}"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Noto Color Emoji", "Apple Color Emoji", "Segoe UI Emoji", sans-serif;
    }

    body {
      font-family: inherit;
    }

    #nickname {
      font-family: inherit;
      font-weight: bold;
      font-size: 4.5rem;
      line-height: 1.2;
      margin-bottom: 0;
    }

    #post-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 0.8rem;
      margin-bottom: 0.8rem;
      max-width: 65rem;
    }

    #content {
      font-family: inherit;
      font-size: 3.3rem;
      width: 65rem;
      margin-top: 4rem;
      word-spacing: 0.3rem;
      letter-spacing: 0.3rem;
      overflow-wrap: break-word;
      word-wrap: break-word;
      line-height: 1.6;
    }

    #content * {
      color: inherit;
    }

    #content p {
      margin: 0 0 1.2rem;
      white-space: pre-wrap;
    }

    #content p:last-child {
      margin-bottom: 0;
    }

    #content strong {
      font-weight: 700;
    }

    #content em {
      font-style: italic;
    }

    #content s,
    #content del {
      text-decoration: line-through;
    }

    #content u,
    #content ins {
      text-decoration: underline;
    }

    #content blockquote {
      margin: 0 0 1.2rem;
      padding: 0.8rem 1.5rem;
      border-left: 6px solid #1E88E5;
      background: #f0f7ff;
      border-radius: 4px;
      color: #333;
    }

    #content blockquote p {
      margin: 0;
      white-space: normal;
    }

    #content ul,
    #content ol {
      margin: 0 0 1.2rem;
      padding-left: 2.5rem;
    }

    #content li {
      margin-bottom: 0.4rem;
    }

    #content ul ul,
    #content ol ol,
    #content ul ol,
    #content ol ul {
      margin-bottom: 0;
    }

    #content table {
      border-collapse: collapse;
      margin: 0 0 1.2rem;
      width: 100%;
      font-size: 0.85em;
    }

    #content th,
    #content td {
      border: 2px solid #c0c4c8;
      padding: 0.6rem 1rem;
      text-align: left;
    }

    #content th {
      background: #e8f2fd;
      font-weight: 600;
    }

    #content tr:nth-child(even) td {
      background: #f8fafc;
    }

    #content input[type="checkbox"] {
      width: 1.2em;
      height: 1.2em;
      margin-right: 0.6em;
      accent-color: #16a34a;
      transform: translateY(0.1em);
    }

    #content a {
      color: #1E88E5;
      text-decoration: underline;
      word-break: break-all;
    }

    #content hr {
      border: none;
      border-top: 2px solid #d0d4d8;
      margin: 1.2rem 0;
    }

    #content code {
      font-family: "Cascadia Code", "Fira Code", "JetBrains Mono", ui-monospace, monospace;
      background: #f1f5f9;
      padding: 0.1em 0.4em;
      border-radius: 4px;
      font-size: 0.85em;
    }

    #content pre {
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 1rem;
      margin: 0 0 1.2rem;
      overflow-x: auto;
    }

    #content pre code {
      background: none;
      padding: 0;
      border-radius: 0;
      font-size: 0.8em;
    }

    #content h1,
    #content h2,
    #content h3,
    #content h4,
    #content h5,
    #content h6 {
      margin: 1.4rem 0 0.8rem;
      font-weight: 700;
      line-height: 1.3;
    }

    #content h1 { font-size: 1.3em; }
    #content h2 { font-size: 1.2em; }
    #content h3 { font-size: 1.1em; }
    #content h4 { font-size: 1.05em; }

    #footer {
      display: flex;
      justify-content: space-between;
      width: 100%;
      padding: 0px 2rem;
      font-size: 2.2rem;
      margin: 1rem;
      color: #666
    }

    #post-id-tag {
      flex: none;
      font-weight: bold;
      color: #1E88E5;
      background: #E8F2FD;
      padding: 0.2rem 1.1rem;
      border-radius: 999px;
      letter-spacing: 0.05rem;
    }

    .post-tag {
      flex: none;
      display: inline-flex;
      align-items: center;
      max-width: 14rem;
      padding: 0.2rem 0.8rem;
      border-radius: 999px;
      background: #F1F5F9;
      color: #334155;
      font-size: 1.7rem;
      font-weight: 700;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    #bg-fixed-br {
      position: fixed;
      top: -120px;
      right: -170px;
      width: 500px;
      height: 500px;
      border-radius: 50%;
      object-fit: cover;
      opacity: 0.25;
    }
  </style>
</head>
<body style="margin: 0; background: ${bgColor};">
  <div id="title-bar" style="background-color: #1E88E5; height: 5%; width: calc(100% + 50px); padding: 16px; border-radius: 0 0 8px 8px; font-weight: bold">
    <span style="color: white; font-size: 2.5rem; padding: 1rem;">${escapeHtml(banner)}</span>
  </div>
  <div style="padding: 2.5rem; min-height: 550px; position: relative;">
    <div style="display: flex; align-items: flex-start;">
      <img id="avatar" src="${avatar}" style="flex-shrink: 0; width: 18%; height: 18%; border-radius: 50%; box-shadow: 0 0 10px rgba(0, 0, 0, 0.3);" />
      <div style="margin-left: 32px; margin-top: 32px; flex: 1; min-width: 0;">
        ${tagsHtml ? `<div id="post-tags">${tagsHtml}</div>` : ""}
        <span id="nickname" style="color: ${textColor};">${escapeHtml(author)}</span>
        <div id="content" style="color: ${textColor};">${renderPostMarkdown(input.text)}</div>
      </div>
    </div>
  </div>
  <div id="footer">
    <span style="display: flex; align-items: center; gap: 1.2rem;">
      ${postIdTag ? `<span id="post-id-tag">${escapeHtml(postIdTag)}</span>` : ""}
      <span>${escapeHtml(footer)}</span>
    </span>
    <span>${escapeHtml(displayHost)}</span>
  </div>
  <img id="bg-fixed-br" src="${corner}">
</body>
<script type="text/javascript">
  if (document.getElementById('title-bar').innerText.trim() === '') {
    document.getElementById('title-bar').style.display = 'none';
  }
</script>
</html>`;
}

/** 配图渲染把原始 HTML 当文本转义，并只保留图片 alt 文本，避免属性注入。 */
const cardMarkdownRenderer = new marked.Renderer();
cardMarkdownRenderer.html = ({ text }) => escapeHtml(text);
cardMarkdownRenderer.image = (token) => escapeHtml(token.text || "");

export function renderPostMarkdown(text: string): string {
  return marked.parse(text, { gfm: true, breaks: true, renderer: cardMarkdownRenderer }) as string;
}

function normalizeDisplayHost(value: string | null | undefined) {
  const trimmed = value?.trim();
  if (!trimmed) {
    return "https://campux.top";
  }
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function renderTagsHtml(tags: RenderPostCardInput["tags"]) {
  const normalized = (tags ?? [])
    .map((tag) => ({
      name: tag.name.trim(),
      color: tag.color?.trim() ?? "",
    }))
    .filter((tag) => tag.name)
    .slice(0, 3);
  if (normalized.length === 0) {
    return "";
  }
  return normalized
    .map((tag) => {
      const background = /^#[0-9a-fA-F]{6}$/.test(tag.color) ? tag.color : "#F1F5F9";
      return `<span class="post-tag" style="background:${background};">${escapeHtml(tag.name)}</span>`;
    })
    .join("");
}

async function qqAvatarDataUrl(qq: string | undefined) {
  if (!qq || !/^\d+$/.test(qq)) {
    return anonymousAvatarDataUrl();
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    const response = await fetch(`https://q1.qlogo.cn/g?b=qq&nk=${qq}&s=640`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!response.ok) {
      return anonymousAvatarDataUrl();
    }
    const contentType = response.headers.get("content-type") || "image/jpeg";
    const bytes = Buffer.from(await response.arrayBuffer());
    return `data:${contentType};base64,${bytes.toString("base64")}`;
  } catch {
    return anonymousAvatarDataUrl();
  }
}

function anonymousAvatarDataUrl() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
    <rect width="256" height="256" rx="128" fill="#e0f2fe"/>
    <circle cx="128" cy="96" r="42" fill="#38bdf8"/>
    <path d="M54 218c10-48 42-76 74-76s64 28 74 76" fill="#0ea5e9"/>
    <path d="M84 88c18-36 70-36 88 0 18 34 0 76-44 76S66 122 84 88Z" fill="#f8fafc" opacity=".92"/>
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
