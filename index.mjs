#!/usr/bin/env node
// zhanlu-openai-proxy
// 把湛卢(Zhanlu)客户端登录态里的模型，反代成本机 OpenAI 兼容接口，
// 供 DSH / WorkBuddy / opencode / Cherry Studio / ChatBox 等任意客户端使用。
//
// 原理：读 ~/.local/share/zhanlu/auth_zhanlu.json（湛卢存的登录态），用同目录
//       .zhanlu-auth.key 做 AES-256-GCM 解密得到明文 API key，再原样透传到该账号
//       的 modelBaseUrl（上游本身就是 OpenAI 兼容协议）。
//
// 零依赖，纯 Node >= 18，不需要 npm install。
//
// 用法：
//   node index.mjs                       // 默认账号 lingji，端口 8788
//   ACCOUNT=ecloud node index.mjs        // 换账号
//   PORT=8789 node index.mjs             // 换端口
//   node index.mjs --accounts            // 只看有哪些账号，不启动
//   node index.mjs --help
//
// 客户端填：Base URL = http://127.0.0.1:8788/v1   API Key = 任意（本机回环免校验）

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
const AUTH_DIR = process.env.ZHANLU_AUTH_DIR || path.join(HOME, ".local", "share", "zhanlu");
const AUTH_FILE = path.join(AUTH_DIR, "auth_zhanlu.json");
const KEY_FILE = path.join(AUTH_DIR, ".zhanlu-auth.key");

// 湛卢凭据的两个加密域（来自客户端源码 out/main.js 的常量）：
//   zhanlu-auth-v1       → account.key 的 cipherVersion，无 AAD
//   zhanlu-credential-v1 → metadata.profileCipher 的 cipherVersion，AAD 固定为 zhanlu-profile-v2
const PROFILE_AAD = "zhanlu-profile-v2";

const ACCOUNT = (process.env.ACCOUNT || "lingji").trim();
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || "127.0.0.1";
const PROXY_API_KEY = (process.env.PROXY_API_KEY || "").trim(); // 留空 = 本机回环免校验

// 上游路径：湛卢自己的拼法是 `${modelBaseUrl}/chat/completions`、`${modelBaseUrl}/models`（没有 /v1 前缀）
const REQ_PATH = process.env.UPSTREAM_PATH || "/chat/completions";
const MODELS_PATH = process.env.UPSTREAM_MODELS || "/models";

// 模型名前缀：多实例并存时用来消除 id 冲突。
// 设 MODEL_PREFIX=ecloud 后，客户端里写 `ecloud/moma/glm-5.3`，转发时自动剥掉前缀变成 `moma/glm-5.3`。
const MODEL_PREFIX = (process.env.MODEL_PREFIX || "").trim().replace(/\/+$/, "");

// 上游 /models 不可用时的兜底清单（逗号分隔，设空串则完全依赖上游）
const MODEL_FALLBACK = (process.env.MODEL_FALLBACK ??
  "moma/auto,moma/deepseek-v4.1-flash,moma/deepseek-latest-flash,moma/deepseek-v4-flash,moma/glm-5.3,moma/glm-5.3-flash,moma/glm-4.7,moma/qwen3.6-35b-a3b,moma/minimax-2.7")
  .split(",").map(s => s.trim()).filter(Boolean);

const START_AT = Date.now();

// ---------- CLI ----------

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(`zhanlu-openai-proxy

用法:
  node index.mjs                 启动代理（默认账号 lingji，端口 8788）
  node index.mjs --accounts      列出湛卢登录态里有哪些账号
  node index.mjs --diag          诊断各账号的凭据形态、能否转发、token 到期时间
  node index.mjs --help          显示本帮助

环境变量:
  ACCOUNT          使用哪个账号的凭证（默认 lingji）
  PORT / HOST      监听地址（默认 8788 / 127.0.0.1）
  PROXY_API_KEY    设置后本端口要求 Authorization: Bearer <key>；留空则本机回环免校验
  MODEL_PREFIX     模型名命名空间前缀，多实例并用时避免 id 冲突
  MODEL_FALLBACK   上游 /models 不可用时的兜底模型清单（逗号分隔）
  ZHANLU_AUTH_DIR  凭证目录（默认 ~/.local/share/zhanlu）
  UPSTREAM_PATH    上游对话路径（默认 /chat/completions）
  UPSTREAM_MODELS  上游模型清单路径（默认 /models）`);
  process.exit(0);
}

