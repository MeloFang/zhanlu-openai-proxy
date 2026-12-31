# 更新日志

本项目的所有重要变更都记录在此文件。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

---

## [Unreleased]

### 新增

- **`/v1/responses` 适配层（`responses.mjs`）**：给只认 Responses API 的客户端（Codex / ChatGPT 桌面版）用。
  请求翻成 chat/completions 发给上游，回包翻回 Responses 事件流（`response.created` / `output_text.delta` /
  `function_call_arguments.delta` / `output_item.done` / `response.completed`），支持文本、图片、
  function 工具调用与多轮 `function_call_output`；namespace 工具组、`web_search`、`previous_response_id`、
  `reasoning_content` 不回传。用 codex CLI 0.180 实测通过（`glm-5.3`、`deepseek-latest-flash`，含工具往返）。
- **`ZHANLU_DUMP_DIR` 调试存档**：设置后把每个请求体存成 `<时间戳>__<模型>.req.json`，
  上游错误响应存成同时间戳的 `.err<状态码>.txt`，用于排查上游「内容安全审核」到底拒了什么。
  不设则完全不落盘；请求体含完整对话内容，`.gitignore` 已忽略 `dumps/`。
- **企业根证书自动探测**：湛卢安装位置可选盘（实测有装在 `E:\Zhanlu`），不再只认 `C:\Program Files`。
  启动时按 `ZHANLU_CA_BUNDLE` → Program Files → 各盘符根目录 查找，日志打印实际使用的文件。

### 变更

- **内网 `lingji` 也改走 DPoP 设备签名**：两个渠道的网关都不再接受会话 JWT / 会话 id。
  只要凭据里有 `cloudSession` 且有 `refreshToken`，`lingji` 与 `ecloud` 都走同一条 DPoP 链；
  `lingjiAccessToken` 仅作旧网关兜底。
- `lingji` **没有降级凭据**：DPoP 换不到 token 直接把原因抛给客户端（503 + `keyError`），不再假装可用；
  只有 `ecloud` 才降级到遗留 IDE 密钥。`refreshToken` 失效的提示改为带账号名，不再写死 ecloud。

### 修复

- **400 响应体被读两次**：以前先 `text()` 判「messages结构」，没命中时又 `text()` 一次，
  报 `Body is unusable: Body has already been read`，把上游真实的 400 原因吞成 502。现改为只读一次并复用。
- `ZHANLU_DUMP_DIR` 下错误存档与请求存档时间戳不一致（配对不上），改为共用同一时间戳；
  DPoP / IDE 密钥的 401 分支也补上错误存档。
- DPoP 成功换到 token 后清空遗留的 `keyError`，`/health` 不再一直显示旧错误。
- 删除 `route()` 里重复的一条 `/chat/completions` 判断。

### 文档

- **状态公告更新为 2026-12-31**：`ecloud` 重新登录后恢复，DPoP 正常，`glm-5.3`、`deepseek-latest-flash`、
  `kimi-k3.1-pro` 实测可用，代理凭据热重载无需重启；补充 12-31 登录前 DPoP `fetch failed` 降级后
  只剩单模型、报 `403 team_model_access_denied` 的记录。
- 新增 `run-restart-task.cmd`：双击自动提权（UAC）执行 `restart-task-elevated.ps1` 重启常驻任务（默认 8789），
  结束后打印任务日志并用 `POST /v1/responses` 返回码判断新代码是否已加载。不含个人绝对路径：
  `PS1` / `LOG` 默认按脚本同目录 `%~dp0` 找，`PORT` 默认 8789，都在文件顶部可改。
- 原 2026-12-29 公告：`ecloud` 重新登录后实测恢复（DPoP `/v1/models` 6 个模型，
  `glm-5.3` 非流式、`deepseek-v4.1-flash` 流式均正常，refreshToken 回写正常）；
  「已知限制」保留 12-13 的受限出口记录备查。

---

## [1.1.0] - 2026-12-07

适配湛卢客户端 2026-12 版凭据格式变更。上一个版本在此更新后会直接不可用。

### 新增

- **`metadata.profileCipher` 解密**：客户端把原先明文放在 `metadata` 里的账号信息（`modelBaseUrl`、
  `userName`、`organization`、`lingjiAccessToken` 等）整体加密进该字段。
  它是 JSON 字符串包裹的 `{cipherVersion:"zhanlu-credential-v1", iv, tag, data}`，
  自带 iv/tag，且解密必须 `setAAD("zhanlu-profile-v2")`。旧格式仍兼容（解不出时回落 `metadata`）。
- **会话模式账号（`type=zhanlu_session`）**：`key` 只是会话 id，改取 `profile.lingjiAccessToken`
  （moss JWT）作为 Bearer。客户端已废弃个人 API key（配置项 `idePersonalKeyBaseUrl` 标 Retired），
  内网 lingji 由此转向会话模式。
- **`--diag` 命令**：逐账号打印 `type`、metadata/profile 字段、`modelBaseUrl`、凭据模式、
  掩码、token 到期时间与可用性结论。
- `/health` 扩充：`accountType`、`authMode`、`tokenExpiresInSec`、`tokenExpired`。

### 修复

- **初始化失败导致端口彻底不监听**：旧逻辑解不出 `modelBaseUrl` 就 `exit(1)`，配合看门狗形成
  「每 3 秒重启、日志刷屏、端口永远没有、客户端只看到连接失败」的死循环。
  现在照常监听：`/health` 返回 503 并给出具体原因，其余接口返回 503 + `代理未就绪：<原因>`。
