# USD.FAN Telegram 群审核 · 1.4.0

一个 Worker 和一个 SQLite Durable Object 提供完整 Bot 后端：接收入群申请、持久保存、实时查论坛资格、批准或拒绝、失败重试和审核记录。没有 Queues、D1、KV、Cron 或服务器接收进程。

1.4.0 增加入群 Mini App 审核页、无需论坛登录态的 Telegram 身份校验，以及支持 `{username}` / `{userid}` 的群内欢迎语。现有 SQLite 对象原地升级，保留 `v1` namespace 迁移和对象名；不要新建对象替换旧数据。

## Mini App 与欢迎语

在论坛后台选择「Mini App 审核页」。原生 Bot 必须支持 Join Request Queries，并在目标群设置为 Guard Bot；仍需保留群管理员及邀请 / 审批权限。同步会通过 `getMe.supports_join_request_queries` 和 `getChat.guard_bot` 检查配置，不把普通管理员身份误当成 Guard Bot。平台设置尚未完成时，继续使用「普通入群申请」；升级已运行的旧版自动审核会保留普通流程，不自动切换 Guard。

Telegram 推送带 `query_id` 的申请后，Worker 先保存事件及 Alarm，再在十秒的响应窗口内调用 `sendChatJoinRequestWebApp`，打开 `/join`。资格查询不阻塞页面打开。回调重复不重复打开页面；打开失败或请求过旧时保留普通请求恢复路径，不自动放行。

审核页把 `Telegram.WebApp.initData` 发送到 `POST /join/check`。Worker 使用原生 Bot Token 验证 Telegram HMAC、时间、重复字段，再匹配持久记录中的申请人、群和查询 ID。不会信任浏览器自己填写的 TG ID，不依赖论坛 Cookie，不创建论坛登录会话，也不会把 Bot Token 或通信密钥交给网页。会话有效期一小时，单个申请的主动查询至少间隔五秒。

- 已绑定且账号有效：实时核验并批准，页面显示结果，可返回群聊。
- 尚未绑定：申请保持等待绑定，展示后台说明及「在浏览器中打开论坛」「绑定完成，重新检查」按钮。仅用户主动重查才再次查询绑定，不后台轮询；从申请提交起满 24 小时仍未验证成功时自动 dismiss。
- 账号封禁 / 注销：不批准，显示账号不符合条件；论坛故障则保留重试，不当成未绑定。
- 原生 Guard 查询失效：先核对成员状态，再按普通申请恢复，避免重复执行已完成的审批。

论坛按钮在用户点击后调用 `Telegram.WebApp.openLink`，不在审核页嵌入论坛登录页面。具体浏览器由客户端 / 系统处理，不能保证选中的浏览器仍有用户之前的登录态。群跳转使用 Telegram 链接或关闭审核页。

欢迎语在后台维护，留空关闭，支持以下占位符：

| 占位符 | 内容 |
| --- | --- |
| `{username}` | 完整 Telegram 用户名；无用户名时取完整昵称，均不脱敏 |
| `{userid}` | Telegram 数字 ID，不是论坛用户 ID |

例如 `欢迎 {username}（ID：{userid}）加入 USD.FAN！`。文字按纯文本发送，不解析用户名称中的 HTML / Markdown；替换后最长 4096 字。仅自动审核确认入群成功后发送，普通流程与 Mini App 流程均支持。欢迎消息及删除任务独立持久保存，成功发送后 120 秒安排删除；平台故障 / 限流会延后并重试。停审不会取消已经发送消息的清理；无待处理审批和消息任务时没有 Alarm。

Telegram 消息发送没有幂等键。发送超时且结果不明时不盲目重发，记录为需人工检查；因没有可靠消息 ID，也无法保证自动删除这类不确定投递。删除重试不会重复欢迎，已被人工删除则视为完成。后台记录及状态页展示消息状态；未解决的消息记录不按 30 天自动清除。

论坛里的 `usdfan-enhance` 提供配置页和两个签名接口。Bot Token / Username 继续在原生「主题设置 → 登录注册 → 第三方登录 → Telegram」维护。云端运行副本加密保存在 Durable Object；Worker Secret 保存解密密钥。不要把真实 Token 写入源码、Wrangler 配置或 `.dev.vars` 并提交。

## 部署

需要 Node.js 24、Cloudflare Workers Free 账号和可通过 HTTPS 访问的论坛。Wrangler 和测试依赖版本在 `package-lock.json` 固定。

