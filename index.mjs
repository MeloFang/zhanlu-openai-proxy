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
import tls from "node:tls";
import { responsesToChat, chatToResponses, createResponsesStream } from "./responses.mjs";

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

// 调试存档：设 ZHANLU_DUMP_DIR 后，把每个请求体和上游错误响应各存一份。
// 上游偶发「内容安全审核」拒绝时不返回具体命中位置，只能这样对照原文排查。
const DUMP_DIR = (process.env.ZHANLU_DUMP_DIR || "").trim();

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

// ---------- 企业根证书 ----------
// 湛卢客户端自带一份「CMCA Internal Root CA_2048」（中国移动内部根 CA），
// 它不在 Windows 系统证书库里，所以 Node 直接请求内网网关会报
// "unable to verify the first certificate"。客户端自己就是用这份 PEM 的。
// 这里把这份证书并入默认信任链——是「信任该 CA」，不是关掉 TLS 校验。
const CA_BUNDLE_REL = path.join("resources", "app", "zhanlu-agent", "resources", "cmcc-internal-ca-bundle.pem");

// 湛卢不一定装在 C:\Program Files：安装器允许选盘（实测有装在 E:\Zhanlu 的）。
// 所以按 环境变量 → 常见安装位置 → 各盘符根目录 的顺序找，找不到再报提示。
function findCaBundles() {
  const out = [];
  if (process.env.ZHANLU_CA_BUNDLE) {
    if (fs.existsSync(process.env.ZHANLU_CA_BUNDLE)) out.push(process.env.ZHANLU_CA_BUNDLE);
    else console.error(`[zhanlu-proxy] ZHANLU_CA_BUNDLE 指向的文件不存在：${process.env.ZHANLU_CA_BUNDLE}`);
  }
  const roots = ["C:\\Program Files\\Zhanlu", "C:\\Program Files (x86)\\Zhanlu"];
  for (const drive of ["C", "D", "E", "F", "G", "H"]) roots.push(`${drive}:\\Zhanlu`);
  for (const root of roots) {
    const f = path.join(root, CA_BUNDLE_REL);
    if (out.includes(f)) continue;
    try { if (fs.existsSync(f)) out.push(f); } catch { /* 盘符不存在 */ }
  }
  return out;
}

function installExtraCAs() {
  if (typeof tls.setDefaultCACertificates !== "function") return;
  const files = findCaBundles();
  const pems = [];
  let usedFile = "";
  for (const f of files) {
    try {
      const txt = fs.readFileSync(f, "utf8");
      pems.push(txt);
      if (!usedFile) usedFile = f;
    } catch { /* 读不到就跳过 */ }
  }
  const extra = (pems.join("\n").match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || []);
  if (!extra.length) {
    console.error("[zhanlu-proxy] 没找到湛卢自带的企业根证书（cmcc-internal-ca-bundle.pem）。" +
      "内网 HTTPS 若报 unable to verify the first certificate，请用 ZHANLU_CA_BUNDLE 指过去。");
    return;
  }
  try {
    const base = tls.getCACertificates("default");
    let system = [];
    try { system = tls.getCACertificates("system"); } catch { /* 旧版 Node 没有 */ }
    tls.setDefaultCACertificates([...base, ...system, ...extra]);
    console.log(`[zhanlu-proxy] 已并入企业根证书 ${extra.length} 张 ← ${usedFile}`);
  } catch (e) {
    console.error(`[zhanlu-proxy] 并入企业根证书失败：${e.message}`);
  }
}

installExtraCAs();

// ---------- DPoP（设备签名认证）----------
// 湛卢客户端请求网关时不用 API key，而是 DPoP（RFC 9449）：
//   ① 用会话 refreshToken 换短期 accessToken：POST <cloudBaseUrl>/api/client-auth/refresh
//   ② 每次请求现签一个 DPoP proof（ES256，用 .zhanlu-device.json 里的 EC P-256 设备私钥）
//   ③ 请求头：Authorization: DPoP <token> + DPoP: <proof> + X-ZL-Credential-ID: <gateway.id>
// 这条通道拿到的是账号完整授权（glm-5.3 等全都能用），而遗留的 IDE 个人密钥只绑一个模型。
const DEVICE_FILE = path.join(AUTH_DIR, ".zhanlu-device.json");
const COMPUTER_ID_FILE = path.join(
  process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "Zhanlu", "computer-id");

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const htuOf = (u) => { const x = new URL(u); x.search = ""; x.hash = ""; return x.href; };

let DEVICE = null;      // { priv, pubJwk }
let deviceError = null;

