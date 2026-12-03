# 贡献指南

感谢关注。这个项目很小，规则也简单——但有几条是硬的，先看「不接受的改动」。

---

## 项目边界

本项目是**本地协议转换工具**，职责只有一个：把湛卢客户端已登录账号的模型，
转成本机 OpenAI 兼容接口供其它客户端调用。

**不做、也不接受**以下方向：

- 破解登录、伪造设备指纹、绕过鉴权
- 绕过会员、额度、频率限制
- 抓包逆向、对抗上游的风控或检测
- 收集、回传使用者数据
- 把代理做成对外服务（本项目定位是 `127.0.0.1` 本机自用）

涉及以上任一条的 PR / issue 会被直接关闭，不讨论。

---

## 报告问题

仓库已公开，请直接提 [Issue](https://github.com/MeloFang/zhanlu-openai-proxy/issues)。

**例外**：若涉及凭据泄露、可利用的安全缺陷，或你的报告里不得不包含真实域名与 key，
**不要开公开 Issue**，请私下联系作者（GitHub: [@MeloFang](https://github.com/MeloFang)）。

提问题时请附上：

1. **必附**代理启动时的控制台输出（含 `账号=`、`本地 OpenAI 口=` 那几行）
2. **必附** `curl -s http://127.0.0.1:8788/health` 的返回
3. 出问题的请求（**记得把 key 换成 `sk-xxx`**），以及上游返回的完整错误体
4. Node 版本（`node --version`）、Windows 版本
5. 用的是哪个账号（`lingji` / `ecloud`）、单实例还是多实例

**不要**贴 `auth_zhanlu.json` 或 `.zhanlu-auth.key` 的内容，也别说「所有模型都不行」——
请指明具体模型名，这个池子里多模态和纯文本模型的行为不一样。

---

## 改动代码前必读

### 硬性约束

| 约束 | 原因 |
|---|---|
| **零运行时依赖** | 不许加 `dependencies`。只用 Node 18 内置模块（`http` / `crypto` / `fs` / `os` / `path`）。引第三方包会破坏「clone 下来就能跑」 |
| **单文件主程序** | 核心逻辑保持在 `index.mjs`。不要拆成多文件模块 |
| **不写构建步骤** | 没有 webpack / tsc / rollup。改完直接 `node index.mjs` 就能跑 |
| **默认只监听 `127.0.0.1`** | 不要改成 `0.0.0.0`，也不要默认放开公网 |
| **日志不落明文 key** | 任何新增日志只能打掩码（`sk-abc…yz`） |

### 代码风格

- 2 空格缩进，双引号，语句结尾带分号
- 中文注释，解释「为什么」而不是「做了什么」
- 错误信息要能让人自己动手排查：说清现象 + 给出下一步，别只说 `failed`
- 改完跑一遍 `npm run check`（即 `node --check index.mjs`）

### 提交信息

一句话说清改了什么、为什么。中文可以，不必凑前缀格式。

```
修复 400：数组 content 触发 messages结构 错误时自动拍平重试
README：补充 WorkBuddy 平铺列表下的前缀用法
```

---

## 自测清单

改动核心逻辑后，至少过一遍：

```bash
# 1. 语法
npm run check

# 2. 帮助信息正常显示
node index.mjs --help

# 3. 能读到账号（需先装湛卢并登录）
node index.mjs --accounts

# 4. 起服务后三个接口都通
curl -s http://127.0.0.1:8788/health
curl -s http://127.0.0.1:8788/v1/models
curl -s http://127.0.0.1:8788/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"moma/deepseek-v4.1-flash","messages":[{"role":"user","content":"你好"}]}'
```

涉及 content 格式的改动，**必须两个方向都测**：

- 数组 content → 多模态模型（应一次成功，不触发重试）
- 数组 content → 纯文本模型（应先 400，再自动重试成功，日志出现 `拍平 content 重试`）
- 字符串 content → 两类模型（都应正常）

涉及 Windows 脚本的改动，注意换行符：`.cmd` / `.ps1` 必须是 CRLF（`.gitattributes` 已锁），
`.ps1` 带 UTF-8 BOM，`.cmd` 不要 BOM。

---

## 许可

提交的代码视为同意以 [MIT](LICENSE) 许可发布。