function readAuthFile() {
  if (!fs.existsSync(AUTH_FILE)) {
    throw new Error(`找不到 ${AUTH_FILE}：请先安装湛卢并在客户端里登录一次`);
  }
  return JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"));
}

if (argv.includes("--accounts")) {
  try {
    const d = readAuthFile();
    const accs = Object.entries(d.accounts || {});
    if (!accs.length) { console.log("登录态里没有任何账号"); process.exit(0); }
    console.log("可用账号：");
    for (const [name, a] of accs) {
      const m = a.metadata || {};
      const prof = decodeProfile(m) || {};
      const flags = [prof.loginType || m.loginType, prof.organization, prof.team].filter(Boolean).join(" / ");
      const typeTag = a.type === "zhanlu_session" ? "session" : (a.type || "?");
      console.log(`  ${name.padEnd(10)} ${a.active ? "[active]" : "[      ]"} ${String(typeTag).padEnd(8)} ${prof.userName || ""} ${flags ? "— " + flags : ""}`);
      console.log(`${" ".repeat(13)}上游 ${prof.modelBaseUrl || prof.mobileModelBaseUrl || m.modelBaseUrl || "(未记录)"}`);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  process.exit(0);
}

// 诊断：逐账号打印凭据形态、能否用于转发、token 到期时间。
// 排查「连不上 / 401 / 没有 modelBaseUrl」时先跑这个。
if (argv.includes("--diag")) {
  try {
    const d = readAuthFile();
    const names = Object.keys(d.accounts || {});
    if (!names.length) { console.log("登录态里没有任何账号"); process.exit(0); }
    for (const name of names) {
      const a = d.accounts[name];
      const m = a.metadata || {};
      console.log(`\n=== ${name} ===`);
      console.log("type        :", a.type || "(未标注)", "| active:", a.active);
      console.log("metadata 键 :", Object.keys(m).join(", "));
      const prof = decodeProfile(m);
      if (prof) {
        console.log("profile 键  :", Object.keys(prof).join(", "));
        console.log("modelBaseUrl:", prof.modelBaseUrl || prof.mobileModelBaseUrl || "(无)");
        console.log("用户         :", prof.userName || "(无)", "|", [prof.organization, prof.team].filter(Boolean).join(" / ") || "(无组织)");
      } else {
        console.log("profile     : 无 profileCipher 或解不开（旧版格式）");
        console.log("modelBaseUrl:", m.modelBaseUrl || "(无)");
      }
      try {
        const c = loadAccount(name);
        console.log("凭据模式    :", c.authMode);
        console.log("凭据掩码    :", c.apiKey.slice(0, 8) + "…" + c.apiKey.slice(-4), `(len=${c.apiKey.length})`);
        if (c.tokenExp) {
          const left = Math.round((c.tokenExp - Date.now()) / 1000);
          const human = left > 0 ? `还剩 ${Math.floor(left / 60)} 分钟` : `已过期 ${Math.floor(-left / 60)} 分钟`;
          console.log("凭据到期    :", new Date(c.tokenExp).toLocaleString("zh-CN"), `(${human})`);
        }
        console.log("结论        : 可以用于转发");
      } catch (e) {
        console.log("结论        : 不可用 —", e.message);
      }
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  process.exit(0);
}

// ---------- 凭证解密 ----------

// 主密钥：.zhanlu-auth.key，必须是 32 字节原始密钥（湛卢 getMasterKey 强制长度校验，
// 不符时客户端自己就会抛 "Invalid Zhanlu credential master key"，这里兼容性地退化为 sha256）
function masterKey() {
  const rawKey = fs.readFileSync(KEY_FILE);
  return rawKey.length === 32 ? rawKey : crypto.createHash("sha256").update(rawKey).digest();
}

function gcmDecrypt(ctB64, ivB64, tagB64, aad) {
  const ct = Buffer.from(ctB64 || "", "base64");
  let iv = Buffer.from(ivB64 || "", "base64");
  if (iv.length !== 12) iv = iv.subarray(0, 12);
  const tag = Buffer.from(tagB64 || "", "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", masterKey(), iv);
  if (aad) d.setAAD(Buffer.from(aad));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}

// zhanlu-auth-v1：account.key 用 metadata.iv / metadata.tag 解密，无 AAD
function decodeKey(acc) {
  const meta = acc.metadata || {};
  return gcmDecrypt(acc.key, meta.iv, meta.tag, null);
}

// zhanlu-credential-v1：metadata.profileCipher 是一个 JSON **字符串**，形如
//   {"cipherVersion":"zhanlu-credential-v1","iv":"...","tag":"...","data":"..."}
// 它自带 iv/tag，与 metadata.iv/tag 无关；解密必须带 AAD "zhanlu-profile-v2"，
// 否则会报 "Unsupported state or unable to authenticate data"。
// 解出来是账号档案：modelBaseUrl、userName、organization、lingjiAccessToken 等。
// 湛卢 2026-12-07 起把原先散在 metadata 里的明文字段全挪进了这里。
function decodeProfile(meta) {
  if (!meta) return null;
  const raw = meta.profileCipher;
  if (typeof raw !== "string" || !raw.trim()) return null;
  let outer;
  try { outer = JSON.parse(raw); } catch { return null; }
  if (!outer || outer.cipherVersion !== "zhanlu-credential-v1") return null;
  try {
    return JSON.parse(gcmDecrypt(outer.data, outer.iv, outer.tag, PROFILE_AAD));
  } catch (e) {
    console.error(`[zhanlu-proxy] profileCipher 解密失败：${e.message}（客户端升级过？）`);
    return null;
  }
}

function jwtExp(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
    return typeof p.exp === "number" ? p.exp * 1000 : null;
  } catch { return null; }
}

// 湛卢现在有两种账号形态，取凭据的方式不同：
//   type=api            → key 是加密的 API key（公网 ecloud 走这条，尚未改版）
//   type=zhanlu_session → key 只是会话 id，真正能当 Bearer 的是 profile.lingjiAccessToken（moss JWT）
// 客户端已废弃「个人 API key」（配置项 idePersonalKeyBaseUrl 标注 Retired），
// 内网 lingji 因此整体转向会话模式。
function loadAccount(name) {
  if (!fs.existsSync(KEY_FILE)) {
    throw new Error(`找不到 ${KEY_FILE}：请先安装湛卢并在客户端里登录一次`);
  }
  const d = readAuthFile();
  const acc = d.accounts && d.accounts[name];
  if (!acc) {
    throw new Error(`auth_zhanlu.json 里没有账号 "${name}"（可用：${Object.keys(d.accounts || {}).join(", ")}）`);
  }

  const meta = acc.metadata || {};
  const profile = decodeProfile(meta) || {};
  const modelBaseUrl = profile.modelBaseUrl || profile.mobileModelBaseUrl || meta.modelBaseUrl;

  let apiKey = null, authMode = null, tokenExp = null;

  if (acc.type === "zhanlu_session") {
    const t = String(profile.lingjiAccessToken || "").trim();
    if (!t) {
      throw new Error(`账号 "${name}" 是会话模式但 profile 里没有 lingjiAccessToken，请在湛卢客户端重新登录`);
    }
    apiKey = t;
    authMode = "session-token";
    tokenExp = jwtExp(t) || (profile.lingjiExpireAt ? Number(profile.lingjiExpireAt) : null);
  } else {
    const k = acc.key ? decodeKey(acc).trim() : "";
    if (!k) throw new Error(`账号 "${name}" 的 key 为空，请在湛卢客户端重新登录`);
    if (/reauth/i.test(k)) {
      throw new Error(`账号 "${name}" 的凭据已失效（上游标记 "${k}"），请打开湛卢客户端重新登录该账号`);
    }
    apiKey = k;
    authMode = "api-key";
  }

  if (!modelBaseUrl) {
    throw new Error(`账号 "${name}" 解不出 modelBaseUrl（metadata 与 profileCipher 都没有），凭据格式可能又变了`);
  }

  return {
    apiKey,
    modelBaseUrl,
    profile,
    meta,
    authMode,
    tokenExp,
    accountType: acc.type || "(未标注)",
    active: acc.active !== false,
  };
}

// 初始化失败不再 exit：否则看门狗会每 3 秒把它拉起、日志刷屏，而客户端只看到「连不上」
// 没有任何线索。改为照常监听，把错误通过 /health 和 503 暴露出来。
let ctx = null;
let initError = null;
let authMtime = 0;   // 最近一次尝试加载时凭据文件的 mtime
let lastLoadAt = 0;  // 最近一次尝试加载的时间（失败也想隔一会儿再试）

function reloadAuth(reason) {
  lastLoadAt = Date.now();
  try { authMtime = fs.statSync(AUTH_FILE).mtimeMs; } catch { /* 文件不在，交给 loadAccount 报错 */ }
  try {
    ctx = loadAccount(ACCOUNT);
    const recovered = initError !== null;
    initError = null;
    console.log(`[zhanlu-proxy] 凭据已加载${reason ? "（" + reason + "）" : ""}` +
      (recovered ? " —— 之前不可用，现在恢复" : ""));
    return true;
  } catch (e) {
    initError = e.message;
    console.error(`[zhanlu-proxy] 凭据不可用：${e.message}`);
    return false;
  }
}

reloadAuth("");
if (initError) {
  console.error("[zhanlu-proxy] 服务仍会监听，/health 会显示原因。在湛卢重新登录后会**自动**恢复，无需重启。");
}

// 湛卢重新登录会改写 auth_zhanlu.json。发现 mtime 变化就重载，
// 否则用户必须重启代理才能读到新凭据（原来的行为）。
// 另外失败状态下每 30 秒也重试一次，兜住 mtime 判断不到的情况。
function refreshAuthIfChanged() {
  let m = null;
  try { m = fs.statSync(AUTH_FILE).mtimeMs; } catch { /* 读不到就跳过 */ }
  if (m !== null && m !== authMtime) {
    reloadAuth("凭据文件已更新");
    return;
  }
  if (initError && Date.now() - lastLoadAt > 30_000) {
    reloadAuth("重试");
  }
}

// ---------- 模型名映射 ----------

const withPrefix = (id) => (MODEL_PREFIX ? `${MODEL_PREFIX}/${id}` : id);
const stripPrefix = (id) => {
  if (!MODEL_PREFIX) return id;
  const p = MODEL_PREFIX + "/";
  return id.startsWith(p) ? id.slice(p.length) : id;
};

// ---------- 鉴权 ----------

function authed(req) {
  if (!PROXY_API_KEY) return true; // 默认本机回环免校验
  const h = req.headers["authorization"] || "";
  return h.replace(/^Bearer\s+/i, "").trim() === PROXY_API_KEY;
}

// ---------- 路由 ----------

async function route(req, res) {
  refreshAuthIfChanged(); // 湛卢重新登录后凭据文件会变，这里先重载再处理，省去手动重启
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;

  if (req.method === "GET" && (p === "/health" || p === "/")) {
    if (initError) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({
        ok: false,
        account: ACCOUNT,
        error: initError,
        hint: "跑 node index.mjs --diag 看详细原因；多为凭据失效或湛卢客户端升级导致格式变化",
        uptimeSec: Math.round((Date.now() - START_AT) / 1000),
      }));
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    const tokenLeftSec = ctx.tokenExp ? Math.round((ctx.tokenExp - Date.now()) / 1000) : null;
    return res.end(JSON.stringify({
      ok: true,
      account: ACCOUNT,
      accountType: ctx.accountType,
      authMode: ctx.authMode,
      modelBaseUrl: ctx.modelBaseUrl,
      apiKeyMask: ctx.apiKey.slice(0, 6) + "…" + ctx.apiKey.slice(-2),
      tokenExpiresInSec: tokenLeftSec,
      tokenExpired: tokenLeftSec !== null && tokenLeftSec <= 0,
      proxyAuth: PROXY_API_KEY ? "bearer" : "loopback-free",
      modelPrefix: MODEL_PREFIX || null,
      uptimeSec: Math.round((Date.now() - START_AT) / 1000),
    }));
  }
  if (initError) {
    res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({
      error: { message: `代理未就绪：${initError}` },
    }));
  }
  if (p === "/v1/models" || p === "/models") return listModels(req, res);
  if (req.method === "POST" && p.endsWith("/chat/completions")) return forward(req, res, ctx.modelBaseUrl + REQ_PATH, "POST");

  res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { message: `not found: ${p}` } }));
}