function loadDevice() {
  if (DEVICE || deviceError) return DEVICE;
  try {
    if (!fs.existsSync(DEVICE_FILE)) throw new Error(`找不到 ${DEVICE_FILE}：湛卢还没生成过设备密钥`);
    const box = JSON.parse(fs.readFileSync(DEVICE_FILE, "utf8"));
    if (box.cipherVersion && box.cipherVersion !== "zhanlu-credential-v1") {
      throw new Error(`设备密钥 cipherVersion=${box.cipherVersion}，不是预期格式`);
    }
    const jwk = JSON.parse(gcmDecrypt(box.data, box.iv, box.tag, "zhanlu-device-v1"));
    DEVICE = {
      priv: crypto.createPrivateKey({ key: jwk, format: "jwk" }),
      pubJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
    };
    return DEVICE;
  } catch (e) {
    deviceError = e.message;
    console.error(`[zhanlu-proxy] 设备密钥不可用：${e.message}（DPoP 通道关闭）`);
    return null;
  }
}

function dpopProof(method, url, accessToken, computerId) {
  const d = loadDevice();
  if (!d) throw new Error(deviceError || "设备密钥不可用");
  const payload = {
    ...(computerId ? { zl_computer_id: computerId } : {}),
    htm: method.toUpperCase(),
    htu: htuOf(url),
    iat: Math.floor(Date.now() / 1000),
    jti: crypto.randomUUID(),
    ...(accessToken ? { ath: crypto.createHash("sha256").update(accessToken).digest("base64url") } : {}),
  };
  const input = `${b64u({ alg: "ES256", typ: "dpop+jwt", jwk: d.pubJwk })}.${b64u(payload)}`;
  const sig = crypto.sign("sha256", Buffer.from(input), { key: d.priv, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${input}.${sig}`;
}

function computerId() {
  try {
    const v = fs.readFileSync(COMPUTER_ID_FILE, "utf8").trim();
    return /^[0-9a-f-]{36}$/i.test(v) ? v : undefined;
  } catch { return undefined; }
}

// 访问令牌缓存：sessionId -> { token, exp, refreshToken }
const tokenCache = new Map();
// 换 token 会「轮换」refreshToken（旧的立刻作废），所以要把新的存下来，
// 并且回写到 auth_zhanlu.json —— 否则代理换了之后，客户端下次刷新就会被判
// INVALID_REFRESH_TOKEN，逼用户重新登录。
const DPOP_CACHE_FILE = path.join(AUTH_DIR, `.zhanlu-proxy-dpop-${ACCOUNT}.json`);

function readDpopCache() {
  try { return JSON.parse(fs.readFileSync(DPOP_CACHE_FILE, "utf8")); } catch { return null; }
}
function writeDpopCache(rec) {
  try {
    fs.writeFileSync(DPOP_CACHE_FILE, JSON.stringify(rec, null, 2), { mode: 0o600 });
  } catch { /* 写不进就只在内存里 */ }
}

function gcmEncrypt(plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", masterKey(), iv);
  if (aad) c.setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(Buffer.from(plain, "utf8")), c.final()]);
  return { data: data.toString("base64"), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64") };
}

// 把轮换后的 refreshToken 写回湛卢的凭据文件，让客户端和代理共用同一条链
let authBackedUp = false;
function writeBackRefreshToken(name, newToken, expMs) {
  if (process.env.ZHANLU_NO_WRITEBACK === "1") return;
  try {
    const d = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"));
    const acc = d.accounts && d.accounts[name];
    if (!acc || !acc.metadata || !acc.metadata.profileCipher) return;
    const o = JSON.parse(acc.metadata.profileCipher);
    const prof = JSON.parse(gcmDecrypt(o.data, o.iv, o.tag, PROFILE_AAD));
    let cs;
    try { cs = JSON.parse(prof.cloudSession); } catch { return; }
    if (!cs || cs.refreshToken === newToken) return;
    if (!authBackedUp) {
      try { fs.copyFileSync(AUTH_FILE, `${AUTH_FILE}.proxy-bak`); authBackedUp = true; } catch { }
    }
    cs.refreshToken = newToken;
    if (expMs) cs.refreshExpiresAt = expMs;
    prof.cloudSession = JSON.stringify(cs);
    acc.metadata.profileCipher = JSON.stringify({
      cipherVersion: "zhanlu-credential-v1",
      ...gcmEncrypt(JSON.stringify(prof), PROFILE_AAD),
    });
    const tmp = `${AUTH_FILE}.proxy-tmp`;
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
    fs.renameSync(tmp, AUTH_FILE);
    console.log("[zhanlu-proxy] 新 refreshToken 已回写 auth_zhanlu.json（与客户端保持同一条链）");
  } catch (e) {
    console.error(`[zhanlu-proxy] 回写 refreshToken 失败：${e.message}（代理仍可用，但客户端下次刷新会掉线）`);
  }
}

async function doRefreshDpop(d, refreshToken) {
  const url = `${d.authBase}/api/client-auth/refresh`;
  const body = JSON.stringify({ refreshToken, operationId: crypto.randomUUID() });
  const r = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      dpop: dpopProof("POST", url, undefined, computerId()),
      "x-request-id": crypto.randomUUID(),
    },
    body,
    signal: AbortSignal.timeout(65000),
  });
  const txt = await r.text();
  if (!r.ok) {
    let code = "";
    try { code = JSON.parse(txt)?.code || ""; } catch { }
    throw new Error(`DPoP 换 token 失败 ${r.status}${code ? " " + code : ""}：${txt.slice(0, 160)}`);
  }
  const sess = JSON.parse(txt);
  if (!sess?.accessToken) throw new Error(`DPoP 换 token 返回里没有 accessToken：${txt.slice(0, 160)}`);
  const rec = {
    sessionId: d.sessionId,
    token: sess.accessToken,
    exp: Number(sess.accessExpiresAt) || null,
    refreshToken: sess.refreshToken || refreshToken,
    refreshExpiresAt: Number(sess.refreshExpiresAt) || null,
    savedAt: new Date().toISOString(),
  };
  tokenCache.set(d.sessionId, rec);
  writeDpopCache(rec);
  if (rec.refreshToken !== refreshToken) writeBackRefreshToken(ACCOUNT, rec.refreshToken, rec.refreshExpiresAt);
  d.refreshToken = rec.refreshToken;
  return rec;
}

async function refreshDpopToken(d) {
  // refreshToken 是一次性的：文件里那条可能已被客户端用掉，也可能被我们自己用掉。
  // 三个候选依次试：ctx 里的 → 我们自己的缓存链 → 现读凭据文件（客户端可能刚轮换过）
  const cached = readDpopCache();
  let freshToken = null;
  try { freshToken = loadAccount(ACCOUNT).dpop?.refreshToken || null; } catch { }
  const cands = [...new Set([
    d.refreshToken,
    cached && cached.sessionId === d.sessionId ? cached.refreshToken : null,
    freshToken,
  ].filter(Boolean))];
  let lastErr = null;
  for (const rt of cands) {
    try {
      return await doRefreshDpop(d, rt);
    } catch (e) {
      lastErr = e;
      if (!/INVALID_REFRESH_TOKEN|SESSION_EXPIRED/i.test(e.message)) throw e;
      console.log(`[zhanlu-proxy] refreshToken 已失效，尝试下一条（${e.message.slice(0, 60)}）`);
    }
  }
  throw new Error(
    `${lastErr ? lastErr.message : "没有可用的 refreshToken"}` +
    ` —— refreshToken 一次性且已失效，请在湛卢客户端重新登录账号 "${ACCOUNT}"，代理会自动跟上`
  );
}

// 取可用 token：剩余有效期不足 2 分钟就换新的（客户端也是提前 120s 刷新）
async function dpopToken(d, force) {
  const c = tokenCache.get(d.sessionId);
  if (!force && c && (!c.exp || c.exp - Date.now() > 120_000)) return c;
  return await refreshDpopToken(d);
}

function dpopHeaders(d, rec, method, url) {
  return {
    authorization: `DPoP ${rec.token}`,
    dpop: dpopProof(method, url, rec.token),
    ...(d.gatewayId ? { "x-zl-credential-id": d.gatewayId } : {}),
  };
}

// 用响应头判断是不是「proof/token 过期」——这类要重换 token 再试一次
function dpopNeedsRetry(status, wwwAuth, body) {
  if (status !== 401) return false;
  return /DPoP/i.test(wwwAuth || "") || /invalid_token|PROOF_REPLAYED|INVALID_PROOF/i.test(body || "");
}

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
        console.log("渠道        :", c.channel, "| 模型清单路径:", c.modelsPath);
        console.log("凭据模式    :", c.authMode);
        if (c.authMode === "dpop") {
          console.log("凭据说明    : DPoP 设备签名（会话换短期 token，全模型授权）");
          console.log("鉴权基址    :", c.dpop?.authBase, "| 网关 id:", c.dpop?.gatewayId);
          console.log("设备密钥    :", DEVICE ? "已加载 EC P-256" : `不可用（${deviceError}）`);
        } else if (c.needsKeyProvision) {
          console.log("凭据掩码    : (还没申请 sk- 密钥，首次请求时自动申请)");
        } else {
          console.log("凭据掩码    :", c.apiKey.slice(0, 8) + "…" + c.apiKey.slice(-4), `(len=${c.apiKey.length})`);
        }
        if (c.allowedModels.length) console.log("授权模型    :", c.allowedModels.join(", "));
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

// ---------- ecloud 的 IDE 密钥（sk-）----------
// ecloud 走公网 https://ecloud.10086.cn/api/query/aigateway，该网关只认
// `Authorization: Bearer sk-…` 的虚拟密钥，直接拿会话 id 会被 401
// "Virtual Key expected … expected to start with 'sk-'"。
// 密钥要用会话换：
//   POST <base>/user/api/v1/external/ide/key/query-personal    {email}
//   POST <base>/user/api/v1/external/ide/key/generate-personal {email}
// 返回的密钥有效期约 90 天，且只授权下发时绑定的那个模型（其它模型 403
// team_model_access_denied），所以模型清单要按授权过滤，不能照抄上游。
const KEY_CACHE_FILE = path.join(AUTH_DIR, `.zhanlu-proxy-ide-key-${ACCOUNT}.json`);

function readKeyCache() {
  try { return JSON.parse(fs.readFileSync(KEY_CACHE_FILE, "utf8")); } catch { return null; }
}
function writeKeyCache(obj) {
  try { fs.writeFileSync(KEY_CACHE_FILE, JSON.stringify(obj, null, 2), { mode: 0o600 }); } catch { /* 写不进就只留内存 */ }
}
function dropKeyCache() {
  try { fs.unlinkSync(KEY_CACHE_FILE); } catch { }
}

async function callKeyApi(base, sessionId, profile, action) {
  const headers = {
    authorization: `Bearer ${sessionId}`,
    "content-type": "application/json",
    accept: "application/json",
    "x-zhanlu-user-email": profile.email || "",
    "x-zhanlu-model-base-url": profile.modelBaseUrl || "",
  };
  const r = await fetch(`${base}/user/api/v1/external/ide/key/${action}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: profile.email }),
    signal: AbortSignal.timeout(20000),
  });
  const txt = await r.text();
  let j = null;
  try { j = JSON.parse(txt); } catch { throw new Error(`密钥接口返回非 JSON（${r.status}）：${txt.slice(0, 160)}`); }
  return { status: r.status, json: j };
}

