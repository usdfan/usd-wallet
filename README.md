# LightSNS USD Wallet 1.1.0

本项目保留 LightSNS 原生钱包、余额记账和提现审核流程，只改变前台金额单位的显示，以及提现表单的收款信息。**显示为 USD 不会改变后端计价货币、支付网关结算货币或汇率。**

## 源码目录

- `src/`、`wit/`：一份 Rust/WASM 后端，同时登记 PC 和移动端的钱包接口钩子及全局插槽。
- `frontend/`：双端共用的前端脚本与样式。
- `manifest.json`、`module.toml`、`Cargo.toml`：统一模块的清单和构建配置，模块 ID 为 `usd-wallet`。
- `backend/module.wasm`：编译后的统一 WASI P2 组件。
- `build.py`、`tests/`：单包打包脚本与打包校验测试。
- `dist/`：当前版本的单个安装包及 `SHA256SUMS`。

## 安装包

从 1.1.0 起只提供一个安装包：

- `dist/usd-wallet-1.1.0.lsmod`

模块同时登记 `pc.global.body_end_html` 和 `mb.global.body_end_html`，只向宿主本次请求的槽返回挂载标记，由宿主加载同一份 JS/CSS。后端同时处理两端钱包初始化、提现结果和提现入口守卫。移动端的脚本随页面外壳加载一次，并继续处理单页切换后出现的钱包表单。

`catalog.platform` 保持 `pc`，用于安装目录和后台归类；没有使用清单不接受的 `any`。双端覆盖通过登记两个全局插槽实现，后台仍只安装、启停一个模块。官方插槽机制是这一实现的依据，但 **LightSNS 01666 上的跨端资源加载尚未完成实机验收**，不能把本地测试通过当作宿主兼容性已确认。

首次安装时，在 LightSNS 后台上传、启用这一个 `.lsmod`，然后重启 LightSNS 服务，使 WASM 注册和前端资源生效。不要把包解压覆盖到官方 `pc/`、`mb/`、`static/` 或 Rust 二进制目录。

### 从 1.0.2 双包迁移

1. 安排测试时段，在后台停用 `usd-wallet-pc` 和 `usd-wallet-mb` 两个旧模块。
2. 上传并启用 `usd-wallet-1.1.0.lsmod`，重启 LightSNS 服务。新模块 ID 为 `usd-wallet`，这次迁移通过安装新模块完成。
3. 完整刷新 PC 和移动端页面（移动端需重新加载页面外壳），确认金额显示、提现网络与地址输入、移动端切页后的表单、有效请求放行和无效请求拦截。禁用统一模块并刷新两端页面，确认恢复原状，再重新启用验证。
4. 验收通过后可在后台卸载旧模块；若需回退，先停用统一模块，再启用两个旧模块并重启。旧版安装包可从 Git 历史或对应历史 Release 获取。

迁移期间两个旧模块应保持停用，避免与统一模块重复登记和执行相同的钱包钩子。安装、停用或卸载模块时使用 LightSNS 后台管理操作。

## 上线前配置

1. 在原生「财务 → 货币管理 → 提现货币设置」中，为允许提现的货币启用 `bank` 渠道。模块仅把这个现有渠道显示成 USDT；若原生没有启用 `bank`，模块不会虚构可用渠道。
2. 按实际 USDT 人工打款规则核对提现比例、手续费、最低额与日限额。原生提现计算的 `actual_amount` 仍沿用原来的人民币/货币比例逻辑。若要把数字原样当作 USDT 打款，需由站长确认相应提现比例为 1:1，且资金来源、结算币种与记账含义一致。
3. 核对充值订单和第三方支付网关的真实结算币种。模块会把用户看到的 `¥`、`￥`、`人民币`、`RMB` 改成 `$` / `USD`，**不会把 CNY 转换成美元**。结算币种仍为 CNY 的页面不得因为显示 `$` 就被当作美元订单上线。

## 数据映射与保护

| 表单 | 原生提现字段 |
| --- | --- |
| 提现方式 USDT | `channel=bank` |
| 钱包地址 | `account_no` |
| TRC20 / ERC20 / Polygon | `account_extra` |
| 原生必填账户标识 | `account_name=USDT` |

入口钩子挂在 `/api/pc/wallet/withdraw` 和 `/api/mb/wallet/withdraw` 上。对非 `bank` 渠道、未知网络、无效地址、重复字段或不可读的请求正文返回拒绝，不执行原生提现处理。TRC20 使用 Base58Check 校验，EVM 地址检查格式及混合大小写的 EIP-55 校验。余额、限额、手续费、冻结、提现记录、管理员审核和拒绝退款由原生接口继续处理。

