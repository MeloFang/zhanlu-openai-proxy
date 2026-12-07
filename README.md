# zhanlu-openai-proxy

把**湛卢（Zhanlu）**客户端登录态里的模型，反代成**本机 OpenAI 兼容接口**，让 DSH、WorkBuddy、opencode、Cherry Studio、ChatBox、自研 Agent 等任意客户端都能像调用 `/v1/chat/completions` 一样使用它。

零依赖，单个 `.mjs` 文件，纯 Node ≥ 18，不需要 `npm install`。

> ### 使用前必读
>
> **这不是一个可以随便部署的工具。请确认你能接受以下三点再往下看：**
>
> 1. **不绕过任何鉴权。** 本项目只读取你本机已登录账号的凭据并转发请求，不破解登录、不伪造设备指纹、不绕过会员或额度限制。它只能用于**你自己拥有合法使用权**的账号。
> 2. **可能违反上游服务条款。** 上游接口并未公开提供，用它接入第三方客户端存在被限速、封禁的风险，**后果由使用者自行承担**，作者不承担任何责任。
> 3. **凭据即密钥。** `auth_zhanlu.json` 与 `.zhanlu-auth.key` 能还原出明文 API key。不要提交到仓库、不要截图外发、不要放进云同步目录。
>
> 继续使用即表示你已阅读并同意 [DISCLAIMER.md](DISCLAIMER.md) 的全部条款。
> 详细说明见 [风险提示](#风险提示) 与 [免责协议](#免责协议)。

---

## 使用须知（请先读）

- 本项目是**本地协议转换工具**，仅可用于**你自己拥有合法使用权的账号**；
- **不含任何绕过鉴权的能力**：不破解登录、不伪造设备指纹、不绕过会员或额度限制；
- 凭据只存在你本机（湛卢自己写的 `auth_zhanlu.json`），本代理**只在内存里解密**，日志只打印掩码（`sk-abc…yz`），不落盘、不外传；
- 不收集、不回传任何使用者数据；与上游服务提供方**无任何关联**，未获其授权或认可；
- 上游接口未公开提供，使用**可能违反其服务条款**，账号限速、封禁等后果由使用者自行承担；
- 按“现状”提供，无担保、不提供技术支持；权利人提出异议时作者会立即停止分发。

完整条款见 [DISCLAIMER.md](DISCLAIMER.md)；要点摘要见下文 [风险提示](#风险提示) 与 [免责协议](#免责协议)。

---

## 原理

```
客户端(DSH/WorkBuddy/ChatBox…)
        │  OpenAI 协议  /v1/chat/completions
        ▼
   本代理 127.0.0.1:8788
        │  把解密出的明文 key 放进 Authorization: Bearer
        ▼
  上游 aigateway（本身就是 OpenAI 兼容）
```

1. 读湛卢存在本机的登录态 `~/.local/share/zhanlu/auth_zhanlu.json`
2. 用同目录的 `.zhanlu-auth.key`（32 字节主密钥）做 **AES-256-GCM** 解密，还原出上游凭据与上游地址
3. 请求透传到该账号的 `modelBaseUrl`（只剥 `MODEL_PREFIX`、必要时降级 content 格式，其余不动）

整个流程和湛卢客户端自己发请求的方式一致，只是把“客户端”换成了任何支持 OpenAI 协议的程序。

### 凭据有两层加密，且会随客户端版本变化

这是本项目最容易因为客户端升级而失效的地方。当前（湛卢 2026-12 版）的结构：

| 字段 | cipherVersion | 解密参数 | AAD | 解出什么 |
|---|---|---|---|---|
| `accounts.<名>.key` | `zhanlu-auth-v1` | `metadata.iv` / `metadata.tag` | 无 | 上游凭据（API key 或会话标记） |
| `metadata.profileCipher` | `zhanlu-credential-v1` | **自带** `iv` / `tag`（与 metadata 那组无关） | **`zhanlu-profile-v2`** | 账号档案：`modelBaseUrl`、`userName`、`lingjiAccessToken` 等 |

两个坑：

- `profileCipher` 是一个 **JSON 字符串**而不是裸密文，要先 `JSON.parse` 再取它自己的 `data` / `iv` / `tag`；
- 解它**必须** `setAAD("zhanlu-profile-v2")`，否则 GCM 校验失败，报 `Unsupported state or unable to authenticate data`。

更早的版本把 `modelBaseUrl`、`userName` 等直接明文放在 `metadata` 里，代码对此保留兼容（`profile` 解不出时回落到 `metadata`）。

### 两种账号形态

| `accounts.<名>.type` | 含义 | 拿什么当 `Authorization: Bearer` |
|---|---|---|
| `api` | 传统 API key 模式（公网 `ecloud` 仍走这条） | `key` 解密出的明文 key |
| `zhanlu_session` | 会话模式（内网 `lingji` 已切换） | `profile.lingjiAccessToken`（moss JWT，有 `exp`） |

湛卢客户端已废弃「个人 API key」（其配置项 `idePersonalKeyBaseUrl` 标注为 `Retired`），内网账号因此整体转向会话模式。会话 token 有效期通常只有数小时，过期后需在湛卢客户端重新登录，代理会在 `/health` 里报 `tokenExpired: true`。

> 若某账号 `key` 解出来是 `reauthentication-required`，说明该账号在湛卢里已掉登录，必须重新登录，代理无法代劳。

### 初始化失败不会让端口消失

早期版本一旦解不出 `modelBaseUrl` 就 `exit(1)`，结果是：计划任务反复重启、端口始终不监听，而客户端只看到「连接失败」，毫无线索。

现在改为**照常监听**：

- `/health` 返回 **503** 并带上具体原因与 `hint`；
- 其余接口返回 503 + `代理未就绪：<原因>`；
- 排查用 `node index.mjs --diag`，它逐账号打印凭据形态、能否转发、token 到期时间。

---

## content 格式自适应（为什么会“时不时 400”）

同一个网关后面的模型**对 `messages[].content` 的形状要求不一致**，这是本项目最容易踩的坑：

| 模型类型 | 例子 | 接受的 content |
|---|---|---|
| 多模态 | `moma/deepseek-v4.1-flash`、`moma/deepseek-latest-flash`、`moma/glm-5.3-flash`、`moma/qwen3.6-35b-a3b` | 必须是数组（要放 `image_url`），字符串也吃 |
| 纯文本 | `moma/glm-5.3`、`moma/deepseek-v4-flash`、`moma/minimax-2.7` | **只认字符串**，任何数组段都报 400 |

客户端（DSH、WorkBuddy 等）通常统一发标准数组格式，于是抽到纯文本模型时就会随机报：

```json
{"message":"上游返回 400","detail":"{\"error\":{\"message\":\"请求消息格式错误，请检查messages结构\"}}"}
```

所以代理做了**两段式转发**，不需要客户端区分模型：

1. **第一次**：原样发。多模态模型直接拿到数组（含图片），一切正常。
2. **仅当**上游回 `400` 且响应体含 `messages结构` 时，把 `messages` 里所有数组 content 拍平成字符串，**自动重发一次**。纯文本模型由此透明降级。

判定条件是错误文本本身，不靠模型名猜——模型清单变了也不会误判。走重试时日志会打一行：

```
[zhanlu-proxy] 400 messages结构 -> 拍平 content 重试 @ moma/glm-5.3
```

**代价**：纯文本模型那一路会多一次往返，且图片内容在拍平时被丢弃（纯文本模型本来也看不了图）。要保住图片，就用多模态模型；需要看图却又必须用纯文本模型时，请客户端自己做图片转文字。

---

## 快速开始

```bash
# 1) 确认 Node 18+
node --version

# 2) 看看登录态里有哪些账号
node index.mjs --accounts

# 2.5) 出问题时先跑这个：凭据形态、能否转发、token 还剩多久
node index.mjs --diag

# 3) 启动（默认账号 lingji、端口 8788）
node index.mjs

# 4) 验证
curl -s http://127.0.0.1:8788/health
curl -s http://127.0.0.1:8788/v1/models
```

### 最简调用

```bash
curl -s http://127.0.0.1:8788/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"moma/deepseek-v4.1-flash","messages":[{"role":"user","content":"你好"}]}'
```

### Windows 上运行

```bat
:: 双击或命令行
start.cmd                          :: 默认 lingji / 8788
start.cmd ecloud 8789              :: 换账号和端口
start.cmd status                   :: 看端口是不是活着
start.cmd stop                     :: 停掉 Node 进程
```

```powershell
powershell -ExecutionPolicy Bypass -File start.ps1
powershell -ExecutionPolicy Bypass -File start.ps1 -Account ecloud -Port 8789 -ModelPrefix ecloud
```

---

## 后台常驻：关掉终端也不掉

前台跑着，一关终端就没了——这是最容易踩的坑。`install-task.ps1` 用 Windows 计划任务解决：

```powershell
# 需要管理员权限
powershell -ExecutionPolicy Bypass -File install-task.ps1
powershell -ExecutionPolicy Bypass -File install-task.ps1 -Account ecloud -Port 8789 -ModelPrefix ecloud
```

它做的事：

| 手段 | 作用 |
|---|---|
| `LogonType = S4U` | 任务跑在 **session 0（系统会话）**，不挂在你的终端会话下，关掉 PowerShell / CMD / Windows Terminal 都不影响 |
| 外层 `watchdog-<账号>.cmd` 死循环 | 进程崩了、被杀了，3 秒后自动拉起 |
| `ExecutionTimeLimit = 0` | 不设时限。**Windows 计划任务默认 72 小时到期会杀掉任务**，必须显式关掉 |
| `MultipleInstances = IgnoreNew` | 不会因为重复触发而叠出多个实例抢端口 |
| `Hidden` | 不弹黑框 |

卸载：`install-task.ps1 -Account ecloud -Uninstall`

> 验证是否真的脱离了终端：`Get-ScheduledTask -TaskName zhanlu-proxy | Select State`，再到任务管理器看 `node.exe` 的**会话 ID 是否为 0**。

---

## 多实例：内网账号 + 公网账号各一个

同一台机器可以同时跑多个账号，互不干扰：

```powershell
# 内网（零信任接入时可用）
install-task.ps1 -Account lingji -Port 8788 -Name zhanlu-proxy

# 公网（普通互联网即可）
install-task.ps1 -Account ecloud -Port 8789 -Name zhanlu-proxy-ecloud -ModelPrefix ecloud
```

**为什么要 `-ModelPrefix`**：两个账号暴露的是同一批模型名（如 `moma/glm-5.3`）。若客户端把模型平铺在一个列表里，同名会互相覆盖。加上前缀后，公网实例对外显示为 `ecloud/moma/glm-5.3`，转发时自动剥回 `moma/glm-5.3`，两个实例就能在同一个客户端里并存。

`/health` 会告诉你当前实例用的是什么前缀：

```json
{"ok":true,"account":"ecloud","modelPrefix":"ecloud","proxyAuth":"loopback-free","uptimeSec":42}
```

---

## 客户端配置

| 字段 | 值 |
|---|---|
| Base URL | `http://127.0.0.1:8788/v1` |
| API Key | 任意值（默认本机回环免校验） |
| 模型 | `moma/auto`、`moma/deepseek-v4.1-flash`、`moma/glm-5.3` 等，以 `/v1/models` 返回为准 |

**DSH**（`~/.dsh/profiles/desktop/cordis.patch.yml`）：

```yaml
- id: llm-pi-ai
  config:
    providers:
      zhanlu:
        displayName: ZMCC-lingji
        apiKeyEnv: ZHANLU_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:8788/v1
        models:
          - id: moma/glm-5.3
            name: moma/glm-5.3
```

**WorkBuddy**（`~/.workbuddy/models.json`，数组里追加）：

```json
{
  "id": "ecloud/moma/deepseek-v4.1-flash",
  "name": "移动 DeepSeek-V4.1-Flash（公网）",
  "vendor": "Custom",
  "url": "http://127.0.0.1:8789/v1",
  "apiKey": "zhanlu",
  "supportsToolCall": true,
  "supportsImages": false,
  "supportsReasoning": true,
  "useCustomProtocol": false
}
```

> WorkBuddy 的模型列表是**平铺**的，没有 provider 分组。两个实例用同一个模型名（如 `moma/glm-5.3`）会互相覆盖，所以这里的 `id` 必须带前缀。注意 `id` 是发给上游的模型名，前缀必须与实例的 `MODEL_PREFIX` 一致，代理会在转发前剥掉。

---

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `ACCOUNT` | `lingji` | 用哪个账号的凭证，见 `--accounts` |
| `PORT` / `HOST` | `8788` / `127.0.0.1` | 本地监听地址 |
| `MODEL_PREFIX` | 空 | 模型名命名空间，多实例并存时用于区分 |
| `PROXY_API_KEY` | 空 | 设置后本端口要求 `Authorization: Bearer <key>`；留空则本机回环免校验 |
| `MODEL_FALLBACK` | 内置 9 个 `moma/*` | 上游 `/models` 不可用时的兜底清单，逗号分隔；设空串则完全依赖上游 |
| `ZHANLU_AUTH_DIR` | `~/.local/share/zhanlu` | 凭证目录 |
| `UPSTREAM_PATH` | `/chat/completions` | 上游对话路径 |
| `UPSTREAM_MODELS` | `/models` | 上游模型清单路径 |

---

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查：账号、上游地址、key 掩码、前缀、运行时长 |
| GET | `/v1/models` | 模型清单（优先上游实时列表，失败回退内置清单） |
| POST | `/v1/chat/completions` | 对话，支持 SSE 流式（字节级原样透传） |

---

## 常见问题

**`listen EADDRINUSE: address already in use 127.0.0.1:8788`**
旧实例还在跑。`start.cmd stop`，或结束占用端口的 node 进程。注意看门狗会自动重启，所以要么先把计划任务停掉，要么直接改端口。

**`fetch failed ... ENOTFOUND <内网域名>`**
内网账号的网关域名只能在业务网内解析。断开零信任/VPN 后这是**预期行为**：内网账号自动失效，公网账号（另一个实例）仍然可用。

**`上游返回 400`，detail 里是 `请检查messages结构`**
目标模型是纯文本模型，不吃数组 content。代理已内置自动拍平重试（见上文「content 格式自适应」），正常情况下你**不该看到**这个错误。若仍出现，说明拍平后依然不合规（例如某条 `content` 里只有图片没有文字，拍平后会变成空字符串），检查请求里是否存在空内容的消息。

**`上游返回 403` 或 `/models` 拿不到清单**
部分内网网关不开放 `/models`，只开放对话接口。代理会自动回退到 `MODEL_FALLBACK` 内置清单，不影响对话。

**`上游返回 401`**
凭据失效了。先用 `node index.mjs --diag` 看是哪种情况：

- 显示「凭据到期（已过期）」→ 会话 token 过期，到湛卢客户端重新登录该账号，然后重启本代理（凭据是启动时读的）；
- 显示「凭据已失效（上游标记 `reauthentication-required`）」→ 该账号在湛卢里掉登录了，必须重新登录，代理无法代劳。

**`/health` 返回 503，提示「解不出 modelBaseUrl」或「profileCipher 解密失败」**
湛卢客户端升级改变了凭据加密格式。先跑 `--diag` 确认现象，再看「凭据有两层加密」一节——多半是新增了一层或改了 AAD。这种情况需要改代理代码，属已知的兼容性风险。

**`/health` 正常，但所有请求卡住十秒后报 Connect Timeout**
上游网关连不上。内网账号（`lingji`）的域名只能在业务网/零信任接入后解析和访问；公网账号走另一个实例。

**客户端报连接失败，但 `/health` 是好的**
多半是 `localhost` 被解析成 IPv6 `::1`，而服务只监听了 IPv4。本代理已同时监听 `127.0.0.1` 与 `::1`，如果仍失败，客户端里直接写 `127.0.0.1` 而不要写 `localhost`。

**任务显示 Running，但端口没监听**
看 `run-<账号>.log`。常见原因是账号名写错、node 不在任务环境的 PATH 里（`install-task.ps1` 已把 node 绝对路径写进看门狗脚本）。

---

## 安全

- `auth_zhanlu.json` 与 `.zhanlu-auth.key` **不要提交到仓库**（它们在用户目录，不在本项目里）；
- 明文 key 只在进程内存中，日志只有掩码；
- 默认只监听 `127.0.0.1`。**不要把端口暴露到公网**，也不要把监听地址改成 `0.0.0.0` 后开放防火墙；
- 需要局域网共享时，务必设 `PROXY_API_KEY`。

> 以上是操作层面的建议；这些风险的成因与后果见 [风险提示](#风险提示)。

---

## 目录结构

```
index.mjs              主程序（单文件，零依赖）
start.cmd              Windows 前台启动 / stop / status
start.ps1              PowerShell 前台启动
watchdog.cmd           看门狗（死循环重启）
install-task.ps1       注册开机自启的常驻计划任务（S4U）
package.json           元信息与脚本（npm start / accounts / check）
README.md              本文件
CHANGELOG.md           更新日志
CONTRIBUTING.md        贡献指南（含零依赖约束与自测清单）
DISCLAIMER.md          免责声明（完整条款）
LICENSE                MIT
.editorconfig          编辑器缩进与换行符约定
.gitattributes         换行符策略（.cmd/.ps1 锁 CRLF）
.gitignore             排除日志与凭据
```

> 运行时会额外生成 `run-<账号>.log`、`watchdog-<账号>.cmd`，均已被 `.gitignore` 排除。

## 风险提示

下面每一条都是真实存在的风险，不是免责套话。动手前请逐条确认你能接受。

### 1. 账号可能被限速或封禁

上游并未公开提供 API，第三方客户端接入产生的流量特征与官方客户端不同。一旦触发风控，
可能表现为响应变慢、额度异常、甚至账号被停用。**用哪个账号跑，风险就落在哪个账号上。**
建议先用公网实例（`ecloud`）做试验，内网账号只在自己的工位上用。

### 2. 可能违反上游服务条款

本项目未获上游服务方授权或认可。是否构成违约由该服务条款本身界定，作者无法替你判断，
也不提供任何担保。

### 3. 凭据泄露风险

`auth_zhanlu.json` 是加密后的登录态，`.zhanlu-auth.key` 是解密密钥，两者合起来能还原明文
API key——**等同于把账号借给别人用**。

- 不要把这两个文件提交到 git、贴进 issue、放进网盘或云同步目录；
- 本项目 `.gitignore` 已排除它们，但这只防误提交，防不住手动复制；
- 怀疑泄露时，到湛卢客户端重新登录（会换新凭据），再重启本代理。

### 4. 网络暴露风险

默认监听 `127.0.0.1`，只有本机进程能访问。**一旦改成 `0.0.0.0`，任何能连到这台机器的人
都能无偿使用你的额度。** 确需局域网共享时，必须同时设置 `PROXY_API_KEY`，并确认所在网络的
准入策略。

### 5. 数据外发风险

对话内容会完整发往上游网关，与使用官方客户端时一致。代理本身不记录请求体，但上游会记录。
**不要通过本代理发送涉密、含个人信息或其它不宜外发的内容。**

### 6. 单位合规风险

在公司网络内运行本工具前，请确认符合本单位的信息安全与网络管理规定。
**不要把公司内网模型转供给外部人员或用于非工作用途**——这类行为通常有明确的内部处分依据。

### 7. 稳定性风险

按「现状」提供，不保证可用性。上游接口随时可能变更（路径、鉴权方式、模型清单），
本项目不承诺跟进。关键业务不要依赖它。

---

## 免责协议

使用本项目即表示你已阅读、理解并同意以下全部内容：

1. **自担风险。** 本项目按「现状」（AS IS）提供，不附带任何明示或默示的担保，包括但不限于
   适销性、特定用途适用性和不侵权担保。
2. **责任限制。** 在适用法律允许的最大范围内，作者不对因使用或无法使用本项目而产生的任何
   直接、间接、附带、特殊或后果性损失承担责任，包括但不限于数据丢失、账号封禁、服务中断、
   利润损失。
3. **合法使用义务。** 你承诺仅在拥有合法使用权的账号上使用本项目，并自行确保使用行为符合
   上游服务条款及所在地法律法规。
4. **无关联声明。** 本项目为独立开发，与上游服务提供方及其关联公司无任何隶属、合作、授权
   或认可关系。
5. **无技术支持义务。** 作者不承诺提供技术支持、问题修复或版本更新。
6. **凭据安全自负。** 你应自行保管 `auth_zhanlu.json` 与 `.zhanlu-auth.key`，因凭据泄露造成
   的损失由你自行承担。
7. **合规责任自负。** 在所在单位网络或设备上使用本项目，应自行确认并遵守该单位的管理规定。
8. **停止分发。** 若任何权利人认为本项目侵犯其权益，可联系作者，作者将立即停止分发并删除
   相关代码。
9. **条款变更。** 作者保留随时修改本免责协议的权利，修改后的条款自发布起生效。

以上为要点摘要。**完整条款以 [DISCLAIMER.md](DISCLAIMER.md) 为准**；两者不一致时，以
`DISCLAIMER.md` 为准。

---

## 许可

[MIT](LICENSE)。使用前请先读 [DISCLAIMER.md](DISCLAIMER.md)。