async function provisionIdeKey(c) {
  const { modelBaseUrl: base, sessionId, profile } = c;
  if (!sessionId) throw new Error(`账号 "${ACCOUNT}" 拿不到会话 id，请在湛卢客户端重新登录`);
  if (!profile.email) throw new Error(`账号 "${ACCOUNT}" 的 profile 里没有 email，无法申请 ecloud 密钥`);

  let got = null;
  const q = await callKeyApi(base, sessionId, profile, "query-personal");
  if (q.json?.data?.key) got = q.json.data;
  else if (q.status === 401 || q.json?.code === 401) {
    throw new Error(`申请 ecloud 密钥被拒（${q.json?.message || q.status}），请在湛卢客户端重新登录 ecloud`);
  }

  if (!got) {
    const g = await callKeyApi(base, sessionId, profile, "generate-personal");
    if (!g.json?.data?.key) {
      throw new Error(`下发 ecloud 密钥失败：${g.json?.message || JSON.stringify(g.json).slice(0, 160)}`);
    }
    got = g.json.data;
  }

  const rec = {
    key: got.key,
    email: got.email || profile.email,
    expiresAt: got.expires_at || got.expiresAt || null,
    models: got.models || null,
    modelApiBaseUrl: got.model_api_base_url || null,
    baseUrl: base,
    fetchedAt: new Date().toISOString(),
  };
  writeKeyCache(rec);
  console.log(`[zhanlu-proxy] 已取得 ecloud IDE 密钥 ${rec.key.slice(0, 8)}… 到期=${rec.expiresAt || "未知"} 绑定模型=${rec.models || "未标注"}`);
  return rec;
}