- **上游不可达时 `/v1/models` 挂死**：`fetch` 默认无超时，客户端一进来就卡住。
  已加 5 秒超时 + 60 秒结果缓存（含兜底清单），首次最多等 5 秒，之后秒回。
- 账号 `key` 解出 `reauthentication-required` 时给出明确提示，而不是当成 key 直接发上游。

### 变更

- `--accounts` 改为从解密后的 profile 读用户名/组织/上游地址，并标注账号形态（`session` / `api`）。
- 主密钥读取抽成 `masterKey()`，`decodeKey` / `decodeProfile` 共用。

### 已知限制

- **`lingjiAccessToken` 能否直接被 aigateway 接受尚未验证**：需要业务网/零信任环境实测。
  若返回 401，说明上游要求用会话 id 换取网关 token，还需再补一步交换流程。
- 会话 token 有效期通常数小时（`exp` 可从 JWT 读出），**过期后不会自动刷新**，
  需在湛卢客户端重新登录。`lingjiRefreshToken` 已在 profile 里，但刷新接口未实现。
- 公网 `ecloud` 账号若 `key` 解出 `reauthentication-required`，必须在客户端重新登录。

---

## [1.0.0] - 2026-12-03

首个稳定版本。核心能力（反代、常驻、多实例）与各客户端配置均已可用。

### 新增

- **content 格式自适应**：同一网关后的模型对 `messages[].content` 形状要求不一致
  （多模态吃数组、纯文本只认字符串）。代理改为两段式转发——首次原样发，
  仅当上游返回 `400` 且错误文本含 `messages结构` 时，把数组 content 拍平成字符串重发一次。
  客户端无需区分模型。
- `.gitattributes`：`.cmd` / `.ps1` 用 `-text` 锁定 CRLF 真实入库，
  避免从 GitHub 下载 zip 后在 cmd.exe 里解析 `goto` / `if` 块出错。
- `.editorconfig`：统一编辑器缩进与换行符。
- `package.json`：声明 Node ≥ 18、入口与脚本（`npm start` / `npm run accounts` / `npm run check`），
  标 `private: true` 防止误发布到 npm。
- `CHANGELOG.md`（本文件）、`CONTRIBUTING.md`。
- README 新增「content 格式自适应」「风险提示」「免责协议」章节，
  并在文件开头加入醒目警告块。

### 修复

- **间歇性 `上游返回 400`**：客户端统一发标准 OpenAI 数组格式，抽到纯文本模型
  （`moma/glm-5.3`、`moma/deepseek-v4-flash`、`moma/minimax-2.7`）时被上游拒绝。
  已由上述两段式转发解决，判定依据是错误文本而非模型名，模型清单变动不会误判。

### 变更

- README「原理」措辞由「请求原样透传」修正为「透传 + 剥 `MODEL_PREFIX` + 按需降级 content」，
  与实际行为一致。
- 四个 Windows 脚本统一为 CRLF；`.ps1` 保留 UTF-8 BOM（PowerShell 5.1 正确解析中文所必需），
  `.cmd` 保持无 BOM。

### 已知限制

- 拍平重试时图片内容会被丢弃（纯文本模型本就不支持图片）。
  需要看图请改用多模态模型（`moma/deepseek-latest-flash`、`moma/glm-5.3-flash`、
  `moma/qwen3.6-35b-a3b`、`moma/deepseek-v4.1-flash`）。
- 若某条消息的 content 只有图片没有文字，拍平后会变成空字符串，上游可能仍报 400。
- 内网账号的网关域名仅在业务网内可解析，断网后该实例按设计返回 502。

---

## [0.1.0] - 2026-12-02

内部开发版，未对外发布。一日内完成从零到可用的迭代。

### 新增

- 读取湛卢客户端登录态 `auth_zhanlu.json`，用同目录 `.zhanlu-auth.key`
  做 AES-256-GCM 解密（`cipherVersion=zhanlu-auth-v1`），还原明文 API key。
- 本机 OpenAI 兼容接口：`GET /health`、`GET /v1/models`、`POST /v1/chat/completions`，
  支持 SSE 流式（字节级透传，保留分帧）。
- IPv4 + IPv6 双栈监听，避免客户端把 `localhost` 解析为 `::1` 时连不上。
- `MODEL_PREFIX` 命名空间：多实例并跑时消除模型 id 冲突。
- `MODEL_FALLBACK`：上游 `/models` 不可用时回退内置 9 个 `moma/*` 清单。
- Windows 常驻方案：`install-task.ps1` 以 `LogonType=S4U` 注册计划任务，
  跑在 session 0，关终端不掉；外层 `watchdog.cmd` 死循环重启；
  `ExecutionTimeLimit=0` 规避计划任务默认 72 小时超时。
- `start.cmd` / `start.ps1`：前台启动、`stop`、`status`。
- `README.md`、`DISCLAIMER.md`、`LICENSE`（MIT）。

### 变更

- content 规范化策略在实测中反复调整，最终定为「纯透传，不加工」：
  先按形状路由（有 `image_url` 才保留数组），回归后改无条件拼接，
  又退回纯透传。这条弯路是 1.0.0 引入两段式转发的直接原因——
  单靠请求形状无法判断目标模型类型，只能靠上游的错误反馈。
