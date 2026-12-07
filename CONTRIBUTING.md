# 参与开发

感谢关注 RRSS。这份说明讲怎么在本机跑起来、改动该放在哪一层、提交前跑什么检查。架构概览见 [doc/architecture.md](doc/architecture.md)。issue 与 PR 用中文或英文都可以。

## 环境

- Node 22、pnpm 10、Rust stable（1.85 及以上，项目使用 2024 edition）。
- Linux 另需 WebKitGTK 开发库：Debian / Ubuntu 为 `libwebkit2gtk-4.1-dev`。
- 日常开发以 Linux / WSL 为主。Windows 原生开发入口还没有系统验证；Windows 目标的编译检查与发布包由 CI 完成。

前端依赖与锁文件在 `apps/desktop/`，不在仓库根；所有 pnpm 命令都用 `pnpm --dir apps/desktop …`。

## 运行

在仓库根目录：

```sh
pnpm --dir apps/desktop install
pnpm --dir apps/desktop dev:desktop
```

这是 Debug + Vite 热更新：React / CSS 改动即时生效，Rust 改动由 Tauri CLI 重编后重启。开发窗口默认使用和正式版相同的数据目录。要用一份独立的空库（Linux / WSL）：

```sh
RRSS_DEV_ISOLATE=1 pnpm --dir apps/desktop dev:desktop
```

不依赖 Vite、可独立运行的 Debug 构建（产物 `target/debug/rrss`）与发布构建：

```sh
scripts/build-debug.sh
cargo build --release --locked -p rrss-desktop
```

## 改动放在哪

| 位置 | 放什么 |
| :-- | :-- |
| `apps/desktop/src` | 界面、交互与 IPC 调用。业务计算不写在这里 |
| `crates/rrss-desktop` | Tauri 窗口与命令适配；命令只转接 `rrss-app` |
| `crates/rrss-app` | 业务编排：查询、动作、后台作业、调度、Pi 运行时 |
| `crates/rrss-focus` | 今日焦点的推荐：排序、候选池、排列、探索与抽查；只依赖 `rrss-core` |
| `crates/rrss-core` | SQLite、领域模型、抓取、规则、聚类、网络与平台适配 |
| `crates/rrss-render` | HTML / Markdown 清洗并转成块 IR |
| `crates/rrss-ai` | HTTP 补全、嵌入与 Pi 协议 |
| `pi/` | 随应用发布的 Pi 系统提示、扩展与技能 |
| `testdata/` | 馈源、渲染、TLS 与 Pi 模拟数据 |

## 约定

这些约定保护数据、安全和跨平台行为，提交前请对照检查：