// 湛卢现在有两种账号形态，取凭据的方式不同：
//   type=api            → key 是加密的 API key（老格式，仍兼容）
//   type=zhanlu_session → key 解密后是会话 id：
//        · lingji（内网）：profile 里有 lingjiAccessToken（moss JWT），直接当 Bearer
//        · ecloud（公网）：profile 里没有 lingjiAccessToken，网关只认 sk- 虚拟密钥，
//          要用会话去 user/api/v1/external/ide/key/* 换（见 provisionIdeKey）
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

  // 会话 id：zhanlu-auth-v1 加密的 account.key
  let sessionId = "";
  if (acc.key) {
    try { sessionId = decodeKey(acc).trim(); } catch { /* 老格式或解不开，下面按类型报错 */ }
  }

  const loginEnv = String(profile.loginEnv || meta.loginEnv || "").trim();
  const channel = profile.loginType === "lingji_sso" || loginEnv === "lingji" ? "lingji"
    : profile.loginType === "ecloud_phone" || profile.loginType === "ecloud_credentials" || loginEnv === "mobile" ? "ecloud"
      : "unknown";

  let apiKey = null, authMode = null, tokenExp = null, needsKeyProvision = false;
  let allowedModels = [];
  let modelsPath = MODELS_PATH;
  let dpop = null;

  if (acc.type === "zhanlu_session") {
    if (/reauth/i.test(sessionId)) {
      throw new Error(`账号 "${name}" 的凭据已失效（上游标记 "${sessionId}"），请打开湛卢客户端重新登录该账号`);
    }
    const jwt = String(profile.lingjiAccessToken || "").trim();
    // 两个渠道的网关现在都不收 JWT / 会话 id，只收 DPoP 或 sk- 虚拟密钥。
    // 所以只要有 cloudSession + 设备密钥，就走 DPoP（内网 lingji 也是这条路，
    // 鉴权基址只是把 .../aigateway 换成 .../zhanlu-cloud）。
    if (sessionId && profile.cloudSession && loadDevice()) {
      const cs = JSON.parse(profile.cloudSession);
      const authBase = String(cs.cloudBaseUrl || "").replace(/\/+$/, "");
      if (authBase && cs.refreshToken) {
        const gw = (cs.gateways || []).find(g => modelBaseUrl.startsWith(String(g.baseUrl).replace(/\/+$/, ""))) || (cs.gateways || [])[0];
        dpop = {
          sessionId,
          refreshToken: cs.refreshToken,
          authBase,
          gatewayId: gw ? gw.id : undefined,
        };
        authMode = "dpop";
        modelsPath = channel === "ecloud"
          ? (process.env.UPSTREAM_MODELS || "/v1/models")  // 公网网关的 /models 是 403
          : MODELS_PATH;
      }
    }
    if (!authMode && jwt) {
      // 兜底：老版本网关还能吃 JWT 的情况下才用得上（现在会回 401）
      apiKey = jwt;
      authMode = "session-token";
      tokenExp = jwtExp(jwt) || (profile.lingjiExpireAt ? Number(profile.lingjiExpireAt) : null);
      // lingji 的模型清单走 /models
    } else if (!authMode && sessionId && channel === "ecloud") {
      // 没有设备密钥时退回遗留的 IDE 个人密钥（只有 ecloud 有这条路，且只绑一个模型）
      const cache = readKeyCache();
      authMode = "ide-key";
      modelsPath = process.env.UPSTREAM_MODELS || "/v1/models"; // 公网网关的 /models 是 403
      if (cache && cache.key && cache.baseUrl === modelBaseUrl) {
        apiKey = cache.key;
        tokenExp = Date.parse(cache.expiresAt || "") || null;
        allowedModels = cache.models ? [].concat(cache.models) : [];
      } else {
        apiKey = "";
        needsKeyProvision = true;
      }
    } else if (!authMode) {
      throw new Error(`账号 "${name}" 是会话模式但取不到可用凭据（没有 cloudSession/设备密钥，也没有 lingjiAccessToken），请在湛卢客户端重新登录`);
    }
  } else {
    const k = sessionId;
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
    sessionId,
    channel,
    modelsPath,
    allowedModels,
    needsKeyProvision,
    dpop,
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

// ecloud 的 sk- 密钥按需申请（启动时若已有缓存则不联网）。
// 失败不抛到底层 exit，而是把原因留在 ctx.keyError 里，由 /health 和 503 暴露。
let provisioning = null;
let keyError = null;

async function ensureKey() {
  if (!ctx) throw new Error(initError || "凭据未加载");
  if (!ctx.needsKeyProvision) return ctx;
  if (!provisioning) {
    provisioning = (async () => {
      try {
        const rec = await provisionIdeKey(ctx);
        ctx = {
          ...ctx,
          apiKey: rec.key,
          needsKeyProvision: false,
          tokenExp: Date.parse(rec.expiresAt || "") || null,
          allowedModels: rec.models ? [].concat(rec.models) : [],
        };
        keyError = null;
      } catch (e) {
        keyError = e.message;
        throw e;
      } finally {
        provisioning = null;
      }
    })();
  }
  await provisioning;
  return ctx;
}

// 上游说密钥失效/不存在时，作废缓存重新申请一次
async function reprovisionKey() {
  if (!ctx || ctx.authMode !== "ide-key") return false;
  dropKeyCache();
  ctx = { ...ctx, apiKey: "", needsKeyProvision: true };
  await ensureKey();
  return true;
}

// 每个请求前把凭据准备到位：DPoP 换 token / IDE 密钥按需申请 / 其余直接用
async function ensureAuth() {
  if (!ctx) throw new Error(initError || "凭据未加载");
  if (ctx.authMode === "dpop") {
    try {
      const rec = await dpopToken(ctx.dpop, false);
      ctx.tokenExp = rec.exp || null;
      if (keyError) keyError = null; // 之前失败过、这次成功了，别让 /health 留着旧错误
      return ctx;
    } catch (e) {
      // 降级链：ecloud 还能退回遗留 IDE 密钥（只有 qwen）；lingji 没有可用的降级凭据，
      // 直接把原因抛给客户端，别假装能用。
      if (ctx.channel !== "ecloud") {
        keyError = e.message;
        throw new Error(`${e.message}（lingji 需要 DPoP，但没有可用 token）`);
      }
      console.error(`[zhanlu-proxy] DPoP 不可用，降级到 IDE 密钥：${e.message}`);
      const cache = readKeyCache();
      ctx = {
        ...ctx,
        authMode: "ide-key",
        dpop: null,
        apiKey: cache && cache.key ? cache.key : "",
        allowedModels: cache && cache.models ? [].concat(cache.models) : [],
        needsKeyProvision: !(cache && cache.key),
      };
      keyError = e.message;
      return await ensureKey();
    }
  }
  if (ctx.needsKeyProvision) return await ensureKey();
  return ctx;
}

// 给上游请求生成鉴权头（DPoP 需要 method/url 一起参与签名）
async function authHeadersFor(method, url) {
  if (ctx.authMode === "dpop") {
    const rec = await dpopToken(ctx.dpop, false);
    ctx.tokenExp = rec.exp || null;
    if (keyError) keyError = null;
    return dpopHeaders(ctx.dpop, rec, method, url);
  }
  return { authorization: `Bearer ${ctx.apiKey}` };
}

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
      modelsPath: ctx.modelsPath || MODELS_PATH,
      apiKeyMask: ctx.apiKey ? ctx.apiKey.slice(0, 6) + "…" + ctx.apiKey.slice(-2) : null,
      allowedModels: ctx.allowedModels && ctx.allowedModels.length ? ctx.allowedModels : null,
      keyError: keyError,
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
  // ecloud 的 DPoP token 需要先换；IDE 密钥可能还没申请（首次启动 / 缓存过期）
  if (ctx.needsKeyProvision || ctx.authMode === "dpop") {
    try { await ensureAuth(); } catch (e) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ error: { message: `代理未就绪：${e.message}` } }));
    }
  }
  if (p === "/v1/models" || p === "/models") return listModels(req, res);
  if (req.method === "POST" && p.endsWith("/chat/completions")) return forward(req, res, ctx.modelBaseUrl + REQ_PATH, "POST");
  // Codex 等只认 Responses API 的客户端：请求翻成 chat 发给上游，回包再翻回 Responses 协议
  if (req.method === "POST" && p.endsWith("/responses")) return forward(req, res, ctx.modelBaseUrl + REQ_PATH, "POST", { responses: true });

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
    const modelsUrl = ctx.modelBaseUrl + (ctx.modelsPath || MODELS_PATH);
    const r = await fetch(modelsUrl, {
      headers: { ...(await authHeadersFor("GET", modelsUrl)), accept: "application/json" },
      // 上游连不通时快速失败：不设超时会让客户端一进来就卡住（fetch 默认永不超时）
      signal: AbortSignal.timeout(5000),
    });
    if (r.ok) {
      const body = await r.json();
      if (Array.isArray(body && body.data)) {
        // 遗留 IDE 密钥只授权一个模型，其它模型上游会 403，所以按授权过滤；
        // DPoP 通道是完整授权，不过滤（上游目录本身可能含已下线条目，那是上游的事）。
        const allow = ctx.allowedModels && ctx.allowedModels.length ? new Set(ctx.allowedModels) : null;
        const list = allow ? body.data.filter(m => allow.has(m.id) || allow.has(stripPrefix(m.id))) : body.data;
        body.data = list.map(m => ({ ...m, id: withPrefix(m.id) }));
        const txt = JSON.stringify(body);
        modelsCache = { at: Date.now(), body: txt };
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        return res.end(txt);
      }
    }
  } catch { /* 上游不给清单就走兜底 */ }

  const fallback = ctx.allowedModels && ctx.allowedModels.length ? ctx.allowedModels : MODEL_FALLBACK;

  const txt = JSON.stringify({
    object: "list",
    data: fallback.map(id => ({ id: withPrefix(id), object: "model", owned_by: "zhanlu" })),
  });
  modelsCache = { at: Date.now(), body: txt };
  res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  res.end(txt);
}