1. 解压 Worker ZIP，进入 `usdfan-telegram`；源码开发则进入本目录。
2. 确认 `wrangler.jsonc` 中 `FORUM_ORIGIN` 与 LightSNS 的 `site.info.home_url` 一致。本项目默认 `https://usd.fan`。它必须是最终 HTTPS 域名，不带路径、端口或参数，模块接口不能被 Cloudflare Access、浏览器挑战或登录跳转挡住。只对这两个带 HMAC 验证的模块动作配置必要的机器访问例外，不关闭全站防护。
3. 安装、测试和部署：

```sh
npm ci
npm run check
npm test
npm run test:runtime
npm run dry-run
npx wrangler login
npm run deploy
```

首次部署会按 `new_sqlite_classes` 迁移创建 Durable Object namespace。Worker 根地址从部署输出获取，例如 `https://usdfan-telegram.<你的子域>.workers.dev`。也可以使用专门的自定义域名。`GET /health` 只返回服务名和版本。

4. 分别生成两个不同的 32 字节随机值：

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

第一份设为通信密钥：

```sh
npx wrangler secret put BRIDGE_SECRET
```

按提示粘贴第一份值，并将同一份值填入论坛模块后台的「配对密钥」。第二份只供 Cloudflare 加密使用：

```sh
npx wrangler secret put CONFIG_ENCRYPTION_KEY
```

Secrets 设置成功后即可配对。不需要给论坛保存 Cloudflare API Token。`CONFIG_ENCRYPTION_KEY` 不填入论坛；保存好这份密钥，已有密文不能在更换密钥后直接解密。轮换它需要先停用审核、备份记录并执行有计划的迁移，不能仅覆盖 Secret。

5. 上传并启用配套的 `usdfan-enhance-1.4.0.lsmod`。打开后台侧栏「Telegram 群审核」，新安装先选「关闭」，填写 Worker 根地址和配对密钥，保存并同步。升级时完整刷新后台，确认新设置项和运行状态。页面只显示是否已配对，不回显密钥。
6. 把原生配置的 Bot 加入目标公开超级群，授予管理员及邀请 / 审批权限。开启仅成员发言、新成员审批，撤销直接入群链接，限制普通成员拉人。
7. 在模块后台填写 `@群用户名` 或负数群 ID、本站绑定入口和说明。先用测试群，模式选「仅记录」，保存后模块自动同步到 Worker。同步时验证 Bot 身份、用户名、目标群和权限，并注册 Webhook。
8. 用已绑定和未绑定的账号分别申请，核对记录，再切换「自动审核」。切换时记录启用时间，早期申请不会被批量自动批准；仍未结束的申请满 24 小时后会自动 dismiss。

## 后台操作

- **保存并同步**：论坛保存配置，再由经过配对验证的 Worker 读取当前配置并加密保存。任何失败都显示尚未同步，不把保存成功当成云端生效。
- **重新同步原生 Bot 配置**：原生 Token / Username 变更后使用。每次资格查询也比较配置指纹，发现变化时从论坛重新读取。更换为另一个 Bot 时，先关闭审核并处理原 Bot 的 Webhook，再更换身份。
- **刷新状态**：读取云端模式、群 ID、统计、下次处理时间和权限异常；不额外查询 Telegram 或论坛资格。
- **Webhook 管理**：检查投递状态、修复自己的回调，或停止审核并移除回调。发现其他 URL 时只报告冲突，不覆盖或删除。切换 Worker 域名应先在旧地址停止接收，再保存新地址。
- **重新核验并处理**：仅支持待人工 / 等待重试记录，重新查实时资格；有更新申请的旧记录不能再次执行。

原有成员不扫描、不清退；解绑不会触发踢人；退群重申请按当前资格判断。普通流程兼容旧版；Mini App 流程须完成 Telegram 的 Guard 配置。

## 数据与恢复

事件保存必要的 Bot ID、更新 ID、申请人和群 ID、私信会话 ID、时间、状态与错误码。Mini App 另保存入群查询 ID、欢迎语所需的 Telegram 用户名或昵称；不保存简介、聊天消息、论坛邮箱或论坛个人资料。

Webhook 在保存事件及 Alarm 后才返回成功。Alarm 按每批最多 20 条处理到期申请，批量查论坛，逐人调用 Telegram；超时清理另行分批处理。处理或重试结束后，只为最早待处理任务设置下一次 Alarm；无工作时删除 Alarm。持久化失败返回 HTTP 503，供 Telegram 重投。

