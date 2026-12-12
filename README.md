# USD.FAN 社区增强 · usdfan-enhance 1.6.5

USD.FAN 社区的 LightSNS 增强模块：按权限为电脑端 SNS 菜单添加链接按钮，并保留原 `usd-wallet` 的双端 USD 金额展示和 USDT 提现表单增强。安装、启停和设置只管理一个模块。1.3.0 增加由 Cloudflare Worker 与 SQLite Durable Object 执行的 Telegram 新成员入群审核，论坛负责实时资格查询和后台管理。1.4.0 增加入群 Mini App 审核页及可配置的欢迎语：支持 `{username}`（完整 Telegram 用户名或昵称）和 `{userid}`（Telegram 数字 ID），发送成功后 120 秒安排删除。

## Jev 新帖自动分版

**从 1.6.4 或更早版本升级后，请重新填写一次 Jev API Key 并保存。** 只粘贴密钥本身。旧版按 JSON 保存的请求头无法被 LightSNS 解析，宿主也不允许插件读回密钥。新版按 HTTP 请求头文本保存，权限、目标板块和规则保留。重新保存前，旧凭据不会触发分类请求。之前的帖子不会自动重跑。

在**电脑端后台**「社区增强设置 → 自动分版」用 [LightSNS 原生表单](https://lightsns.com/docs/module/settings)勾选发帖人的权限类型，再选择目标板块（最多 16 个），填写分版规则和 [TypeSafe Jev](https://docs.typesafe.ai/) API Key，再启用。默认关闭。规则例：「工具使用问题归工具交流，纯行情讨论归市场观察。」板块简介直接读取论坛当前配置，不用在插件重复维护。

保存密钥后，点击「测试 Jev」可用固定的虚构帖子和板块调用一次 [TypeSafe 分类接口](https://docs.typesafe.ai/api/system-one)，可能产生 API 费用。测试只验证密钥和分类请求，不读取真实帖子、不使用站点分版规则，也不会移帖。真实帖子分版报错时，在主服务日志搜索「自动分版失败」，按帖子 ID 查看请求状态、响应格式或移帖失败提示。日志不记录密钥、帖子正文和第三方响应原文。

**按发帖人身份匹配，不按帖子阅读门槛筛选。** 多选时满足任一项即可。例如选「VIP 用户」和「认证用户」会覆盖两类作者，不要求同时满足。选「所有登录用户」就会覆盖所有登录作者。不选择任何类型时不处理帖子。权限由 [LightSNS `auth.visible`](https://lightsns.com/docs/module/operations) 实时判定，不保存用户清单；发送前和移帖前复核，权限失效或判定异常时停止处理。

勾选「认证用户」后，在下方的「指定认证类型」选择站内认证。**留空就是任意有效认证**，从 1.6.2 升级时保持这一行为。只勾「商家认证」就只匹配持有该认证的作者；再勾上方的「VIP 用户」，则所有 VIP 作者也匹配。取消「认证用户」时保留上次保存的类型，但不用于判断。

认证名称来自站点的 [认证类型目录](https://lightsns.com/docs/module/operations)。停用只停止新申请，原持有人仍有效。已删除的类型不匹配；请取消失效项并重新选择。指定了类型却无法核实目录时，认证这一项不放行，其他身份仍独立判断。

**从 1.6.0 或 1.6.1 升级时，旧版按个人指定的分版会暂停。** 目标板块、分版规则和密钥保留，不会把个人名单自动扩大为整类用户。请在电脑端勾选权限类型并确认范围，再开启分版、保存。选择器由[电脑端后台原生表单](https://lightsns.com/docs/module/admin-page)提供，手机版后台不支持；看不到选择器时请检查 LightSNS 版本并刷新电脑端后台。保存时密钥留空表示保留，清空权限类型或板块需先关闭自动分版。

符合所选身份的作者的每条公开新帖均从 [LightSNS 的 `post.published`](https://lightsns.com/docs/module/hooks) 进入，不限原板块，未分版、定时发布及审核通过也适用。只处理当前配置生效后发布的帖子，不扫描旧帖，不处理编辑、评论或私信。非公开、带隐藏内容或无法核实游客可见性的帖子不会发送。仅有媒体时按公开标题和类型等现有文字判断，不上传媒体、附件、作者资料或原始元数据。

模块仅将帖子类型、游客可见的标题和限长纯文本摘要、管理员规则及各有效候选板块的名称与简介发至 TypeSafe（可能产生费用）。密钥由宿主 `secret.put` 托管，`http.safe_fetch` 按域名引用。没有可用候选不请求；不确定（置信度低于 0.8）、同一板块、权限不足、帖子或配置已变、接口失败都不移动。通过[宿主原生 `post.update`](https://lightsns.com/docs/module/operations) 以作者身份只修改板块，不绕过作者权限或板块类型限制。不自动移入强制审核板块，也不从免审板块移入跟随全站审核的板块。

请求前复核游客可见性，移帖前再次检查。宿主不能将权限变更与外部请求原子化，原生移帖也没有并发版本锁。每帖认领一次，不因投递重复而重复请求或重试移帖；失败时可手动移动。

## Telegram 设置

后台侧栏的「社区增强设置」位于「系统工具」下方。升级后完整刷新后台，也可在后台地址后追加 `#page=modpage-usdfan-enhance` 直接进入。

### 内容推送

给站点的原生 Telegram Bot 授予在频道发布消息的权限。在「内容推送」填入 `-100…` 数字频道 ID，打开开关并保存。新站和升级站都默认关闭，推送设置独立于群审核。

新帖进入已发布状态后，论坛在后台发送标题、作者和详情链接。定时发布和审核通过也会触发，编辑和重复事件不会重复发送。付费及其他受限的已发布帖会发提醒，正文留在站内。红包使用「🧧 开红包」按钮。发送失败可在主服务日志按帖子 ID 查看。

### 群审核

「群审核」提供 Worker 配对、群配置、关闭 / 仅记录 / 自动审核、Webhook 检查、记录与失败重试。两个原生开关保留三种运行模式：关闭「启用群审核」即停止；只开「启用群审核」时仅记录；同时打开「自动审批」才会实际批准或拒绝入群申请。保存关闭后，再开启默认仅记录。Telegram 群和频道不同于站内群聊，仍使用 Telegram 群用户名或数字标识。Bot Token 和 Username 复用原生主题设置。Cloudflare 保存申请后查询论坛当前 Telegram 绑定与账号可用性，调用 Telegram 批准或拒绝。异常请求退避重试。

现有成员继续保留，解绑不清退；退群后重新申请需要重新审核。公开群需启用仅成员发言、新成员审批并限制直接拉人。先测试群、再仅记录，最后开启自动审核。

审核 Worker 独立部署。详细部署、密钥配对及运行机制见 [Worker 部署说明](cloudflare/README.md)，上线清单见 [1.4.0 验收](deployment/1.4.0.md)。Cloudflare Free 配额由账户共享，达到限制时会失败，不自动升级付费。

## 导航按钮

安装后打开「模块管理 → PC 小部件 → USD.FAN 社区增强 → 设置」，在「电脑端导航按钮」中添加按钮。可拖动排序，逐项启停、删除，或恢复默认（清空列表）。首次安装列表为空。

| 设置 | 填写方式 |
| --- | --- |
| 启用 | 新增时默认开启；关闭后不下发这一条 |
| 按钮名称 | 必填，作为文本显示 |
| 按钮描述、图标 | 可留空；图标支持 Remix 类名或选择器生成的 `<i>` 标签 |
| 链接地址 | 以 `/` 开头的站内真实地址，或完整的 `http://` / `https://` 地址 |
| 新窗口打开 | 默认关闭 |
| 可见范围 | 默认「认证用户」；全部选项由当前站点提供，包含登录用户、VIP、管理团队等 |
| 指定认证类型 | 仅在认证用户范围显示；留空表示任意有效站内认证，多选表示其中任意一种 |

例如添加「认证专区」，链接填写该专区的真实页面地址，可见范围选「认证用户」，再勾选允许的认证类型。未认证或类型不匹配的用户收不到该按钮，符合条件的用户在原有菜单末尾看到它。不需要先在站点 SNS 菜单里创建同名按钮。

按钮跟随原生 SNS 左侧或顶部菜单布局。左侧被小工具占用时，主题优先显示小工具，需要先调整首页左侧容器。此功能控制入口显示，目标页面和内容的访问门槛仍需在对应页面、板块或内容中配置。站内地址应使用程序实际返回的页面路径，不要拿数字 ID 自己拼接。

后端通过 `api.pc.sns.index` 出口钩子追加 `menu_type: "link"` 项；访客身份取自可信的 `context.user_id`。配置存储键为 `usdfan_enhance_nav_buttons`，通过 `options.module.get` 读取，整批交给 `auth.visible` 判定。不覆盖站点的 `ls_sns_nav_menu`，也不改变原菜单默认选择、hash、筛选条件及红点统计。配置为空或读取、判定失败时不追加按钮。权限变化在下一次请求首页数据时生效。

设置中的名称与描述按文本转义，拒绝脚本协议链接；图标重建为安全的 Remix `<i>` 元素，不执行自定义 HTML、SVG 或脚本。

## 钱包增强（电脑端与移动端）

保留原生钱包、余额记账、提现审核与拒绝退款流程。前端将金额单位显示为 `$` / `USD`，提现表单显示 USDT 网络和钱包地址。模块同时登记两端全局插槽及钱包接口钩子，移动端切页后也处理新出现的表单。

| USDT 表单 | 原生提现字段 |
| --- | --- |
| 提现方式 | `channel=bank` |
| 钱包地址 | `account_no` |
| TRC20 / ERC20 / Polygon 网络 | `account_extra` |
| 账户标识 | `account_name=USDT`（隐藏字段） |

必须先在原生提现货币设置中启用 `bank` 渠道。模块不会虚构渠道，也不会更改最低额、限额、手续费、余额或实际打款规则。TRC20 使用 Base58Check，EVM 混合大小写地址使用 EIP-55 校验；入口守卫拒绝未知网络、非 bank 渠道、无效地址和重复参数。

**显示 USD 不会把 CNY 换算为美元，也不会改变支付网关的结算币种或汇率。**上线时应按实际资金规则核对充值结算币种、提现比例、手续费与人工 USDT 打款流程。

## 安装与从旧版迁移

从对应 GitHub Release 下载 `usdfan-enhance-1.6.5.lsmod` 和 `SHA256SUMS`。安装坐标为 `pc/gadget/usdfan-enhance`，虽然归类在电脑端，钱包增强同时覆盖移动端。

已安装 1.4.1 的站点可用模块更新器检测并升级。已安装 1.4.0 的站点可在模块更新器中手动绑定 `usdfan/usd-wallet` 后检测更新。

1. 备份已安装的 `usd-wallet` 文件和启用状态。1.1.0 的模块 ID 为 `usd-wallet`；更早的双包为 `usd-wallet-pc` 和 `usd-wallet-mb`。
2. 通过 LightSNS 后台上传新包。停用旧模块，再启用 `usdfan-enhance`，通过原生服务管理重启 LightSNS，使新的 WASM 与前端资源生效。
3. 完整刷新电脑端和移动端页面，检查模块设置、导航按钮和钱包界面。不要同时启用新旧模块，以免钱包钩子与前端重复执行。
4. 验收后保留已停用的旧模块作回滚入口。回滚时停用新模块、启用原模块并重启，完整刷新两端页面。

停用或卸载会摘除新增钩子和插槽；停用保留按钮设置。1.3.0 增加一张私有 Telegram 配置表；云端审核状态保存在 Durable Object。停用会尝试暂停云端回调，保留配置及审核记录；不迁移资金数据。安装不能用解压覆盖官方 `pc/`、`mb/` 或二进制目录代替。

## 源码与构建

- `src/`、`wit/`：Rust/WASI P2 组件，签名资格接口、Telegram 后台管理、导航权限追加与双端钱包钩子。
- `cloudflare/`：Worker、SQLite Durable Object、Alarm、签名与加密、流程测试和部署配置。
- `frontend/`：原生模块设置表、双端钱包脚本和样式。
- `manifest.json`、`catalog/update.json`、`module.toml`、`Cargo.toml`：模块 ID、GitHub 在线更新元数据、版本与构建配置。
- `build.py`、`tests/`：LSMOD3 打包、内容一致性与完整性测试。
- `backend/module.wasm`、`dist/`：当前编译组件及安装产物。

需要 Rust（CI 固定 1.99.1）、WASI P2 target、Python 3.9+、Node.js 24（内置 zstd；也可使用 Python zstandard）。

```bash
rustup target add wasm32-wasip2
node --check frontend/module.js
node --check frontend/admin.js
npm --prefix cloudflare ci
npm --prefix cloudflare test
npm --prefix cloudflare run test:runtime
npm --prefix cloudflare run dry-run
cargo test --locked
cargo build --locked --release --target wasm32-wasip2
python3 -m unittest discover -s tests -v
python3 build.py --require-built
```

构建脚本从 `target/wasm32-wasip2/release/usdfan_enhance.wasm` 读取新组件，支持 `CARGO_TARGET_DIR`，更新 `backend/module.wasm` 并生成 LightSNS 安装包及其校验文件。正式发布传 `--require-built`，以打包新编译的组件。需要给手动部署打包 Worker 时，单独运行 `python3 build.py --worker-only`，版本取自 Worker 自己的 `cloudflare/package.json`。

GitHub Release 提供 `usdfan-enhance-<version>.lsmod` 和 `SHA256SUMS`，供模块更新器在线安装。Actions 在 PR 和手动运行时测试和打包，合入 `main` 或推送对应版本的 `vX.Y.Z` 标签时自动发布。发版前同步更新 `manifest.json`、`Cargo.toml`、`Cargo.lock` 与文档版本。[模块仓库](https://github.com/usdfan/usd-wallet) · [模块更新器](https://github.com/usdfan/plugin-updater)

测试覆盖菜单保留、按钮顺序、权限委托、默认认证范围、异常时跳过、文本与链接处理，以及原有双端钱包的渠道过滤和地址校验。线上验收另见 `deployment/1.4.0.md`（原 1.2.0 导航和钱包清单保留在 `deployment/1.2.0.md`），不提交真实提现。

开发依据：[模块开发](https://lightsns.com/docs/module.md)、[后台设置](https://lightsns.com/docs/module/settings.md)、[接口钩子](https://lightsns.com/docs/module/api-hooks.md)、[宿主能力](https://lightsns.com/docs/module/operations.md)。模块使用冻结 WIT 和现有 `host_call`，没有依赖对外未发布的 SDK。
