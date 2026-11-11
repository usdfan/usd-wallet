# USD.FAN Cloudflare 部署记录 · 2026-10-27

已通过登录的 Cloudflare 控制台创建并部署 `usdfan-telegram`，论坛模块 1.3.0 已完成配对及原生 Bot 配置同步。当前为关闭模式，目标群留空，尚未进行真实入群验收。

| 项目 | 已配置值 |
| --- | --- |
| Worker | <https://usdfan-telegram.xcam.workers.dev> |
| 健康检查 | `/health` 返回 HTTP 200，版本 1.3.0 |
| Durable Object | SQLite `TelegramGate`，绑定 `TELEGRAM_GATE`，迁移 `v1` |
| 稳定对象名 | `usdfan-telegram-v1` |
| 论坛 | `FORUM_ORIGIN=https://usd.fan` |
| 原生 Bot | `@usdfan_bot`，身份已通过 Telegram 验证 |
| 运行模式 | `off`，没有 Webhook、待处理申请或下次 Alarm |
| 费用设置 | 使用现有免费计划，未开通付费服务 |

Cloudflare Secret 已配置 `BRIDGE_SECRET` 和不同的 `CONFIG_ENCRYPTION_KEY`。论坛只保存通信密钥及管理设置；Bot Token / Username 继续从原生主题设置读取。临时部署 API Token 已撤销，确认旧 Token 请求返回 HTTP 401，并已删除本地临时副本。

密钥备份保存在本机项目的 `.deployment-private/cloudflare-secrets.json`，目录权限 700、文件权限 600，已加入 Git 忽略且不进入交付包。请另存至自己的密码管理器；恢复已有加密配置需要原加密密钥。本文不记录密钥值。

联调修复了 Cloudflare 原生 `fetch` 的接收者绑定，以及其不支持 `redirect: error` 的兼容问题。实际请求使用 `manual` 并校验成功状态，避免向跳转地址转发签名或 Bot 凭据。修复已部署，Worker ZIP 已同步更新；论坛 WASM 不涉及此次修改。

已验证真实云端的双向签名配置同步、Bot 身份、SQLite 管理请求防重放（409）、伪造管理请求（401）及伪造回调（403）。论坛后台显示“当前配置已同步到 Cloudflare”，配对输入框已清空。Node 24 / SQLite 流程测试 22 项通过。官方本地 workerd 测试仍受开发机系统版本限制，未把这些线上检查等同于完整的测试群验收。

后续提供一个真实测试群的 `@用户名` 或 `-100…` 群 ID，并将 Bot 设为有邀请 / 审批权限的管理员。群需启用新成员审批；先以仅记录模式验证，再开启自动审核。随机群 ID 无法通过 Telegram 权限校验。
