# 更新日志

本项目的所有重要变更都记录在此文件。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

---

## [Unreleased]

暂无。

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