let modelsCache = { at: 0, body: null }; // 上游不可达时避免每次调用都干等超时

async function listModels(req, res) {
  if (!authed(req)) {
    res.writeHead(401, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "unauthorized" } }));
  }
  if (modelsCache.body && Date.now() - modelsCache.at < 60_000) {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    return res.end(modelsCache.body);
  }
  try {
    const r = await fetch(ctx.modelBaseUrl + MODELS_PATH, {
      headers: { authorization: `Bearer ${ctx.apiKey}`, accept: "application/json" },
      // 上游连不通时快速失败：不设超时会让客户端一进来就卡住（fetch 默认永不超时）
      signal: AbortSignal.timeout(5000),
    });
    if (r.ok) {
      const body = await r.json();
      if (Array.isArray(body && body.data)) {
        body.data = body.data.map(m => ({ ...m, id: withPrefix(m.id) }));
        const txt = JSON.stringify(body);
        modelsCache = { at: Date.now(), body: txt };
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        return res.end(txt);
      }
    }
  } catch { /* 上游不给清单就走兜底 */ }

  const txt = JSON.stringify({
    object: "list",
    data: MODEL_FALLBACK.map(id => ({ id: withPrefix(id), object: "model", owned_by: "zhanlu" })),
  });
  modelsCache = { at: Date.now(), body: txt };
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(txt);
}