同批资格结果只用于短时处理。若 Telegram 调用拖慢执行，使资格结果超过 30 秒，则重新排程查询，不继续用旧结果审批。

论坛故障或无效业务信封会保留申请。重试从 15 秒开始退避，最长间隔 30 分钟；限流按 Telegram 的 `retry_after` 延后。自动审核模式下，从申请提交起满 24 小时仍未验证成功的申请会自动 dismiss，涵盖升级前积压的待人工申请；重复回调、用户重查和手动重试均不会延长期限。超时清理独立于论坛资格接口，失败时持久重试；不发送消息，不生成后台审核记录，也不计入后台统计。内部仅保留防重复和判断新旧申请所需的回执，随已结束事件按 30 天清理。平台重启或中断时恢复任务；如果审批结果不确定，先核实当前群成员状态，不通过清退成员纠正结果。仅记录和关闭模式不执行超时 dismiss。

已完成、已关闭、已被新申请替代和仅记录结果保留 30 天，在事件或后台访问时分批清理。未解决记录不自动删除。停用 / 卸载论坛模块会停用本地资格入口并尝试暂停云端、移除自己的 Webhook；云端暂不可达时保留错误信息，不删除数据。若论坛已卸载，重新安装配对后才能从模块界面继续查看记录。

备份 Durable Object 数据及两个部署 Secret。部署普通代码更新必须保留 namespace 和 `v1` 迁移，不要删除对象或修改稳定对象名 `usdfan-telegram-v1`。

## 接口与认证

- Worker：`GET /health`，`POST /telegram/webhook`，`POST /control`；公开 Mini App 静态资源 `GET /join`、`/join/app.js`、`/join/style.css`，Telegram 身份验证接口 `POST /join/check`。
- 论坛：`POST /module/pc/gadget/usdfan-enhance/telegram_eligibility`、`telegram_runtime_config`。请求表单 / JSON 中的 `envelope` 为签名信封的 JSON 字符串。普通模块业务失败仍是 HTTP 200，因此 Worker 同时验证业务码和签名响应。
- 双向 HMAC-SHA-256：密钥是 `BRIDGE_SECRET` 的十六进制解码字节。签名材料为六行：`usdfan-tg-v1`、作用域、动作、Unix 秒时间戳、32 位小写十六进制请求标识、原样 payload JSON 字符串，以换行连接，无尾换行。作用域区分 `cloud` / `cloud_response` / `forum` / `forum_response`。
- 时间窗口为 300 秒；Worker 管理请求和论坛机器请求都消耗请求标识以防重放。响应绑定原动作和请求标识。
- `/control` 只接受预定义动作。浏览器操作经过原生后台 `Module/Action`，不会获得通信密钥、云端配置密文或 Bot Token。
- 运行配置使用 AES-256-GCM、随机 12 字节 IV 和固定版本 AAD 加密；不能用同一 IV 手动重写密文。

## 免费额度与测试边界

默认使用 Workers Free 和 SQLite Durable Objects Free；本项目不会升级账户或配置付费资源。额度由整个 Cloudflare 账户共享；达到配额后会失败，不能承诺无限免费或无限保存。拒绝无效签名、批量查资格、索引和按需 Alarm 用于减少操作。正式运行以 Cloudflare 控制台的用量为准。

`npm test` 使用 Node 24 的真实 SQLite，适配存储 / Alarm 宿主接口，覆盖完整审批和故障流程。`npm run test:runtime` 在官方 Workers Vitest 运行时验证真实 Durable Object 事务、Alarm、去重与恢复；它使用测试配置，不访问真实论坛或 Telegram。`npm run dry-run` 验证 Wrangler 打包，不发布。

本地和仿真测试不等于完成测试群联调。部署后仍需用真实申请验证公开群入口、论坛登录绑定、审批权限和回调投递。

本次开发机为 macOS 12.7.6，当前官方 `workerd` 原生程序无法链接其系统 libc++，因而未在该机完成官方运行时仿真。Node 24 / SQLite 流程测试、前端浏览器检查及包校验已完成；官方运行时和 `wrangler deploy --dry-run` 配置在 Ubuntu 24.04 CI 中执行。CI 尚未在本次会话触发，完整验证范围见仓库 `deployment/validation-1.3.0.json`。

依据：[Durable Objects](https://developers.cloudflare.com/durable-objects/)、[SQLite 存储](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)、[Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)、[Telegram Bot API](https://core.telegram.org/bots/api)。