出口钩子只把钱包初始化与提现成功回包中的渠道过滤为 `bank` 并把显示名改成 `USDT`；移动端按货币配置的 `withdraw.configs[*].channels` 同样过滤。提现表单的收款信息区域只展示「选择提现网络」和「USDT 钱包地址」，不展示收款人或开户行；原生必填的账户标识及网络映射字段由模块自动填入，并沿用原生接口提交。

## 本地验证状态

- 统一 WASI P2 组件已编译；单包 `.lsmod` 信封、SHA-256、zstd tar 成员和组件头已检查。
- Rust 单元测试覆盖双端插槽分发、两端接口守卫与响应过滤、地址校验和移动端按货币渠道过滤；打包测试覆盖产物内容、CI 禁止回退旧二进制及损坏包拒绝；前端 JavaScript 通过语法检查。
- **尚未在运行中的 LightSNS 上完成单模块跨端加载、真实提现申请、冻结、管理员审核、拒绝退款和人工打款验证。**`bank` 对钱包地址的实际接收行为尚未得到交易级确认。上线前必须按迁移步骤验收双端，并用测试账户完成一笔申请和拒绝退款，再做人工打款验收。

## 重新构建

使用 Rust 1.99.1、Python 3.9+，以及 Python `zstandard` 或 Node.js 24+。在项目根目录执行：

```bash
rustup target add wasm32-wasip2
cargo test --locked
cargo build --locked --release --target wasm32-wasip2
python3 -m unittest discover -s tests -v
python3 build.py --require-built
```

脚本读取 `target/wasm32-wasip2/release/usd_wallet.wasm`（也支持 `CARGO_TARGET_DIR`），更新 `backend/module.wasm`，生成并校验单个 `.lsmod`，同时写入 `dist/SHA256SUMS`。`--require-built` 要求存在编译输出；仅修改前端且没有编译输出时，可运行 `python3 build.py` 复用统一模块的 `backend/module.wasm`。

参考：[LightSNS 模块开发](https://lightsns.com/docs/module)、[页面注入槽](https://lightsns.com/docs/module/slots)、[接口钩子](https://lightsns.com/docs/module/api-hooks)、[钱包接口](https://lightsns.com/docs/api/payment)。

## GitHub Actions 自动构建与发布

工作流位于 [`.github/workflows/ci-release.yml`](.github/workflows/ci-release.yml)。推送到 GitHub 后，在仓库的 **Actions → CI and Release** 查看执行结果。

| 触发方式 | 执行结果 |
| --- | --- |
| 推送到 `main`、向 `main` 提交 Pull Request | 检查版本一致性、JavaScript 语法，运行 Rust 与打包测试，从源码编译统一 WASM，打包并校验一个 `.lsmod` |
| Actions 页面手动运行工作流 | 执行相同构建，供下载测试安装包 |
| 推送 `v版本号` 标签，例如 `v1.1.0` | 构建成功后自动创建 GitHub Release，附上一个双端安装包和 `SHA256SUMS` |

每次成功构建都会保存 Actions artifact，保留 14 天。正式安装包从 [GitHub Releases](https://github.com/usdfan/usd-wallet/releases) 下载。发布作业使用 GitHub 自动提供的 `GITHUB_TOKEN`，通过 `contents: write` 创建 Release，无需额外配置 PAT 或服务器密钥；仓库或组织策略需允许此工作流运行及写入 Release。参见 [GitHub Token 权限说明](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token)。

CI 使用 Rust **1.99.1**、`wasm32-wasip2`、Python 3.12 和 Node.js 24；通过 Node.js 内置 zstd 完成打包，无需安装 Python 压缩依赖。Cargo 使用根目录的单个清单和 lockfile，以 `--locked` 编译。每次发布都重新编译后端，只上传当前版本的统一安装包和校验文件。GitHub Actions 固定到具体提交，升级时需一起更新哈希和版本注释。

### 发布新版本

1. 同步修改 `manifest.json`、`Cargo.toml` 的版本，并更新 README 的版本说明。
2. 更新 `Cargo.lock` 中本项目的版本并运行测试（不需要升级第三方依赖）：

   ```bash
   cargo test
   ```

3. 提交并推送这些修改，确认 `main` 的 CI 成功后，推送对应标签：

   ```bash
   git tag -a v1.1.0 -m "USD Wallet 1.1.0"
   git push origin v1.1.0
   ```

标签必须与 `manifest.json`、`Cargo.toml` 和 `Cargo.lock` 中的项目版本完全一致，否则构建会失败。`v1.1.1-rc.1` 这类预发布标签会自动标为 Pre-release。手动运行工作流只生成测试产物，不创建 Release。

工作流不会覆盖已有同名 Release；已发布版本需要修复时应增加版本号。此流程负责构建及发布下载文件，安装到 LightSNS 后台仍按本文的安装步骤操作。