- **IPC**：前端只经 `apps/desktop/src/lib/api.ts` 调用宿主。`apps/desktop/src/bindings.ts` 由 `crates/rrss-app/src/views.rs` 生成，改字段后运行 `cargo test -p rrss-app --lib export_ts -- --ignored`，不要手改绑定；改普通设置描述符后运行 `cargo test -p rrss-app --lib export_settings_schema -- --ignored`。
- **数据库**：表结构改动同时改 `crates/rrss-core/src/schema.sql` 与 `crates/rrss-core/src/db/migrations.rs`。数据库访问走宿主命令的 `state::with_db` 或后台作业的 `jobs::spawn_db`，不在界面线程开库。
- **内容安全**：正文与模型输出只渲染清洗后的块 IR；不使用 `dangerouslySetInnerHTML` 和 iframe，主界面不加载远程脚本与远程媒体。外部网页只在隔离的子 webview 里打开，该 webview 不授予 IPC。
- **平台差异**：Windows / Linux 的差异只写在 `rrss-core::platform`；需要原生窗口或 webview 句柄的代码（WebView2 / WebKitGTK、Windows 窗口图标）集中在 `rrss-desktop` 的 `webview_native`。业务代码不写 `cfg(windows)` / `cfg(unix)`。
- **网络**：新的网络请求必须接入对应的 `NetworkScope`，不要直接创建未配置代理的 `reqwest::Client`。Windows 的系统代理从 `rrss-core::platform` 读取。
- **隐私**：界面错误、日志与诊断里的密钥、令牌和代理认证统一经 `rrss-core::logsafe` 清洗；正文、查询与模型响应不写进日志。
- **演示数据**：截图、预览与测试夹具用虚构的来源、作者和 `.example` 域名，不把编造的内容挂在真实媒体、作者或项目名下，不写真实的内网地址。
- **展示文案**：界面有简体中文与英文，中文是源语言，翻译方式见下一节。后端不拼给用户看的句子：原因、状态、校验与错误提示由 `views.rs` 返回「码 + 参数」，由前端格式化；落库存码不存句。改完错误 / 原因码后运行 `cargo test -p rrss-app --lib export_ui_codes -- --ignored` 更新前端码表，并用 `node scripts/check-rust-i18n.mjs` 检查非测试 Rust 代码不引入新的中文字面量。前端文案写进 `apps/desktop/src/locales/zh-CN/<功能>.json`（同步更新 `en/`），用 `src/i18n` 导出的 `useTranslation` / `Trans` 取，带数量的句子用 `count` 与 `_other` 后缀的键，不在代码里拼；日期与数字用 `Intl` 时语言取 `locale()`。「保存失败：」这类前缀键整句带冒号，接后文用 `lib/notice` 的 `withPrefix`，不直接拼字符串。`check:locales` 核对每个语言包与中文的键、变量与标签一致，`check:i18n` 防止在组件中新增中文字面量。测试按角色或码断言，不新增对中文文案的断言。
- **样式**：使用 `apps/desktop/src/styles/tokens.css` 的语义令牌与 4px 网格；长列表用虚拟化。

## 翻译

语言包在 `apps/desktop/src/locales/<语言>/<功能>.json`，按功能分文件，与 `zh-CN` 同名同结构；中文是源语言，其他语言照它翻。

- **看上下文再译**：`node apps/desktop/tooling/locale-context.mjs <功能>` 列出每条中文和它在代码里的位置，能看出是按钮、标题、提示还是错误；大文件可以用 `--keys a,b` 或 `--part 1/2` 分块。
- **检查**：`pnpm --dir apps/desktop check:locales` 核对每个语言与中文的键一致（复数按该语言的复数类别）、`{{变量}}` 与 `<标签>` 一致、冒号结尾的前缀译文也以冒号结尾、译文里没有中文；分块翻译时加 `--partial` 只查已有的部分。
- **写法**：英文用美式拼写、句首大写，按钮与菜单项用祈使式、不加句号；带数量的句子写 `_one` 与 `_other` 两条；以冒号结尾的前缀（「保存失败：」）译成以半角冒号结尾、不留行尾空格；中文引号「」译成 “ ”。专有名词照写：RRSS、Pi、MCP、OPML、RSSHub、DeepL、DeepLX。
- **术语**（英文）：

| 中文 | 英文 | 中文 | 英文 |
|---|---|---|---|
| 今日焦点 / 焦点 | Today / Focus | 订阅 / 订阅源 | Feeds / feed |
| 栏目 | Column | 文件夹 | Folder |
| 简报 / 日报 / 周报 | Digest / Daily / Weekly | 对话 / 会话 | Chat（列表叫 Chats） |
| 相近报道 / 综述 | Related coverage / Overview | 推荐详情 | Why this |
| 规则 / 隐藏 / 放行 | Rules / Hidden / Let through | 抽查 | Spot check |
| 兴趣 / 记忆 | Interests / Memories | 收藏 / 已读 / 未读 | Starred / Read / Unread |
| 阅读器 / 原网页 | Reader / Original page | 引用 / 划词 | Cite / selection |
| 助手（Pi） | Assistant | 外部工具（MCP） | External tools (MCP) |
| 模型连接 / 用途 | Model connection / task | 嵌入 / 向量空间 | Embeddings / vector space |
| 托盘 | System tray | 备份 / 保留 | Backup / Retention |

新语言需要维护者在 `apps/desktop/src/i18n/index.ts` 登记后才会出现在语言选项里。

## 测试