async function forward(req, res, upstream, method) {
  if (!authed(req)) {
    res.writeHead(401, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "unauthorized" } }));
  }

  const headers = {
    authorization: `Bearer ${ctx.apiKey}`,
    "content-type": "application/json",
    accept: req.headers["accept"] || "application/json",
  };

  let body;
  let parsedBody = null; // 保留解析结果，供 400 重试使用
  if (method === "POST") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    body = Buffer.concat(chunks);
    // 剥模型名前缀；解析后的对象保存到 parsedBody 供重试用
    try {
      const j = JSON.parse(body.toString("utf8"));
      if (MODEL_PREFIX && typeof j.model === "string") {
        j.model = stripPrefix(j.model);
        body = Buffer.from(JSON.stringify(j), "utf8");
      }
      parsedBody = j;
    } catch { /* 非 JSON 就原样发 */ }
  }

  // flattenBody：把 messages 里的数组 content 拼成字符串（供纯文本模型重试用）
  // 多模态模型（deepseek-latest-flash、glm-5.3-flash 等）第一次原样发，能吃数组 content；
  // 纯文本模型（glm-5.3、deepseek-v4-flash、minimax-2.7）返回 400 "messages结构" → 触发此函数重试
  const flattenBody = (j) => {
    if (!j || !Array.isArray(j.messages)) return null;
    const copy = JSON.parse(JSON.stringify(j));
    for (const msg of copy.messages) {
      if (Array.isArray(msg.content)) {
        msg.content = msg.content
          .filter((p) => p && p.type === "text")
          .map((p) => p.text || "")
          .join("\n")
          .trim();
      }
    }
    return Buffer.from(JSON.stringify(copy), "utf8");
  };

  const doFetch = (b) => fetch(upstream, { method, headers, body: b });

  const streamResponse = async (r) => {
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") || "application/json" });
    // SSE / 普通响应一律按字节原样透传，保留分帧
    const reader = r.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) { res.end(); break; }
      res.write(Buffer.from(value));
    }
  };

  try {
    let r = await doFetch(body);
    if (r.status === 400 && parsedBody) {
      const txt = await r.text();
      if (txt.includes("messages结构")) {
        // 命中纯文本模型的 400：把数组 content 拍平成字符串后重试一次
        const flat = flattenBody(parsedBody);
        if (flat) {
          console.log(`[zhanlu-proxy] 400 messages结构 -> 拍平 content 重试 @ ${parsedBody.model}`);
          r = await doFetch(flat);
        }
      }
      if (!r.ok) {
        const txt2 = await r.text();
        console.log(`[zhanlu-proxy] 上游 ${r.status} @ ${upstream} -> ${txt2.slice(0, 200)}`);
        if (!res.headersSent) res.writeHead(r.status, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({
          error: { message: `上游返回 ${r.status}`, upstream, detail: txt2.slice(0, 500) },
        }));
      }
      await streamResponse(r);
    } else {
      if (!r.ok) {
        const txt = await r.text();
        console.log(`[zhanlu-proxy] 上游 ${r.status} @ ${upstream} -> ${txt.slice(0, 200)}`);
        if (!res.headersSent) res.writeHead(r.status, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({
          error: { message: `上游返回 ${r.status}`, upstream, detail: txt.slice(0, 500) },
        }));
      }
      await streamResponse(r);
    }
  } catch (e) {
    const cause = String(e.cause?.message || e.cause || "");
    const hint = /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|TLS|certificate|Timeout/i.test(cause + e.message)
      ? "（本机连不上上游：检查网络/是否在内网、域名能否解析）" : "";
    console.log(`[zhanlu-proxy] fetch 失败 @ ${upstream}: ${e.message} cause=${cause}`);
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({
      error: { message: `上游请求失败：${e.message}${hint}`, cause, upstream },
    }));
  }
}

