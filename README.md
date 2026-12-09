# dsh-meter · 额度仪表

> 在 DeepSeek Harness 输入框下方加一个和上下文圆环同款的小圆环，实时显示当前模型套餐还剩多少额度；点开能看到每一档额度的重置时间。

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![dsh](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--rc.1-4B6EF5)](https://github.com/deepseek-ai/deepseek-harness)

<br>

```
                    22.4K tok · 缓存命中 5%      ◔ 34%      ◔ 99%
                                                  ↑上下文     ↑额度
```

<br>

<img src="./docs/panel.png" width="360" alt="额度面板" />

---

## 为什么

订阅了 coding plan 之后，最常问自己的两句话是「现在还能不能干活」和「什么时候恢复」。这些数字都在各家控制台里，切一次窗口就打断一次心流。

`dsh-meter` 把它挪到输入框下面，和 DSH 自带的上下文占用环并排：

- **收起态**只占一个 14px 圆环 + 百分比，不抢位置
- **展开态**列出每一档额度（滚动 / 周 / 月 / 年）、各自的百分比和重置时间
- 按余额计量的套餐（DeepSeek 官方）没有百分比，收起态直接显示剩余金额，展开态列出充值 / 赠送明细
- 颜色跟随 DSH 主题 token，深浅色主题都自适应

## 支持

| 供应商 | 额度来源 | 需要绑定 |
|---|---|---|
| **MiniMax** | `token_plan/remains` | 否，复用已有 API Key |
| **Kimi** | `coding/v1/usages` | 否，复用已有 API Key |
| **OpenCode Go** | `zen/go/v1/usage` | 否，复用已有 API Key |
| **Command Code** | `v1/billing/credits`（+ `subscriptions` / `usage/summary`） | 否，复用已有 API Key |
| **DeepSeek 账号** | DSH 账号钱包余额（`deepseekAccount.getBalance`） | 否，复用已登录的 DSH 账号 |
| **DeepSeek** | `GET /user/balance` | 否，复用已有 API Key |
| **StepFun** | 控制台 `QueryStepPlanRateLimit` | 是，账号密码登录（纯接口，自动续期）或浏览器登录一次 |
| **小米 MiMo** | 控制台 `mimo.mi.com/api/v1/tokenPlan/usage` | 是，浏览器登录一次（验证码仅首次），profile 记住受信设备 |
| **Sub2API** | 自建网关 `GET {baseURL}/v1/usage` | 否，复用该 provider 自己的 API Key |
| **New API / One API** | 自建网关 `/api/usage/token` 与 `/v1/dashboard/billing/*` | 否，复用该 provider 自己的 API Key |

小米的几个通道都能识别：`xiaomi`、`xiaomi-token-plan-cn`、`xiaomi-token-plan-ams`、`xiaomi-token-plan-sgp`、以及走 OpenCode Go 转发但模型名是 `mimo-*` 的情况。

### Command Code（复用 API Key，无窗口百分比的那部分要注意）

Command Code 的订阅同时按三种方式计量，插件全都读出来：
| 行 | 含义 | 来源 |
|---|---|---|
| **滚动 `5h`** | 5 小时滚动窗口已用百分比 + 重置时刻 | `windowLimits.fiveHour`（`used/cap`，`resetAt` 是**毫秒**时间戳） |
| **周 `7d`** | 每周滚动窗口已用百分比 + 重置时刻 | `windowLimits.weekly` |
| **月 `30d`** | 本月 credits 用量百分比，并同时显示**还剩多少钱**（如 `$44.94 · 52%`） | `credits.monthlyCredits` + `usage/summary.totalCredits` |
| **套餐 `plan`** | 套餐名（Go / GOAT / Pro / Max / Teams Pro） | `billing/subscriptions.planId` |

两个容易踩的坑，插件里都是按实测数据的口径处理：

- `monthlyCredits` 是**本月还剩多少**，不是总额。套餐的真实额度只等于「本账期已花 + 还剩」——官方套餐页写的是「up to」上限，各家账号并不一样（实测一个 GOAT 账号本账期合计 86.19，而不是表里的 70），所以百分比的**分母用实测总和**，只在拿不到 `usage/summary` 时才退回 CLI 内置的套餐表。
- `windowLimits.*.resetAt` 是**毫秒**时间戳（`0` 表示窗口还没开始）。`resetAt` 已经过去说明窗口已经翻篇，服务端只是还没被再次询问，此时按 0% 算而不是按旧的 `used` 报满。

其它口径：  `used` / `cap` 的单位是 credits（≈ 美元用量），不是请求数；`windowLimits.limited === false` 表示这个 key 的套餐根本没有滚动窗口（免费 / 按量），不是窗口用满。

接口前缀 `/v1/*` 是当前 CLI 的写法，`/alpha/*` 是同一个处理器的旧拼写；插件先打 `/v1/*`，只有 404 才回退到 `/alpha/*`。baseURL 指向 `…/provider/v1` 的模型通道会自动收敛到同一个 origin。

#### 怎么认出这个 provider

**Command Code 不在 DSH 自带的 provider 目录里**——`commandcode` 这个 provider 是自己在「设置 → 模型」里加的，id 叫什么完全由自己定（`cc`、`cc-ams`、`my-relay` 都行），所以**不能按名字判断**。插件按下面的顺序认：

1. **`baseURL` 的主机名**（主判据）：`commandcode.ai` 本身或其子域（含 `staging-api.commandcode.ai`），协议可省略。这一条足以覆盖 id 被改成任意名字的情况。
2. **`apiKeyEnv`**：当 `baseURL` 不是任何已知厂商的地址（比如套了一层自建中转）时，credential 名以 `COMMANDCODE` 开头就认作 Command Code。
3. **provider id**：仅当 `baseURL` 为空或无法归到别家时兜底；如果 `baseURL` 明确属于另一家官方厂商（如 `api.openai.com`、`api.deepseek.com`），则**不会**被认成 Command Code。

账单接口的 origin 也据此收敛：只有 `baseURL` 确实是 `commandcode.ai` 时才复用它，套了中转就回到 `https://api.commandcode.ai`；需要自建部署地址时用 `COMMANDCODE_BASE_URL` 覆盖。

<img src="./docs/commandcode-panel.png" width="360" alt="Command Code 额度面板" />

两条 DeepSeek 官方通道都是**按余额计量**（预充值 / 赠送额度），没有「滚动 / 周」这类百分比窗口，所以徽章显示的是剩余金额（如 `¥58.04`）而不是圆环百分比；`DeepSeek 账号` 走 DSH 已登录的账号，`DeepSeek` 走模型设置里的 `DEEPSEEK_API_KEY`。

### 自建网关：Sub2API 与 New API（自动识别 + 下拉框自定义）

插件支持为任意自定义 provider 展示 **Sub2API** 和 **New API / One API** 的额度与余额：

1. **通过 URL 自动识别**：
   - 命名空间或 `baseURL` 含 `sub2api` / `new-api` / `one-api` 等关键字时直接命中；
   - 否则自动探测 `{baseURL}/api/status`、`{baseURL}/v1/usage`、`/api/usage/token/` 与 `/v1/dashboard/billing/subscription`，识别后按 `baseURL` 缓存。
2. **设置页下拉框自定义**：
   - 打开 **设置 → 内置插件 → 额度徽章 → 自建网关（Sub2API / New API）**；
   - 点击 **重新通过 URL 自动识别** 可立即探测所有自定义 provider；
   - 也可以在 **Sub2API** 或 **New API** 卡片的下拉框里手动选择任意 provider 并点 **添加**（保存在 `~/.dsh/dsh-meter/gateways.json`）。
3. 仍然兼容在 `cordis.patch.yml` 里给插件配置 `sub2apiProviders` / `newApiProviders`（按 provider 名或 baseURL 子串匹配）：

```yaml
- id: quota-meter
  name: dsh-meter
  config:
    sub2apiProviders: [openai, d1studio]
    newApiProviders: [myrelay]
```

## 安装

### 从 GitHub 安装

```powershell
dsh plugin --profile desktop add "github:xiufeigo/dsh-meter"
```

装完把 `dsh-meter` 加进 `%USERPROFILE%\.dsh\profiles\desktop\package.json` 的 `dsh.profile.bundles` 数组，然后**完全退出 DSH 再打开**。

### 从本地目录 / 压缩包安装（推荐给不熟悉命令行的朋友）

1. 下载本仓库（`Code → Download ZIP`）或 `npm pack` 出来的 `.tgz`
2. DSH → **设置** → **内置插件** → **添加插件**
3. 粘贴**本地目录路径**或**`.tgz` 路径**，例如：

   ```
   C:\dsh-plugins\dsh-meter
   C:\dsh-plugins\dsh-meter-1.0.0.tgz
   ```

4. 安装 → **完全退出 DSH 再重新打开**（刷新页面不行，插件是启动时装载的）

> DSH 的「添加插件」支持四种来源：npm 包名、Git 仓库地址、本地目录、压缩包。

### 卸载

设置 → 内置插件 → 找到「额度仪表」→ 卸载 → 重启。

## 使用

### API Key 类：开箱即用

MiniMax / Kimi / OpenCode Go / Command Code / DeepSeek 直接复用「设置 → 模型」里已经配好的 API Key，装完就能看到数字。

**DeepSeek 账号**则复用 DSH「设置 → 账号」里已登录的账号：插件通过 DSH 的账号服务读取钱包余额，自己**不接触**账号令牌；没登录时徽章显示 `🔒 未连接`，登录后刷新即可。

### 控制台类：账号密码一次配好，之后静默续期

**StepFun** 和 **小米 MiMo** 的套餐额度只在控制台里。两者都不需要再碰 Edge：

设置页只会出现你确实配置过的控制台套餐：插件从 `/plugins/dsh-meter/providers` 里找有没有这两个通道（baseURL 命中 `api.stepfun.com`、`token-plan-*.xiaomimimo.com`，或 provider id 命中 `stepfun` / `xiaomi-token-plan-*`），两个都没有时「控制台类套餐」整块不显示；provider 临时读不到时按老样子两张都显示，不会把人挡在绑定入口外。

#### StepFun：账号密码 → 纯接口登录（推荐）

1. 切到 StepFun 模型，圆环会变成 `🔒 绑定`，点它（也可以走 设置 → 内置插件 → 额度仪表）
2. 展开「**账号密码登录**」，填账号（手机号 / 邮箱）和密码，点「**保存并登录**」

插件直接调控制台自己的 Passport 接口：`RegisterDevice`（匿名设备）→ `SignInByPassword` → 拿到 `Oasis-Token`。之后徽章会**解出 JWT 的 `exp`，在过期前 2 分钟自动续期**——续期走控制台自己的 `RefreshToken`（1 个请求，不传密码、不注册新设备），只有 refresh token 过期（约一个月一次）时才重新账密登录。整个过程不开浏览器、不弹窗、不连 Edge。密码存在 DSH 凭据库里（和 Cookie 同一个地方），任何接口都不会回传。

#### 小米 MiMo：登录一次，profile 记住设备

1. 点开绑定弹窗，展开「账号密码登录」，填小米账号和密码，点「**保存并登录**」。插件会打开登录窗口并自动填好账号密码（也可以之后再点「浏览器登录并自动绑定」）
2. 小米若把这次登录判成**非本机**（或新设备），会要短信验证码。验证码输入框出现在绑定弹窗里——浏览器窗口开在运行 DeepSeek 的那台机器上，远程使用时不用去找它。插件会替你点一次「获取验证码」
3. 把短信验证码填进弹窗。插件代填到登录页，监听到登录态后自动绑定、自动关窗。若手机没收到短信，多半是登录窗口里还有滑块，得到运行 DeepSeek 的那台机器上滑一下

之后插件的浏览器 profile 就是「受信设备」（jar 里能看到 `passToken` / `deviceId`，有效期约一个月）。控制台 token 过期时，后台保活页会重新落到控制台首页，小米 SSO 看到 `passToken` 就静默发新 token，不要密码、不要验证码。`passToken` 到期或被风控踢掉时，插件才会再弹一次窗口。

#### 自动恢复的顺序（两家通用）

```
① StepFun：RefreshToken 续期 → 账密重登  ─┐
② MiMo：保活页重落到控制台，重走 SSO      ├─ 全部静默，0 弹窗
③ 用本地 profile 重启 headless           ─┘
④ 静默连续失败 3 次 → 才弹一次登录窗口（30 分钟内最多一次，账号密码自动填好）
⑤ Edge 读取 → 只在你手动点按钮时才连
```

每一轮静默失败后按 1 → 2 → 5 → 10 → 30 分钟退避；绑定成功即清零、计数归零。StepFun 配了账号密码后，静默路径就是账密重登本身，不会再启浏览器。徽章在 🔒 态下每 3 分钟轮询一次，但后端退避保证不会每次都触发浏览器或 Edge；从不曾绑定过的套餐不会自动弹窗，点 🔒 手动绑。

可用配置项（`cordis.patch.yml`）：`recoverBackoffMs`（退避时间表，毫秒数组）、`silentFailuresBeforeWindow`（几次静默失败后才弹窗，默认 3）。

#### Edge 读取（仅手动兜底）

如果你更想直接复用日常 Edge 的登录态：在 Edge 地址栏打开 `edge://inspect/#remote-debugging` 开启远程调试，在插件里点「**从 Edge 读取 Cookie**」。Edge 对远程调试是**按连接授权**的，每连一次弹一次窗，所以这个动作永远不会自动触发。

不想用浏览器？绑定弹窗里还有「或者手动粘贴 Cookie · 展开」的兜底路径。

## 显示规则

| 情况 | 表现 |
|---|---|
| 只有一档额度 | 圆环 + 百分比；点开显示重置**日期**，不重复画行 |
| 多档额度 | 圆环显示**刷新周期最短**那档（有滚动就显示滚动） |
| 按余额计量（DeepSeek 官方） | 不画百分比圆环，直接显示剩余金额（`¥58.04`）；点开可看充值 / 赠送明细 |
| 重置在 24 小时内 | `34m后重置` |
| 重置超过 24 小时 | `重置 11-09 08:00` |
| 剩余 ≤ 30% | 琥珀色 |
| 剩余 ≤ 10% | 红色 |

## 工作原理

```
┌──────────────── DSH Host 进程 ────────────────┐        ┌──── 浏览器 ────┐
│  index.js                                     │        │                │
│   ├─ /plugins/dsh-meter/quota      额度查询    │        │  控制台登录页   │
│   ├─ /plugins/dsh-meter/login      拉起/读Edge │◀──CDP──│  (Edge/Chrome) │
│   ├─ /plugins/dsh-meter/providers  网关识别    │  管道/ │                │
│   ├─ /plugins/dsh-meter/gateways   网关绑定    │  WS    └────────────────┘
│   └─ /plugins/dsh-meter/status     诊断        │
└───────────────────────▲───────────────────────┘
                        │ same-origin fetch
┌───────────────────────┴───────────────────────┐
│  client.js（浏览器侧）                          │
│   ├─ conversation.composer.dock  圆环          │
│   └─ settings.plugins.tab        设置页        │
└───────────────────────────────────────────────┘
```

几点实现上的取舍：

- **控制台登录**用 `--remote-debugging-pipe` 起一个自己控制的 Chromium，通过 DevTools 协议
  （NUL 分隔的 JSON-RPC，走 fd 3/4）读它的 Cookie 罐。不占端口、不需要 Playwright/Puppeteer 之类的依赖。
- **StepFun 的 token 很短命**（30 分钟），但它是 JWT，而且控制台的 Passport 接口支持账密登录
  （`RegisterDevice` → `SignInByPassword`）。配了账号密码后，插件解出 `exp`、在到期前主动续期：
  先走控制台自己的 `RefreshToken {}`（带服务端下发的 `Oasis-Token=<access>...<refresh>` 组合 cookie，
  不传密码、不注册新设备），被拒才重新账密登录。额度接口只认这枚组合 cookie，裸的 access JWT 会被判
  "token is illegal"；`oasis-token` 请求头一律不发。
- **MiMo 的 token 靠 SSO 续**：后台保活页停在控制台，token 失效时重新落到控制台首页，小米 SSO 用 profile 里的
  `passToken` 静默换新。保活页每 2 分钟读一次 cookie 罐，即使罐子没变也每 5 分钟向控制台强校验一次——
  服务端作废 token 时本地罐子是不会变的，光看"变没变"会被骗。
- **MiMo 控制台在 2026 年迁到了 `mimo.mi.com`**：旧域名 `platform.xiaomimimo.com` 仍然解析但
  `/api/v1/...` 一律返回 `404 {"code":404,"message":"No static resource platform/api/v1."}`，
  会话绑在旧域名上永远读不到额度。现在登录页、Cookie 域、API host 都收敛到
  `MIMO_CONSOLE_URL` / `MIMO_API_ORIGIN` 两个常量，再搬一次家只改这两行。
  会话 Cookie 也随之变成 `mimo-mi-st_serviceToken`（保留旧名识别，老 profile 不用重登）。
- **Cookie 头按浏览器规则拼**：只保留会发给 API host 的 cookie（RFC 6265 domain/path 匹配，长 path 在前），
  同名不同域的 cookie 不再合并。`account.xiaomi.com` 上的 `userId` 永远不会串到 `mimo.mi.com` 的请求里。
- **Edge 永远只手动**：Edge 对远程调试按连接授权，每连一次弹一次窗，所以自动恢复链里没有它。
- **徽章位置**在 `conversation.composer.dock` 插槽里。DSH 的 dock 先渲染插槽再渲染上下文环，
  所以用 flex `order` 把自己的节点推到最后一个，落在上下文环右边。
- **DeepSeek 官方**：`deepseek-account` 走 DSH 的 `deepseekAccount.getBalance()`（账号令牌不经过插件），
  `deepseek-official` 走开放平台 `GET /user/balance`（`DEEPSEEK_API_KEY`）；两者都只有金额、没有百分比，
  所以只返回文本行，界面不画圆环。
- **Command Code**：只读 `/v1/billing/credits`、`/v1/billing/subscriptions`、`/v1/usage/summary` 三个 GET，
  key 以 `Authorization: Bearer` 发出，其余请求头按 CLI 的线上格式带上（`User-Agent: cli`、
  `x-command-code-version`、`x-cli-environment: production`）。三个请求里只有 credits 是必需的：
  订阅行没了就少个套餐名，用量汇总没了月额度就退回 CLI 内置套餐表。
- 界面侧只用 `react` / `react-dom`（DSH 的 module seed），**零第三方依赖、无构建步骤**。

## 开发

```bash
git clone https://github.com/xiufeigo/dsh-meter.git
cd dsh-meter
npm test          # 运行前端渲染冒烟测试 + Host 路由与识别测试
npm run pack:release
```

改完代码后：

- **`link:` / 本地目录安装**：DSH 的 HMR 会检测到 linked 包的文件变化，host 代码随 profile 重组合自动重载；client 代码由客户端模块轮询自动重建（也可以 `GET /plugins/dsh-meter/hmr` 手动触发），页面不用刷新。
- **`.tgz` / 打包安装**：需要重新 `dsh plugin --profile desktop add ...` 再重启 DSH（插件是启动时装载的）。

```powershell
dsh plugin --profile desktop add "C:\path\to\dsh-meter"
```

调试路由（只在本地 `127.0.0.1` 上可访问）：

| 路由 | 用途 |
|---|---|
| `GET /plugins/dsh-meter/status` | 客户端是否装载、provider 路由、凭据状态、客户端日志 |
| `GET /plugins/dsh-meter/providers?probe=1` | 列出所有 provider 及其自动识别 / 手动绑定状态 |
| `GET /plugins/dsh-meter/raw?family=...` | 各套餐的原始用量响应（不含密钥）；`family=commandcode` 返回 credits + subscription |
| `GET /plugins/dsh-meter/hmr` | 让客户端模块重新装载，免刷新 |
| `GET /plugins/dsh-meter/keepalive?family=...` | 手动启停后台保活浏览器 |
| `GET /plugins/dsh-meter/account?family=...` | 该套餐是否配了账号密码（只返回脱敏账号，不含密码） |

## 已知限制

- 依赖 DSH 的 `conversation.composer.dock` 与 `settings.plugins.tab` 两个 UI 插槽，随 DSH 版本变化；DSH < 0.2.2-rc.1 可能没有
- 控制台登录需要 Chromium 系浏览器（Chrome / Edge / Brave / Vivaldi / Opera），Firefox 不支持 `--remote-debugging-pipe`
- 控制台接口一旦改版，对应的解析要跟着改；StepFun 账密登录依赖其 Passport 接口（`RegisterDevice` / `SignInByPassword`），改版时同样要跟着改
- 小米首次在新 profile 上登录必须短信验证码（非本机 / 风控）。验证码在绑定弹窗里输入，插件代填到登录页；账密省不掉这一步。之后 profile 受信就不再要
- 插件配置项（`cordis.patch.yml`）：`disableAutoKeepAlive`（不启保活浏览器）、`disableAutoLoginWindow`（永不自动弹登录窗）、`headlessRefreshMs`（保活重落的等待上限，默认 15000）、`silentFailuresBeforeWindow`（几次静默失败后才弹窗，默认 3）、`recoverBackoffMs`（退避时间表）
- DeepSeek 两条官方通道只有余额接口，没有公开的「套餐百分比」接口；余额接口改版时对应解析要跟着改
- Command Code 的月度百分比依赖 `usage/summary`：接口不可用时会退回 CLI 内置的套餐额度表，新套餐（表里没有的 `planId`）就只能显示剩余金额；`windowLimits` 的字段口径若改版，对应解析同样要跟着改
- 插件只把百分比、余额、重置时间和套餐名回传给界面，**不显示也不外传任何密钥、Cookie 或账号令牌**

## License

[MIT](./LICENSE)