提交前至少跑与改动相关的部分：

```sh
pnpm --dir apps/desktop check:frontend   # 类型、Hooks、依赖、IPC 契约、i18n 与语言包检查
pnpm --dir apps/desktop test:affected --dry-run # 先查看选择范围
pnpm --dir apps/desktop test:affected    # 按改动挑选单测、e2e 与 Rust 测试
pnpm --dir apps/desktop test:e2e e2e/reader-ending.spec.ts # 只验证当前路径
cargo test --locked -p rrss-core --lib -- score:: # 只验证改动模块
```

- e2e 用模拟宿主跑在 Chromium 上：首次先运行 `pnpm --dir apps/desktop exec playwright install chromium`。`test:e2e` 必须给出 spec、`spec.ts:line` 或 `--grep`；启动浏览器前收集用例，默认最多 10 次用例执行（包含重复、可能的失败重试与多 project），本地默认 2 个 worker。超限就缩小范围，`--dry-run` 只预检。
- `test:affected` 默认与 `origin/main` 比较，`--base HEAD` 只看未提交的改动。e2e 利用本检出的执行记录选择用例；没有记录或影响无法精确选择时，用 `test:affected --e2e e2e/<name>.spec.ts[:line]` 指定当前路径，可重复 `--e2e`。记录只辅助选择，不代表完整回归。
- 全量前端、Rust 与桌面编译由 CI 承担；CI 显式用 `test:e2e --full`。本地仅在需要扩大回归或复现失败时显式使用 `--full`，重复复现单条用例可指定 `test:e2e … --repeat-each=N --max-tests=N`。
- 自动测试使用一次性数据库，不调用模型、不下载；不要让测试碰日常库。
- 规则、存储、迁移、代理与脱敏相关的改动要有测试；修缺陷时先写能复现它的回归测试。
- Windows 目标的编译由 CI 的 `windows-check` 负责。
- 改 Rust 依赖时运行 `cargo deny check advisories licenses sources`（[cargo-deny](https://github.com/EmbarkStudios/cargo-deny)），检查已知漏洞、许可证与来源，新依赖的许可证须在 `deny.toml` 的允许列表里（`about.toml` 保持同一份列表）；发布包里的 `THIRD-PARTY-NOTICES.txt` 由 `scripts/third-party-notices.mjs` 在发版时按锁定的依赖生成，不用手改；改工作流时 CI 另用 [zizmor](https://github.com/zizmorcore/zizmor) 检查 GitHub Actions 的安全问题。
- 格式化只作用于改动的文件：Rust 用 `rustfmt --edition 2024 <文件>`，不要对整个 crate 重排。

## 提交

- 一个 PR 做一件事，说明改了什么行为、怎么验证的。
- 用户能感知的变化（新功能、行为变化、修复）在 [CHANGELOG.md](CHANGELOG.md) 的 `[Unreleased]` 下用英文加一条，写给用户看，不写实现细节；纯重构、测试与文档改动不用写。
- 界面有明显变化时附截图。README 的演示截图中英文各一套（`doc/images/` 与 `doc/images/en/`），用 `RRSS_README_SHOTS=1 pnpm --dir apps/desktop test:e2e e2e/readme-shots.spec.ts --grep zh-CN`（英文换成 `--grep "\ben\b"`）重新生成。
- 安全问题不要开公开 issue，按 [SECURITY.md](SECURITY.md) 私下报告。
- 这个仓库由上游开发仓库同步生成，上游每合并一项改动，这里就多一个对应的提交，提交说明写给外部读者。PR 照常在这里提：评审通过后，维护者把改动并入上游，同步时这里的提交会把你的 PR 提交作为父提交合进来，PR 随之显示为已合并，你的原始提交留在历史里，同步提交也用 `Co-authored-by` 署上你的名字。评审期间可以继续往 PR 推修改；导入之后再改的话，维护者会重新导入。
- 只改 `.github/` 下工作流的 PR 需要维护者额外确认，处理会慢一些。
- 提交的代码按仓库的 [MIT 许可](LICENSE) 发布。