// ---------- 监听（IPv4 + IPv6 双栈，避免客户端把 localhost 解析成 ::1 时连不上） ----------

const makeServer = () => http.createServer((req, res) => {
  route(req, res).catch((e) => {
    console.error("[zhanlu-proxy] 未捕获异常:", e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    try { res.end(JSON.stringify({ error: { message: String((e && e.message) || e) } })); } catch {}
  });
});

const server = makeServer();
server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`[zhanlu-proxy] 端口 ${PORT} 已被占用。旧实例还在跑？先停掉它再启动。`);
  } else {
    console.error("[zhanlu-proxy] 监听失败:", e.message);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[zhanlu-proxy] 账号=${ACCOUNT}  本地 OpenAI 口=http://127.0.0.1:${PORT}/v1`);
  if (initError) {
    console.log(`[zhanlu-proxy] 状态=未就绪  原因=${initError}`);
    console.log("[zhanlu-proxy] 端口已监听，模型请求会返回 503。去湛卢客户端重新登录后会自动恢复，无需重启。");
    return;
  }
  console.log(`[zhanlu-proxy] 上游=${ctx.modelBaseUrl}`);
  console.log(`[zhanlu-proxy] 账号类型=${ctx.accountType}  凭据模式=${ctx.authMode}`);
  console.log(`[zhanlu-proxy] 明文 key=${ctx.apiKey.slice(0, 6)}…${ctx.apiKey.slice(-2)}（仅在本机内存，不落盘不外传）`);
  if (ctx.tokenExp) {
    const left = Math.round((ctx.tokenExp - Date.now()) / 1000);
    console.log(`[zhanlu-proxy] 凭据到期=${new Date(ctx.tokenExp).toLocaleString("zh-CN")}（${left > 0 ? `还剩 ${Math.floor(left / 60)} 分钟` : "已过期，请重新登录"}）`);
  }
  if (MODEL_PREFIX) console.log(`[zhanlu-proxy] 模型名前缀=${MODEL_PREFIX}/（客户端写 ${MODEL_PREFIX}/<模型名>）`);
  if (PROXY_API_KEY) console.log("[zhanlu-proxy] 已开启 Bearer 校验");
});

// 同端口再挂一个 IPv6 监听，让 ::1 也能连上
if (HOST === "127.0.0.1") {
  const v6 = makeServer();
  v6.on("error", () => { /* IPv6 不可用就忽略 */ });
  v6.listen(PORT, "::1");
}

// 干净退出，便于 watchdog 判断
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    console.log(`[zhanlu-proxy] 收到 ${sig}，退出`);
    process.exit(0);
  });
}