// 把上游的 403/404/401 翻成人能看懂的话。DSH 只把 message 显示出来，
// 原样透传「上游返回 403」很容易被误读成「API 密钥无效」，所以这里带上原因和可用清单。
function upstreamErrorBody(status, detail, model, upstream) {
  const allow = ctx && ctx.allowedModels && ctx.allowedModels.length ? ctx.allowedModels : null;
  let hint = "";
  let code = status;
  if (status === 403) {
    // 模型不在本渠道授权范围 → 这属于客户端配置错误，用 400 回，别让客户端当成鉴权失败
    if (/model_access_denied|model/i.test(detail)) code = 400;
    hint = allow
      ? `模型 "${model || "?"}" 不在本渠道授权范围。${MODEL_PREFIX || "本实例"} 当前只有：${allow.join(", ")}`
      : `上游拒绝访问模型 "${model || "?"}"（权限不足 team_model_access_denied）`;
  } else if (status === 404 || /not[ _]?found|not[ _]?exist|invalid[ _]?model/i.test(detail)) {
    hint = `上游没有模型 "${model || "?"}"${allow ? `。本渠道当前只有：${allow.join(", ")}` : ""}`;
  } else if (status === 401) {
    hint = "上游拒绝该凭据：去湛卢客户端重新登录这个账号，或用 node index.mjs --diag 看凭据状态";
  }
  return {
    status: code,
    body: {
      error: {
        message: hint ? `${hint}` : `上游返回 ${status}`,
        type: code === 400 ? "invalid_request_error" : "upstream_error",
        code,
        upstream_status: status,
        model: model || null,
        available: allow,
        upstream,
        detail: detail.slice(0, 500),
      },
    },
  };
}

