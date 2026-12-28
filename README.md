# Magpie Fingerprint Sentinel（指纹哨兵）

本项目是 [WongSilver/magpie-fingerprint-guard](https://github.com/WongSilver/magpie-fingerprint-guard) v0.5.1 的独立分支。Sentinel 使用独立的插件 ID、端口和数据目录。当前版本沿用上游定时巡检策略，按需检测仍在规划中。

简体中文 · [English](README.en.md) · [Magpie](https://github.com/yetone/magpie) · [lm-detector / Dubias](https://github.com/Ikaleio/dubias)

一个 **独立开箱即用、零外部插件依赖** 的 [Magpie](https://github.com/yetone/magpie) 侧栏页面插件：内置上游 MIT 开源的 [`lmfpd-sdk`](https://github.com/Ikaleio/dubias)（v0.4.0）指纹识别引擎与云端模型指纹库自动热更，为多账号订阅池提供 **定时巡检、速度突变预检、二次确认、7 渠道异常推送、自动熔断与冷却自动复测** 全闭环防护。

## 上游界面预览

![总览与账号监控](docs/preview-overview.png)

![异常推送与分组配置](docs/preview-notify.png)

---

## 独立架构 & 云端自动跟进新模型

- **单插件开箱即用**：无需再额外安装其他模型指纹插件，可单独安装「指纹哨兵 · Sentinel」；无 200 条历史上限与手动检测冲突。
- **新模型发布自动热更（免更新插件）**：内置 `lmfpd-sdk v0.4.0` 默认每 **24 小时**自动检查上游 [`Ikaleio/dubias`](https://github.com/Ikaleio/dubias) 公开云端指纹库（主源 `https://lm.ikale.io/data/`，自动回退国内镜像 `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`），发现新模型上线后原子下载并校验 SHA-256 立即生效，也可在界面一键手动检查更新。
- **精准单样本重试**：通过 Magpie 原生请求头（`X-Magpie-Account` / `X-Magpie-Session`）直连本机网关定向探测订阅账号；遇到代理瞬时 `502 EOF` 或上游过载时，仅外科手术式补采失败的那 1 条样本，省额度、成功率更高。

---

## 核心功能

1. **定时自动巡检 + 零额度速度/模型突变预检**
   - 支持按周期（如每 1h / 2h / 4h / 6h）、仅工作日、指定工作时段自动巡检启用中的订阅账号；
   - **零额度旁路速度预检**：每 20 分钟免费扫描近期流式吐字速度（`tok/s`）与后端响应模型，一旦相对 24h 基线/同池账号飙升（如 `+25%`）或出现响应模型漂移，**立刻提前触发指纹精测**。
2. **二次确认防误杀 + 代理/IP 并发风控预警**
   - 预测模型与预期不符且置信度达到阈值（默认 `>= 85%`，可调）时，标记为疑似降智；
   - 默认间隔 **3 分钟** 自动针对该账号定向复测一次（重启自动续跑不丢队）：复测正常则自动解除预警，连续两次确认降智才定性告警与熔断；
   - **代理/IP 并发风控预警**：当同一供应商下 ≥ 2 个账号在 60 分钟内并发降智时，自动标红提醒疑似共用代理出口/IP 触发风控。
3. **7 大极简推送渠道 + 每日巡检简报**
   - 原生零依赖支持 **钉钉（含加签与 @人）**、**企业微信**、**飞书（加签卡片）**、**Telegram**、**Discord**、**Bark（iOS）**、**通用 Webhook（HMAC 签名）**；
   - 支持一键 **「测试并保存」**，告警消息浓缩为 4 行直白卡片；
   - 可选 **每日巡检简报**（每天定时推 1 条近 24h 检测/熔断汇总与最低剩余额度），账号卡片同时展示 7 天剩余额度与近期实时吐字速度。
4. **自动熔断、保底保护与冷却自动复测**
   - 二次确认降智后自动调用本机 Magpie 原生接口（`POST /api/login/off`）暂停该账号（停用直到手动恢复，或 `1h / 24h / 72h / 168h` 自动恢复）；
   - 内置 **保底保护（默认至少保留 1 个可用账号）**：仅剩最后 1 个可用号时只发紧急告警不关停，防全员断流；
   - **熔断账号冷却自动复测**：对已熔断账号按低频（默认每 12 小时）自动复测指纹，恢复真模型后发群通知（或可选自动重新启用回池）。
5. **独立「单次校验」标签页（纯只读探针）**
   - 独立标签页支持任选 Magpie 中任意模型（及可选指定订阅账号）即时执行 1 次指纹校验，展示 **Top-3 候选概率条** 与 **3 条样本耗时详情**，全程**不改动账号启停、不排二次确认、不推送群消息**。

---

## 安装

### 按需检测 Codex Astra

在「总览与账号」添加原生 `codex/gpt-6.3-astra` 目标，在「巡检与熔断策略」选择「按需检测」并保存。初始只观察新增业务。勾选「自动核验 Codex Astra」后，首次使用、闲置满 6 小时后恢复或业务指标异常时会异步核验，一轮通常发出 3 次请求。按量抽查默认关闭。只需告警时请关闭「自动熔断」。

开启自动熔断后，自动核验取得三份有效同号样本、通过路由核对且 Luna 排名第一并达到阈值时，会尝试停用整个登录账号，包括最后一号。在「巡检与熔断策略 → 自动熔断保护」设置 Luna 自动停用阈值（`detection.lunaThreshold`，1 到 100 的整数，默认 99，填 80 表示 ≥80%）。分数表示指纹库内的相对概率，降低阈值会增加误停风险。独立手动核验只报告结果。请在总览和巡检日志核对结果。仅暂停的账号可能重新进入路由，需人工处理。停用成功后由管理员在 Magpie 手动恢复。切回只读观察可关闭自动核验，已有停用需单独处理。

### 安装方式

环境要求：支持 `page.service` 的 Magpie 版本与 Bun 1.4.4+，**无需安装任何前置插件**。

通过 GitHub 安装 Sentinel 分支。

```sh
magpie plugin add github:hzk8000/magpie-fingerprint-sentinel
```

或克隆到本地目录安装：

```sh
git clone https://github.com/hzk8000/magpie-fingerprint-sentinel.git
magpie plugin add ./magpie-fingerprint-sentinel
```

安装完成后，在 Magpie 左侧插件栏点击 **「指纹哨兵 · Sentinel」** 即可自动同步云端指纹库并配置监控模型、熔断策略与群机器人通知。

---

## 运行机制与隐私安全

- **仅监听本机回环**：插件服务仅绑定 `127.0.0.1:3490`（可通过插件选项 `port` 自定义），在 `magpie web` 远程模式下通过 Magpie 内置反代安全访问，无需额外开放公网端口。
- **动态鉴权与密钥脱敏**：每次启动生成随机 Bearer Token 保护本地 API；配置文件、状态与指纹库缓存持久化在 `~/.config/magpie/fingerprint-sentinel/`（权限 `0600`），前端页面对已保存的 Webhook / Secret 自动脱敏显示。
- **环境变量支持**：
  - `MAGPIE_SENTINEL_PORT`：自定义服务端口（默认 `3490`）
  - `MAGPIE_SENTINEL_GATEWAY`：自定义 Magpie 本地网关地址（默认自动读取 `MAGPIE_ADDR` 或 `~/.config/magpie/gateway.json`）
  - `MAGPIE_SENTINEL_API_KEY`：可选 Magpie 网关 Key（本机免密时留空）
  - `MAGPIE_SENTINEL_BANK_SOURCE`：自定义云端镜像 URL 或本地离线指纹库目录
  - `MAGPIE_SENTINEL_DATA_DIR`：自定义数据目录
  - `MAGPIE_SENTINEL_TZ`：通知消息显示时区（默认 `Asia/Shanghai`）

---

## 本地开发与测试

零外部 npm 运行时依赖，使用 Bun 直接运行测试或启动调试服务：

```sh
bun test
bun src/cli.js
bun run update:sdk --check   # 检查上游 lmfpd-sdk 是否有新版（去掉 --check 一键同步）
```

## 致谢与开源协议

- 指纹检测核心算法与云端参考库来自 [Ikaleio/dubias](https://github.com/Ikaleio/dubias)（`lmfpd-sdk`，MIT License），详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 本项目基于 [MIT License](LICENSE) 开源。