async function forward(req, res, upstream, method, opts = {}) {
  if (!authed(req)) {
    res.writeHead(401, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "unauthorized" } }));
  }

  let dumpTag = "unknown"; // 供调试存档命名
  let dumpStamp = "";      // 与 .req.json 同一时间戳，错误存档靠它配对
  // 上游错误响应也存一份，和 .req.json 同名（同时间戳+模型），一眼对上
  const dumpErr = (status, txt) => {
    if (!DUMP_DIR) return;
    try {
      const ts = dumpStamp || new Date().toISOString().replace(/[:.]/g, "-");
      fs.mkdirSync(DUMP_DIR, { recursive: true });
      fs.writeFileSync(path.join(DUMP_DIR, `${ts}__${dumpTag}.err${status}.txt`), txt);
    } catch { /* 存档失败不影响主流程 */ }
  };

  let body;
  let parsedBody = null; // 保留解析结果，供 400 重试使用
  let responsesMeta = null; // /v1/responses 适配：客户端要的模型名、response id 等，回包按 Responses 协议重组
  if (method === "POST") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    body = Buffer.concat(chunks);
    // 剥模型名前缀；解析后的对象保存到 parsedBody 供重试用
    try {
      const j = JSON.parse(body.toString("utf8"));
      if (opts.responses) {
        responsesMeta = {
          id: "resp_" + crypto.randomBytes(12).toString("hex"),
          createdAt: Math.floor(Date.now() / 1000),
          model: j.model,
          instructions: typeof j.instructions === "string" ? j.instructions : null,
        };
        const chat = responsesToChat(j);
        if (MODEL_PREFIX && typeof chat.model === "string") chat.model = stripPrefix(chat.model);
        parsedBody = chat;
        body = Buffer.from(JSON.stringify(chat), "utf8");
      } else {
        if (MODEL_PREFIX && typeof j.model === "string") {
          j.model = stripPrefix(j.model);
          body = Buffer.from(JSON.stringify(j), "utf8");
        }
        parsedBody = j;
      }
    } catch { /* 非 JSON 就原样发 */ }
    // 调试存档：只在设了 ZHANLU_DUMP_DIR 时落盘，文件名带时间戳+模型名便于对照
    if (DUMP_DIR) {
      try {
        fs.mkdirSync(DUMP_DIR, { recursive: true });
        dumpStamp = new Date().toISOString().replace(/[:.]/g, "-");
        dumpTag = String(parsedBody?.model || "unknown").replace(/[^\w.-]+/g, "_");
        fs.writeFileSync(path.join(DUMP_DIR, `${dumpStamp}__${dumpTag}.req.json`), body);
      } catch { /* 存档失败不影响主流程 */ }
    }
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

  // DPoP 的 proof 里含 htm/htu/ath，且每次要新的 jti —— 所以每次请求都现算头
  const buildHeaders = async () => ({
    ...(await authHeadersFor(method, upstream)),
    "content-type": "application/json",
    accept: req.headers["accept"] || "application/json",
  });
  const doFetch = async (b) => fetch(upstream, { method, headers: await buildHeaders(), body: b });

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

  // /v1/responses：把上游的 chat 回包（流式 SSE 或整包 JSON）翻成 Responses 协议
  const sendOk = async (r) => {
    if (!opts.responses) return streamResponse(r);
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    // 上游没有按 SSE 回（有些网关无视 stream 直接给整包 JSON）
    if (!ct.includes("text/event-stream")) {
      const txt = await r.text();
      let j = null;
      try { j = JSON.parse(txt); } catch { /* 下面按失败处理 */ }
      if (parsedBody && parsedBody.stream) {
        const tr = createResponsesStream(res, responsesMeta);
        if (j && Array.isArray(j.choices)) { tr.onChunk(j); tr.finish(); }
        else tr.fail((j && j.error && j.error.message) || txt.slice(0, 300));
        return;
      }
      if (!j || j.error) {
        const status = (j && j.error) ? r.status : 502;
        if (!res.headersSent) res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify(j && j.error ? j : { error: { message: `上游回包无法解析：${txt.slice(0, 200)}` } }));
      }
      if (!res.headersSent) res.writeHead(r.status, { "content-type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify(chatToResponses(j, responsesMeta)));
    }
    const tr = createResponsesStream(res, responsesMeta);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let obj;
        try { obj = JSON.parse(payload); } catch { continue; }
        tr.onChunk(obj);
      }
    }
    tr.finish();
  };

  try {
    let r = await doFetch(body);
    // DPoP：token 过期或 proof 被拒时，重新换 token（新 ath/jti）再试一次。
    // 客户端自身也是这么兜的，所以正常情况下用户不该看到 token 过期错误。
    if (ctx.authMode === "dpop" && r.status === 401) {
      let t = "";
      try { t = await r.text(); } catch { }
      if (dpopNeedsRetry(r.status, r.headers.get("www-authenticate"), t)) {
        console.log(`[zhanlu-proxy] DPoP 401（${t.slice(0, 90)}）→ 换 token 重试`);
        await dpopToken(ctx.dpop, true);
        r = await doFetch(body);
      } else {
        {
          dumpErr(401, t);
          const err = upstreamErrorBody(401, t, parsedBody?.model, upstream);
          if (!res.headersSent) res.writeHead(err.status, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify(err.body));
        }
      }
    }
    // ecloud 遗留 IDE 密钥有 90 天有效期，也可能被后台重置：上游判它不存在时
    // 作废本地缓存、重新申请一次再重试，免得用户每三个月手动报错一次。
    if (r.status === 401 && ctx.authMode === "ide-key") {
      let t = "";
      try { t = await r.text(); } catch { }
      if (/token_not_found_in_db|未授权|checkAPIKey|请检查API ?Key/i.test(t)) {
        console.log(`[zhanlu-proxy] ecloud 密钥失效 -> 重新申请（上游：${t.slice(0, 90)}）`);
        try {
          await reprovisionKey();
        } catch (e) {
          if (!res.headersSent) res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ error: { message: `重新申请 ecloud 密钥失败：${e.message}` } }));
        }
        r = await doFetch(body);
      } else {
        dumpErr(401, t);
        if (!res.headersSent) res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: { message: "上游鉴权失败", upstream, detail: t.slice(0, 400) } }));
      }
    }
    if (r.status === 400 && parsedBody) {
      // 注意：这段文本只能读一次。以前先 text() 判「messages结构」，没命中时又
      // 在下面 text() 一次 → "Body is unusable: Body has already been read"，
      // 把上游真实的 400 原因（如模型不可用）吞成了 502。
      const txt = await r.text();
      const flatRetried = txt.includes("messages结构") && !!flattenBody(parsedBody);
      if (flatRetried) {
        console.log(`[zhanlu-proxy] 400 messages结构 -> 拍平 content 重试 @ ${parsedBody.model}`);
        r = await doFetch(flattenBody(parsedBody));
      }
      if (!r.ok) {
        const txt2 = flatRetried ? await r.text() : txt; // 没重试就复用已读到的文本
        console.log(`[zhanlu-proxy] 上游 ${r.status} @ ${upstream} -> ${txt2.slice(0, 200)}`);
        dumpErr(r.status, txt2);
        {
          const err = upstreamErrorBody(r.status, txt2, parsedBody?.model, upstream);
          if (!res.headersSent) res.writeHead(err.status, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify(err.body));
        }
      }
      await sendOk(r);
    } else {
      if (!r.ok) {
        const txt = await r.text();
        console.log(`[zhanlu-proxy] 上游 ${r.status} @ ${upstream} -> ${txt.slice(0, 200)}`);
        dumpErr(r.status, txt);
        {
          const err = upstreamErrorBody(r.status, txt, parsedBody?.model, upstream);
          if (!res.headersSent) res.writeHead(err.status, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify(err.body));
        }
      }
      await sendOk(r);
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
  console.log(`[zhanlu-proxy] 渠道=${ctx.channel}  账号类型=${ctx.accountType}  凭据模式=${ctx.authMode}  清单=${ctx.modelsPath}`);
  if (ctx.authMode === "dpop") {
    console.log(`[zhanlu-proxy] DPoP 通道：鉴权基址=${ctx.dpop?.authBase}  网关 id=${ctx.dpop?.gatewayId}  设备密钥=EC P-256`);
    console.log("[zhanlu-proxy] token 首次请求时换，之后按 120 秒提前量自动续期");
  } else if (ctx.needsKeyProvision) {
    console.log("[zhanlu-proxy] ecloud 的 sk- 密钥还没申请，首个请求会自动申请（约 1 秒）");
  } else {
    console.log(`[zhanlu-proxy] 明文 key=${ctx.apiKey.slice(0, 6)}…${ctx.apiKey.slice(-2)}（仅在本机内存，密钥缓存文件在凭证目录）`);
  }
  if (ctx.allowedModels.length) console.log(`[zhanlu-proxy] 授权模型=${ctx.allowedModels.join(", ")}（其余模型上游会 403）`);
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
