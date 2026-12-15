# Se Manager 插件开发指南（AI Agent 权威手册）

| 元信息 | 当前值 |
|---|---|
| **文档版本** | **`v1.4.0`** |
| **适用宿主版本** | `Se Manager v0.19.5+`（插件 ABI `v1`） |
| **能力目录修订** | `2026-12-15.canvas.v2`（Rust 注册表与共享画布 Group C 目录） |
| **最后更新** | `2026-12-15` |

> **适用读者**：从零设计、编写、打包、测试并上线 Se Manager 插件的 AI Agent 与开发者。  
> **维护约定**：凡对插件平台、Manifest/打包契约、`window.se` SDK、悬浮窗原语或 `se.host` 能力目录做出变更，均需同步评估更新本文档，并在提交时递增上方 **文档版本**（主版本=破坏性契约变更，次版本=新增能力/原语，修订号=纠错与避坑补充）及下方变更记录。  
> **源码基准**：本文档所有字段名、枚举值、限制常量、错误码与协议签名均直接核对自仓库一手源码（`src/shared/types/plugin*.ts`、`src/renderer/features/plugins/`、`src-tauri/src/plugin_*.rs`、`src-tauri/crates/se-plugin-*`、`src-tauri/crates/qin-board-plugin/`）。如发现文档与源码冲突，以源码与 `se.host.capabilities()` 运行时返回为准。

<details>
<summary>文档版本变更记录</summary>

| 文档版本 | 日期 | 对应宿主版本 | 变更摘要 |
|---|---|---|---|
| `v1.4.0` | 2026-12-15 | `v0.19.12` | 共享画布限定活动项目，扩展 `canvas.get` 的 `container` 和 `frames.update` 的 `move` / `arrange`；`reset` 所有目标校验项目，新增裸别名。目录 `2026-12-15.canvas.v2`，规范操作数不变（§6.2.1）。 |
| `v1.3.1` | 2026-12-15 | `v0.19.12` | 桌面 Rust 注册表同步 4 项画布能力及其裸别名，目录修订 `2026-12-15.canvas.v1`（551 项注册 / 514 项可调用）；明确桌面授权与活动项目校验的分工。 |
| `v1.3.0` | 2026-12-15 | `v0.19.12` | 新增终端工作区双布局（`split` / `canvas` 无限画布）插件能力：`se.workspace.layout.canvas.get`、`se.workspace.layout.mode.set`、`se.workspace.layout.camera.set`、`se.workspace.layout.frames.update`，并为 `se.workspace.layout.reset` 增加 `target: panes \| canvas \| all`；作用域固定为活动项目、渲染端白名单校验、相机/几何变更不逐帧推送事件（§6.2.1）。渲染端目录修订 `2026-12-15.canvas.v1`。 |
| `v1.2.0` | 2026-12-08 | `v0.19.5` | 新增零权限全局光标查询原语 `se.window.getCursor(windowId?)`（`plugin_window_get_cursor` / `se.plugins.windowGetCursor`，返回全局坐标及相对浮窗中心的 `dx/dy/distance/angle/inside`，用于桌宠全屏视线追踪）；同步能力目录计数（547 项注册 / 510 项可调用）。 |
| `v1.1.2` | 2026-12-08 | `v0.19.4` | 说明 macOS 上 `alwaysOnTop: true` 的插件悬浮窗层级已提升至 `NSStatusWindowLevel`（layer 25，高于程序坞 layer 20、低于原生右键菜单 layer 101）并默认启用 `canJoinAllSpaces \| fullScreenAuxiliary`。 |
| `v1.1.1` | 2026-12-07 | `v0.19.3` | 补充 macOS `startDragging()` 吞 `pointerup` 防卡死避坑说明；同步宿主 `setBounds`/`setPosition` 全屏底部（含 Dock 区）防回弹钳制与 `openFloating` 原地复用保留动态尺寸行为。 |
| `v1.1.0` | 2026-12-07 | `v0.19.2` | 新增规范文档版本号与持续维护契约；同步能力目录最新计数（546 项注册 / 509 项可调用），补充 `se.fs.previewFile`（`GET /fs/preview/{*path}`）与 `se.system.openFileInBrowser`（`open_file_in_browser`）。 |
| `v1.0.0` | 2026-12-07 | `v0.19.1` | 首次发布面向 AI Agent 的完整插件开发权威手册，覆盖选型决策树、`.seplugin` 打包与 `manifest.json` 契约、四端兼容、`window.se` 全量 SDK、4 项桌面悬浮窗原语、`se.host` 全量能力网关与安全红线、生产避坑清单及验收流程。 |

</details>

---

## 1. 文档定位与 AI Agent 快速决策树

Se Manager 的插件运行在独立的 **Plugin Core（`se-plugin-host`）** 宿主进程中，通过受控的 WebView 沙箱（`window.se` SDK）与宿主通信。插件既可以提供轻量声明式面板，也可以提供完整的 React/Vue Web 应用、桌面透明悬浮窗，并可安全调用 Se Manager **除凭据与密钥外的全量宿主能力**。

### 1.1 快速选型决策树

```mermaid
flowchart TD
    Start["明确插件需求"] --> Q1{"是否需要自定义视觉样式、\n复杂交互、悬浮窗或调用 se.host 全量能力？"}
    Q1 -- "否（仅简单表单/按钮/列表）" --> UiTree["选用 kind: uiTree\n纯 Rust 声明式 UI 树，零前端构建"]
    Q1 -- "是（绝大多数插件推荐）" --> Web["选用 kind: web\n独立前端包 (React/Vue/原生 JS) + window.se SDK"]
    Web --> Q2{"是否只需要调用宿主已有能力\n（项目/终端/Git/文件/ACP/主题/浮窗等）？"}
    Q2 -- "是（纯前端逻辑插件）" --> MinCdylib["使用最小 Rust cdylib 壳（~30 行）\n打包 .seplugin，所有业务写在 ui/ 中"]
    Q2 -- "否（需原生计算/本地协议/受控后台常驻进程）" --> Q3{"是否需要独立长驻服务\n（如本地 HTTP/WS 守护进程）？"}
    Q3 -- "否" --> CustomCdylib["在 Rust cdylib 中实现 on_command / on_service_call\n前端通过 se.invoke() 调用"]
    Q3 -- "是" --> Sidecar["Rust cdylib + contributes.processes 受管子进程\n前端经 se.invoke() 获取端口/令牌后通信"]
```

### 1.2 三种插件形态对照

| 插件形态 | 视图类型 | Rust `cdylib` | 受管子进程 (`processes`) | 适用场景 | 仓库参考实现 |
|---|---|---|---|---|---|
| **声明式 UI 插件** | `kind: "uiTree"`（默认） | 必须（渲染 `UiTree`） | 可选 | 轻量计数器、开关面板、简单状态展示 | `src-tauri/crates/se-plugin-example/`（`example.counter` 视图） |
| **纯前端 Web 插件** | `kind: "web"` | **当前仍需最小空壳**（见下方说明） | 不需要 | 桌面悬浮球/工具栏、快捷终端启动器、Git/文件/ACP 增强面板、主题工具 | 同下，删去 `processes` 即可 |
| **全栈 Web + Sidecar 插件** | `kind: "web"` | 必须（管理命令与进程桥接） | 必须（`se.host.process`） | 需要独立长驻守护进程、高并发 WS 流或复杂本地后台任务的插件 | `src-tauri/crates/qin-board-plugin/`（生产级参考） |

> **关键事实（纯静态 UI 插件怎么写）**：  
> `se-plugin-protocol` 的 `validate_package_descriptor`（以及 `src/shared/types/plugin-web.types.ts` 的 `parsePackageDescriptor`）强制校验 `package.json` 中的 `native` 映射非空且对应当前架构的动态库文件存在。因此，即使你的业务逻辑 100% 写在前端 `ui/` 中（完全依赖 `se.host.*`、`se.window.*`、`se.storage.*`），仍需附带一个约 30 行的最小 Rust `cdylib` 入口壳实现 `PluginV1`（导出 `se_plugin_entry_v1` 并嵌入 `manifest.json`）。

### 1.3 最小 Rust `cdylib` 入口壳模板（纯前端插件直接复用）

```rust
// src/lib.rs — 纯前端 Web 插件的最小 ABI v1 入口壳
use se_plugin_abi::*;

pub const MANIFEST: &[u8] = include_bytes!("manifest.json");

pub struct MinimalWebPlugin;

impl PluginV1 for MinimalWebPlugin {
    fn manifest() -> &'static [u8] {
        MANIFEST
    }
    fn create(_host: Host, _activation_json: &[u8]) -> Result<Self, SeStatus> {
        Ok(Self)
    }
}

static API: SePluginApiV1 = SePluginApiV1 {
    abi_version: SEP_ABI_VERSION,
    struct_size: std::mem::size_of::<SePluginApiV1>() as u32,
    manifest: Some(export::manifest::<MinimalWebPlugin>),
    create: Some(export::create::<MinimalWebPlugin>),
    render_view: Some(export::render_view::<MinimalWebPlugin>),
    on_action: Some(export::on_action::<MinimalWebPlugin>),
    on_command: Some(export::on_command::<MinimalWebPlugin>),
    on_config_changed: Some(export::on_config_changed::<MinimalWebPlugin>),
    on_service_call: Some(export::on_service_call::<MinimalWebPlugin>),
    destroy: Some(export::destroy::<MinimalWebPlugin>),
};

#[no_mangle]
pub unsafe extern "C" fn se_plugin_entry_v1(
    min: u32,
    max: u32,
    out: *mut *const SePluginApiV1,
) -> SeStatus {
    export::boundary(|| unsafe { export::entry(min, max, out, &API) })
}
```

### 1.4 仓库内权威参考路径

- **生产级完整插件参考**：`src-tauri/crates/qin-board-plugin/`
  - 清单：`src-tauri/crates/qin-board-plugin/src/manifest.json`
  - 原生入口：`src-tauri/crates/qin-board-plugin/src/lib.rs`、`src/plugin.rs`
  - 打包器：`src-tauri/crates/qin-board-plugin/src/bin/qin-board-pack.rs` 与 `scripts/build-qin-board-plugin.sh`
  - 悬浮窗实战组件：`src-tauri/crates/qin-board-plugin/ui-src/src/components/CommanderPetWidget.tsx`
  - 存储乐观锁封装：`src-tauri/crates/qin-board-plugin/ui-src/src/core/prefs-store.ts`
  - 浮窗 CSS / 视口避坑：`src-tauri/crates/qin-board-plugin/ui-src/src/index.css`、`src/core/viewport.ts`
- **多特性官方示例插件**：`src-tauri/crates/se-plugin-example/`（同时演示 `uiTree` + `web` + `configuration` + `statusItems` + `eventSubscriptions` + `processes`）

---

## 2. 插件包格式（`.seplugin`）与 `manifest.json` 完整契约

### 2.1 `.seplugin` 归档目录结构

`.seplugin` 是一个标准 **ZIP 归档**（推荐无压缩 Stored ZIP，参考 `qin-board-pack.rs`），所有文件路径必须为可移植 ASCII 相对路径（禁止符号链接、禁止 `..`、禁止 `\`、禁止保留名如 `__se__` / Windows 设备名）：

```text
my-plugin.seplugin (ZIP)
├── package.json                                  # 必填：包描述与全量文件 SHA-256 清单
├── manifest.json                                 # 必填：插件元数据、贡献点与权限声明
├── native/
│   ├── aarch64-apple-darwin/
│   │   └── libmy_plugin.dylib                    # 必填：与 package.json.native[target] 一致
│   └── my-plugin-service                         # 可选：contributes.processes 声明的受管二进制
└── ui/                                           # 必填目录前缀（package.json.ui 固定为 "ui"）
    ├── index.html                                # 与 views[].entry 对应
    ├── assets/
    │   ├── index.js
    │   └── index.css
    └── ...
```

#### `package.json` 契约与归档硬限制

```json
{
  "schemaVersion": 1,
  "native": {
    "aarch64-apple-darwin": "native/aarch64-apple-darwin/libmy_plugin.dylib"
  },
  "ui": "ui",
  "files": [
    { "path": "manifest.json", "size": 1234, "sha256": "<64位小写十六进制>" },
    { "path": "native/aarch64-apple-darwin/libmy_plugin.dylib", "size": 245760, "sha256": "..." },
    { "path": "ui/index.html", "size": 512, "sha256": "..." }
  ]
}
```

校验规则（来源：`src/shared/types/plugin-web.types.ts`、`src-tauri/crates/se-plugin-protocol/src/package.rs`）：
- `schemaVersion` 必须为 `1`；`ui` 必须固定为 `"ui"`；`native` 至少包含 1 个有效 target triple（≥3 段 `-` 分隔，如 `aarch64-apple-darwin`、`x86_64-unknown-linux-gnu`），且路径必须以 `native/<target>/` 开头并出现在 `files` 清单中。
- `files` 必须列出归档内除 `package.json` 外的**所有文件**（只能以 `manifest.json`、`native/` 或 `ui/` 开头），逐个核验 `size` 与 `sha256`；校验失败返回 `PLUGIN_PACKAGE_INTEGRITY` 或 `PLUGIN_INVALID_PACKAGE`。
- **大小与数量上限**：
  - 归档总大小 `PLUGIN_PACKAGE_ARCHIVE_MAX_BYTES`：**128 MiB**
  - 解压后总大小 `PLUGIN_PACKAGE_EXPANDED_MAX_BYTES`：**256 MiB**
  - 文件条目数 `PLUGIN_PACKAGE_ENTRIES_MAX`：**2048**
  - 单个原生文件 `PLUGIN_PACKAGE_NATIVE_MAX_BYTES`：**64 MiB**
  - 单个 UI 静态资源 `PLUGIN_WEB_ASSET_MAX_BYTES`：**4 MiB**（Base64 响应上限 **6 MiB**）
  - `package.json` / `manifest.json` 单文件 `PLUGIN_PACKAGE_DESCRIPTOR_MAX_BYTES`：**256 KiB**

#### 标准构建打包流程（参考 `scripts/build-qin-board-plugin.sh`）

```bash
# 1. 构建前端静态资源至独立输出目录（Vite base 必须使用相对路径 "./"）
bunx vite build --config src-tauri/crates/my-plugin/vite.config.ts

# 2. 编译 Rust cdylib（及可选 sidecar / packer）
cargo build --manifest-path src-tauri/Cargo.toml -p my-plugin --release --lib --bins

# 3. 获取宿主机 Rust target triple 并打包 .seplugin（自动计算全量 SHA-256 与 package.json）
triple="$(rustc -vV | awk '/^host:/ {print $2}')"
./src-tauri/target/release/my-plugin-pack \
  --manifest src-tauri/crates/my-plugin/src/manifest.json \
  --target "$triple" \
  --native "src-tauri/target/release/libmy_plugin.dylib" \
  --ui "src-tauri/target/my-plugin/ui-dist" \
  --out "src-tauri/target/my-plugin/my-plugin.seplugin"
```

---

### 2.2 `manifest.json` 完整字段契约

所有字段严格遵循 `parseManifest`（`src/shared/types/plugin.types.ts`），**禁止包含未声明的额外字段**（所有 parser 均采用严格键白名单，多出未知键会直接拒绝加载）。整体 JSON 体积不得超过 `PLUGIN_JSON_MAX_BYTES`（256 KiB）。

| 字段路径 | 必填 | 类型与约束 | 说明 |
|---|---|---|---|
| `schemaVersion` | 是 | 字面量 `1` | 协议版本号 |
| `id` | 是 | `string`（1..=128，`^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$`） | 全局唯一反向域名 ID，至少 2 段（如 `org.example.quick-ball`） |
| `name` | 是 | `string`（1..=128） | 展示名称 |
| `version` | 是 | `string`（标准 SemVer，如 `0.1.0`） | 插件版本号 |
| `abi` | 是 | `{ min: number, max: number }` | 宿主 ABI 兼容范围，当前为 `{ "min": 1, "max": 1 }` |
| `contributes.commands` | 是 | `PluginCommand[]`（≤64，可为空数组 `[]`） | `{ id, title, description? }`，`id` 匹配 `^[A-Za-z0-9][A-Za-z0-9._-]*$` 且唯一 |
| `contributes.configuration` | 是 | `{ title: string, properties: Record<string, ConfigurationProperty> }` | `properties` ≤64 项；属性类型限 `'string' \| 'number' \| 'boolean'`，必填 `type`/`title`/`description`/`default`，可选 `enum`/`enumLabels`/`minLength`/`maxLength`/`minimum`/`maximum` |
| `contributes.views` | 是 | `PluginView[]`（≤8，且 `location: "sidebar"` ≤2） | 见下表 |
| `contributes.eventSubscriptions` | 否 | `PluginEventSubscription[]`（≤16） | `{ id, topic, scope }`；要求 `services.requires` 同时含 `se.host.context` 与 `se.host.events` |
| `contributes.menus` | 否 | `PluginMenu[]`（≤32） | `{ id, location, commandId, order? (-100..100), when? }`；`location` ∈ `terminal.tab \| terminal.context \| project.context \| agentSession.context`；`commandId` 必须存在于 `commands` |
| `contributes.keybindings` | 否 | `PluginKeybinding[]`（≤16） | `{ id, commandId, key, mac?, when? }`；修饰键顺序固定 `ctrl+cmd+shift+alt+<key>` 且须含 `ctrl` 或 `cmd`；`when` 禁止设 `textInput.focused: true` 或 `terminal.focused: true` |
| `contributes.statusItems` | 否 | `PluginStatusItem[]`（≤2） | `{ id, label, location: "statusBar", scope, commandId?, order? (-100..100) }`；要求 `services.requires` 含 `se.host.status` |
| `contributes.processes` | 否 | `PluginManagedProcess[]`（≤4） | `{ id, command, args? (≤64), env? (≤64), cwd?, autostart?, restart? }`；要求 `services.requires` 含 `se.host.process`；`cwd` 仅允许 `"package"`、`"profileData"` 或绝对路径；`restart` ∈ `"never" \| "on-failure" \| "always"`（默认 `"on-failure"`） |
| `services.provides` | 是 | `PluginService[]`（≤32，可为 `[]`） | `{ name, version }`；**禁止**以 `se.host.` 开头 |
| `services.requires` | 是 | `PluginService[]`（≤32，可为 `[]`） | 声明依赖的宿主服务（见下表），`version` 固定为 `1` |

#### `contributes.views[]` 细分规则

- 公共字段：`id`（唯一局部 ID）、`title`（1..=128）、`location`（`"sidebar"` 或 `"panel"`）、`icon?`（可选，仅允许 `src/shared/plugin-fixtures/view-icons.json` 中的 24 个图标名之一：`puzzle`, `calculator`, `chart-bar`, `terminal`, `database`, `cloud`, `git-branch`, `bug`, `book-open`, `bell`, `calendar`, `clock`, `folder`, `globe`, `key`, `list-checks`, `message-square`, `package`, `play`, `rocket`, `search`, `settings`, `shield`, `wrench`）。
- **`kind: "uiTree"`（或不填 `kind`）**：禁止声明 `entry` 与 `allow`。
- **`kind: "web"`**：**必须**声明 `entry`（相对 `ui/` 的 `.html` 文件路径，同插件内大小写不敏感唯一）与 `allow`（权限数组）。

#### `contributes.eventSubscriptions[].topic` 与 `when` 枚举

- `HOST_EVENT_TOPICS`（5 项）：`project.activeChanged`（**强制 `scope: "window"`**）、`terminal.created`、`terminal.closed`、`terminal.activeChanged`、`agent.session.stateChanged`（后 4 项可选 `scope: "window" | "activeProject"`）。
- `HostWhen` 布尔谓词键：`project.exists`、`terminal.exists`、`agentSession.exists`、`textInput.focused`、`terminal.focused`。

---

### 2.3 权限声明 `views[].allow` 与宿主服务依赖对照表

遵循**最小权限原则**：WebView 调用被拒绝的方法会直接收到 `PLUGIN_UI_FORBIDDEN`。此外，`parseManifest` 会强制校验 `allow` 与 `services.requires` 的对应关系——漏写 `services.requires` 将导致清单加载失败！

| `views[].allow` 枚举值 | 授权的 `window.se` 方法 | 必须在 `services.requires` 声明的宿主服务（`version: 1`） |
|---|---|---|
| `commands` | `se.invoke(command, args)` | （无需额外宿主服务） |
| `view.dispatch` | `se.view.dispatch(action, payload)` | `se.host.ui` |
| `config.read` | `se.config.get()`、`se.config.onChange` | （无需额外宿主服务） |
| `config.write` | `se.config.set(params)` | （无需额外宿主服务） |
| `context.read` | `se.context.snapshot(params)` | `se.host.context` |
| `context.events` | `se.context.onEvent(subscriptionId, cb)` | `se.host.events`（配合 `eventSubscriptions` 还需 `se.host.context`） |
| `storage.read` | `se.storage.get(params)` | `se.host.storage` |
| `storage.write` | `se.storage.set(params)`、`se.storage.delete(params)` | `se.host.storage` |
| `feedback` | `se.feedback.notify` / `notification.*` / `progress` | `se.host.feedback` |

> **说明**：
> - `se.theme.*`、`se.window.*`（桌面端）与 `se.host.{capabilities, invoke, subscribe}` 由宿主独立门控（`se.host.invoke` 受能力目录的 `confirm` / `exposure` 策略保护），无需放入 `views[].allow`。
> - 合法的 8 个宿主服务（`HOST_SERVICE_NAMES`）：`se.host.context`、`se.host.events`、`se.host.storage`、`se.host.feedback`、`se.host.status`、`se.host.ui`、`se.host.wake`、`se.host.process`。注意 `se.host.secrets` 为保留不可用名称，声明它会导致无法激活。

---

### 2.4 可直接复制的 `manifest.json` 模板

#### 模板 A：最小可用 Web 插件（纯前端 + 宿主能力网关 + 持久化配置）

```json
{
  "schemaVersion": 1,
  "id": "org.example.quick-launcher",
  "name": "快捷终端悬浮球",
  "version": "0.1.0",
  "abi": { "min": 1, "max": 1 },
  "contributes": {
    "commands": [],
    "configuration": {
      "title": "快捷终端设置",
      "properties": {}
    },
    "views": [
      {
        "id": "launcher",
        "title": "快捷启动",
        "kind": "web",
        "entry": "index.html",
        "location": "sidebar",
        "icon": "terminal",
        "allow": [
          "context.read",
          "storage.read",
          "storage.write",
          "feedback"
        ]
      }
    ]
  },
  "services": {
    "provides": [],
    "requires": [
      { "name": "se.host.context", "version": 1 },
      { "name": "se.host.storage", "version": 1 },
      { "name": "se.host.feedback", "version": 1 }
    ]
  }
}
```

#### 模板 B：全特性插件（Web 视图 + 命令 + 配置 + 事件 + 菜单 + 快捷键 + 状态栏 + 受管子进程）

```json
{
  "schemaVersion": 1,
  "id": "org.example.workspace-suite",
  "name": "工作区增强套件",
  "version": "1.0.0",
  "abi": { "min": 1, "max": 1 },
  "contributes": {
    "commands": [
      { "id": "endpoint", "title": "读取受管服务端点" },
      { "id": "open-quick-shell", "title": "在当前项目打开终端", "description": "快速创建项目终端" }
    ],
    "configuration": {
      "title": "套件设置",
      "properties": {
        "autoOpenBall": {
          "type": "boolean",
          "title": "启动时打开悬浮球",
          "description": "在桌面端自动显示常驻快捷悬浮球",
          "default": true
        },
        "pollIntervalSec": {
          "type": "number",
          "title": "轮询间隔（秒）",
          "description": "后台刷新周期",
          "default": 5,
          "minimum": 1,
          "maximum": 60
        },
        "themeMode": {
          "type": "string",
          "title": "样式风格",
          "description": "悬浮球外观主题",
          "default": "compact",
          "enum": ["compact", "detailed"],
          "enumLabels": ["紧凑模式", "详情模式"]
        }
      }
    },
    "views": [
      {
        "id": "main",
        "title": "工作区套件",
        "kind": "web",
        "entry": "index.html",
        "location": "sidebar",
        "icon": "rocket",
        "allow": [
          "commands",
          "view.dispatch",
          "config.read",
          "config.write",
          "context.read",
          "context.events",
          "storage.read",
          "storage.write",
          "feedback"
        ]
      }
    ],
    "eventSubscriptions": [
      { "id": "project", "topic": "project.activeChanged", "scope": "window" },
      { "id": "term-created", "topic": "terminal.created", "scope": "activeProject" }
    ],
    "menus": [
      {
        "id": "proj-shell",
        "location": "project.context",
        "commandId": "open-quick-shell",
        "order": 10,
        "when": { "project.exists": true }
      }
    ],
    "keybindings": [
      {
        "id": "kb-quick-shell",
        "commandId": "open-quick-shell",
        "key": "ctrl+shift+k",
        "mac": "cmd+shift+k",
        "when": { "project.exists": true }
      }
    ],
    "statusItems": [
      {
        "id": "suite-status",
        "label": "工作区套件状态",
        "location": "statusBar",
        "scope": "window",
        "commandId": "open-quick-shell",
        "order": 10
      }
    ],
    "processes": [
      {
        "id": "suite-daemon",
        "command": "native/suite-daemon",
        "args": ["--port", "0"],
        "env": { "RUST_LOG": "info" },
        "cwd": "profileData",
        "autostart": true,
        "restart": "always"
      }
    ]
  },
  "services": {
    "provides": [],
    "requires": [
      { "name": "se.host.context", "version": 1 },
      { "name": "se.host.events", "version": 1 },
      { "name": "se.host.storage", "version": 1 },
      { "name": "se.host.feedback", "version": 1 },
      { "name": "se.host.status", "version": 1 },
      { "name": "se.host.ui", "version": 1 },
      { "name": "se.host.process", "version": 1 }
    ]
  }
}
```

### 2.5 附录：`UiTree` 节点与 `PluginState` 生命周期

- **`UiNode` 支持的 10 种节点**（仅 `kind: "uiTree"` 使用，来源 `src/shared/types/plugin.types.ts`）：
  `column`、`row`（`gap`: `none|xs|sm|md|lg`、`align`: `start|center|end|stretch`）、`text`（`tone`: `default|muted|danger`、`wrap`）、`heading`（`level`: `1|2|3`）、`button`（`variant`: `default|secondary|outline|destructive`、`actionId`）、`input`、`toggle`、`select`、`list`、`divider`。
- **插件生命周期状态（`PluginState`）**：
  `installed` → `pending` → `activating` → `active`（可转为 `reloading` / `disabled` / `failed` / `quarantined`）。插件崩溃超限进入 `quarantined` 时会自动销毁该插件拥有的所有悬浮窗。

---

## 3. 运行时架构与四端兼容

### 3.1 沙箱通信架构与运行配额

每个 `kind: "web"` 视图运行在受限 `<iframe>` 中，宿主向页面注入经典脚本 `se-plugin-ui.js`（无外部依赖、无 Tauri 注入、无父 DOM 访问权），通过 URL hash 片段传递会话凭据（`#sessionId=...&nonce=...&parentOrigin=...&embedded=1&desktopWindow=1`，fragment 不会随 HTTP 请求或 Referer 泄露），再以 `window.parent.postMessage` 完成 `se-plugin-ui` v1 握手。

核心运行配额（`PLUGIN_WEB_LIMITS`，来源 `src/shared/types/plugin-web.types.ts` 与 `se-plugin-ui.js`）：
- **会话上限**：全局最多 `16` 个 WebView 会话，单插件最多 `8` 个，单视图最多 `6` 个（空闲会话可被自动回收）。
- **租约与心跳**：租约 `15000 ms`，宿主前台轮询 `250 ms`（隐藏态暂停轮询），连续失败退避 `500 → 1000 → 2000 → 4000 ms`。
- **请求限流与超时**：单会话并发挂起请求 ≤ `32`（超出抛 `PLUGIN_UI_RATE_LIMITED`）；令牌桶限流 `20 ops/s`、突发 `40`；单请求超时 `30000 ms`（超时抛 `PLUGIN_TIMEOUT`，注意变更可能已在服务端提交）；握手超时 `20000 ms`（`PLUGIN_UI_HANDSHAKE_TIMEOUT`）。
- **单消息体积**：`postMessage` 外层信封 ≤ `256 KiB`，单次 `params` ≤ `64 KiB`（超出抛 `PLUGIN_INVALID_REQUEST`）。

### 3.2 四端能力矩阵

| 能力维度 | Tauri 桌面端（本机） | 桌面共享远控（Browser 连本机） | `se-server` 独立服务 | iOS Se Remote（内嵌插件页） |
|---|---|---|---|---|
| `se.invoke` / `se.config` / `se.storage` / `se.context` / `se.feedback` / `se.theme` | 支持 | 支持 | 支持 | 支持 |
| `se.host.{capabilities, invoke, subscribe}` | 全量支持（Group A/B/C） | 支持（受远端网关与当前客户端能力约束） | 支持服务端与前端路由能力 | 支持（受远端网关约束） |
| `window.se.window.*`（原生透明悬浮窗、击穿、原生菜单） | **支持**（URL hash 带 `desktopWindow=1`） | **不提供**（`window.se.window` 为 `undefined`） | **不提供** | **不提供** |
| `window.se.host.embedded` / `data-se-embedded="1"` | `false` | `false` | `false` | **`true`**（原生层已提供标题/返回栏，插件应隐藏冗余顶栏） |
| 后台恢复事件 `se:app-resume` | 正常视口事件 | 正常视口事件 | 正常视口事件 | 宿主转发 `{ type: 'se:app-resume' }` 通知插件重连 Socket |

### 3.3 特征探测规范（严禁直接假设桌面环境）

> **极其重要的陷阱**：核对 `src/renderer/features/plugins/web/shim/se-plugin-ui.js` 第 275 行可知，运行时 shim 当前将 `window.se.host.platform` 设置为 `isEmbedded ? 'ios' : 'web'`（桌面端同样为 `'web'`）。**切勿使用 `se.host.platform === 'desktop'` 判断桌面端！** 必须始终对具体 API 做特征探测：

```ts
// 正确的跨端特征探测写法
export function detectRuntimeCapabilities() {
  const se = typeof window !== 'undefined' ? window.se : undefined
  const win = se?.window

  return {
    // 仅 Tauri 桌面宿主会注入 window.se.window
    hasFloatingWindow: typeof win?.openFloating === 'function',
    hasDynamicBounds: typeof win?.setBounds === 'function',
    hasHitRects: typeof win?.setHitRects === 'function',
    hasNativePopupMenu: typeof win?.popupMenu === 'function',
    // iOS 嵌入式外壳检测（三重信号，任一为真即紧凑嵌入态）
    isEmbeddedShell:
      se?.host?.embedded === true ||
      document.documentElement.dataset.seEmbedded === '1'
  }
}

// iOS 挂起恢复时重探连接 / 刷新状态
window.addEventListener('message', (event) => {
  if (event.data && typeof event.data === 'object' && event.data.type === 'se:app-resume') {
    void refreshPluginState()
  }
})
```

---

## 4. `window.se` SDK 完整参考

类型声明文件位于 `src/renderer/features/plugins/sdk/se-plugin-sdk.d.ts`，运行时实现位于 `src/renderer/features/plugins/web/shim/se-plugin-ui.js`。所有异步方法内部都会自动 `await se.ready`。

### 4.1 握手与插件自有命令：`se.ready` / `se.invoke`

```ts
// 等待宿主机握手完成（含首帧主题变量注入）
await window.se.ready

// 调用本插件 Rust cdylib 的 on_command（需 views[].allow 含 "commands"）
const ep = await window.se.invoke<{ ready: boolean; port?: number; token?: string }>(
  'endpoint',
  {}
)
```

### 4.2 视图派发与失效监听：`se.view` / `se.ui`

```ts
// 向原生插件发送视图动作（需 allow 含 "view.dispatch" 且 requires 含 "se.host.ui"）
await window.se.view.dispatch('refresh', { force: true })

// 监听原生侧推送的消息（se.host.ui:postMessage）
const stopMsg = window.se.ui.onMessage((payload) => {
  console.log('native message:', payload)
})

// 监听视图失效事件：
// - code === 'PLUGIN_UI_INVALIDATED' 表示提示刷新，会话仍有效
// - 其他 code 表示生命周期撤销（如重载/禁用），shim 会自动 teardown 会话
const stopInv = window.se.view.onInvalidate((payload) => {
  if (payload?.code === 'PLUGIN_UI_INVALIDATED') {
    void reloadData()
  }
})

// 监听事件队列溢出后的全量重同步通知
const stopResync = window.se.ui.onResyncRequired(() => {
  void fullResync()
})
```

### 4.3 配置读写：`se.config`

```ts
// 读取当前生效配置快照（需 allow 含 "config.read"）
const cfg = await window.se.config.get<{
  revision: number
  values: Record<string, string | number | boolean>
}>()

// 修改配置（需 allow 含 "config.write"，建议携带 expectedRevision）
await window.se.config.set({
  expectedRevision: cfg.revision,
  values: { autoOpenBall: true }
})

// 订阅配置变更
const stopCfg = window.se.config.onChange((next) => {
  applyConfig(next)
})
```

### 4.4 宿主上下文与声明式事件：`se.context`

```ts
// 获取当前窗口或活动项目的上下文快照（需 allow 含 "context.read"）
const snap = await window.se.context.snapshot<{
  contextRevision: number
  context: {
    activeProject: { id: string; name: string; path: string } | null
    projectIds: string[]
    activeTerminalId: string | null
    activeSessionId: string | null
    terminals: Array<{ id: string; ptyId: string | null; projectId: string | null }>
    focus: { textInput: boolean; terminal: boolean }
  }
}>({ scope: 'window' })

// 订阅 manifest.json 中 contributes.eventSubscriptions 声明的 subscriptionId
// （需 allow 含 "context.events"）
const stopEvt = window.se.context.onEvent('project', (event) => {
  console.log('active project changed:', event)
})
```

### 4.5 主题同步：`se.theme`

握手成功时，shim 会自动把宿主当前主题的 **20 个标准 CSS 变量**（`--background`, `--foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--accent`, `--accent-foreground`, `--destructive`, `--destructive-foreground`, `--border`, `--input`, `--ring`, `--radius`）以及 `--se-font-family`、`--se-font-size` 写入 `document.documentElement.style`，并同步 `data-se-theme="dark" | "light"` 与 `color-scheme`。

```ts
const initialTheme = window.se.theme.current ?? (await window.se.theme.get())
document.documentElement.dataset.appearance = initialTheme.appearance

const stopTheme = window.se.theme.onChange((theme) => {
  document.documentElement.dataset.appearance = theme.appearance
})
```

### 4.6 通知与进度反馈：`se.feedback`

需要 `allow` 包含 `"feedback"` 且 `services.requires` 包含 `se.host.feedback`。单插件同时最多保有 `8` 条通知、`2` 条进度记录（超限会被拒绝）。

```ts
// 发送或更新通知（支持可选操作按钮与 OS 系统通知镜像）
await window.se.feedback.notify({
  id: 'task-done',
  severity: 'success', // 'info' | 'success' | 'warning' | 'error'
  title: '构建完成',
  message: '产物已就绪',
  ttlMs: 6000,
  osNotify: true,
  target: { viewId: 'main', eventKind: 'bg_task' }, // eventKind: 'p0' | 'turn_done' | 'bg_task' | 'digest'
  actions: [{ label: '查看详情', commandId: 'open-board', args: {} }] // 最多 2 个
})

// 关闭通知
await window.se.feedback.notification.close({ id: 'task-done' })

// 上报长任务进度
await window.se.feedback.progress({
  id: 'sync-job',
  title: '正在同步索引',
  state: 'running', // 'running' | 'completed' | 'failed' | 'cancelled'
  fraction: 0.45
})
```

### 4.7 持久化存储与乐观锁并发范式：`se.storage`

> **运行时协议关键说明**：
> - `se-plugin-host/src/storage.rs` 与 `plugin-host.types.ts` 定义的真实 `scope` 枚举为 **`'profile'`（当前用户/插件全局命名空间）** 与 **`'project'`（按项目隔离，必须同时传 `projectId`；`'profile'` 禁止传 `projectId`）**。注意：`se-plugin-sdk.d.ts` 中暂标注为 `'plugin' | 'project'`，实际编码时**请以运行时协议 `'profile' | 'project'` 为准**！
> - `set` / `delete` **必须携带 `expectedRevision`**（首次写入新命名空间传 `0`，或先 `get` 读取当前 `revision`）；`requestId` 由 `se-plugin-ui.js` 自动补全。
> - **配额与持久性**：每插件最多 `256` 个键、单值序列化 ≤ `64 KiB`、插件总存储 ≤ `1 MiB`（超限返回 `PLUGIN_QUOTA_EXCEEDED`）；存储目录独立于安装目录，**卸载重装后数据保留**。
> - 同一个命名空间（例如 `'profile'`）下所有 key 共享同一个递增 `revision`，任何 key 的写入都会推进该命名空间的 `revision`，因此写入不同 key 时也可能触发 `PLUGIN_STORAGE_CONFLICT`——**必须做 CAS 重试**！

```ts
// 生产级 se.storage 读写封装（含串行写队列 + 乐观锁 PLUGIN_STORAGE_CONFLICT 重试）
interface StorageGetReply<T> {
  found: boolean
  value?: T
  revision: number
}

interface StorageWriteReply {
  revision: number
}

export function createScopedStorage<T extends Record<string, unknown>>(
  key: string,
  options: { scope: 'profile' } | { scope: 'project'; projectId: string },
  mergePatch: (latest: T, patch: Partial<T>) => T,
  defaultValue: () => T
) {
  let cachedRevision: number | null = null
  let writeQueue: Promise<void> = Promise.resolve()

  const baseParams =
    options.scope === 'project'
      ? { scope: 'project' as const, projectId: options.projectId, key }
      : { scope: 'profile' as const, key }

  async function readLatest(): Promise<{ value: T; revision: number }> {
    const res = (await window.se.storage.get(baseParams as never)) as unknown as StorageGetReply<T>
    cachedRevision = res.revision
    return {
      value: res.found && res.value ? res.value : defaultValue(),
      revision: res.revision
    }
  }

  function update(patch: Partial<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const current = await readLatest()
      let nextValue = mergePatch(current.value, patch)
      let expectedRevision = cachedRevision ?? current.revision

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const reply = (await window.se.storage.set({
            ...baseParams,
            value: nextValue,
            expectedRevision
          } as never)) as unknown as StorageWriteReply
          cachedRevision = reply.revision
          return nextValue
        } catch (err: unknown) {
          const code = (err as { code?: string })?.code
          if (code !== 'PLUGIN_STORAGE_CONFLICT' || attempt === 2) throw err
          // 冲突时重新拉取最新值和最新 revision，合并补丁后重试
          const refreshed = await readLatest()
          nextValue = mergePatch(refreshed.value, patch)
          expectedRevision = refreshed.revision
        }
      }
      return nextValue
    }

    const p = writeQueue.then(run, run)
    writeQueue = p.then(
      () => {},
      () => {}
    )
    return p
  }

  return { readLatest, update }
}
```

---

## 5. 原生悬浮窗原语（Desktop Floating Window Primitives）完整实战

桌面端通过 `window.se.window` 提供原生无边框、透明、置顶、不占任务栏的悬浮子窗能力（源码：`src-tauri/src/plugin_commands.rs`、`src-tauri/src/plugin_window_hit_test.rs`、`src/renderer/lib/plugin-window-api.ts`）。

> 权限与隔离保证：悬浮窗路由固定为 `tauri-index.html#/plugin-floating?...`，桥接层自动注入当前会话的 `pluginId`/`viewId`/`generation` 并忽略插件伪造的身份字段；插件被禁用、重载、卸载或主窗口销毁时，宿主会自动清理其所有悬浮窗、击穿轮询状态与挂起菜单。

### 5.1 原语一：同插件多悬浮子窗（`openFloating` / `closeFloating`）

- **实例 `id` 命名规则**：
  - 允许字符：`^[A-Za-z0-9_-]{1,64}$`（`FLOATING_ID_MAX = 64`）。
  - 省略 `id` 或传 `"floating"` 时，窗口 label 为兼容默认值 `"plugin-floating"`。
  - 传入命名 `id`（如 `"quick-ball"`、`"mini-panel"`）时，宿主生成确定性安全 label：`plugin-floating--<sha256(pluginId)前8位hex>--<id>`。
- **数量与尺寸上限**：
  - 单插件上限 `FLOATING_MAX_PER_PLUGIN = 4`，宿主全局上限 `FLOATING_MAX_TOTAL = 8`。
  - 尺寸钳制：`FLOATING_MIN_SIZE = 48`、`FLOATING_MAX_SIZE = 640`（逻辑像素），默认 `240 × 220`。
  - 坐标自动钳制到目标显示器（或主显示器）可用工作区内；未传 `(x, y)` 时默认贴主屏右下角留 `24 px` 边距（`FLOATING_MARGIN = 24`）。
- **同插件原地更新复用**：当同一插件再次用相同 `id` 调用 `openFloating` 时，宿主会**原地更新**尺寸、位置、置顶、穿透与 URL（路由未变时甚至不刷新 WebView），避免 macOS Cocoa 异步销毁导致的幽灵窗口与闪烁。

```ts
// 打开独立命名的透明置顶悬浮球（前端通过 ?view=ball 路由区分主面板与悬浮球）
if (typeof window.se?.window?.openFloating === 'function') {
  const res = await window.se.window.openFloating({
    id: 'quick-ball',
    entry: 'index.html?view=ball', // 相对 ui/ 目录，支持 ?query，禁止 .. / \ ://
    width: 96,
    height: 96,
    transparent: true,
    alwaysOnTop: true,
    clickThrough: false
  })
  // res => { opened: true, label: "plugin-floating--a1b2c3d4--quick-ball", id: "quick-ball", width: 96, height: 96 }
}

// 聚焦主窗口（并向主窗口广播 plugin:focus-main 事件）
await window.se?.window?.focusMain?.({ sessionId: 'optional-session-id' })

// 发起原生无边框拖拽（配合 >5px 移动阈值区分点击与拖拽）
await window.se?.window?.startDragging?.() // 在子窗内省略 id 默认作用于当前浮窗

// 关闭指定子窗（在浮窗内省略 id 关闭自身；在主面板省略 id 关闭默认 "floating"）
await window.se?.window?.closeFloating?.({ id: 'quick-ball' })
```

---

### 5.2 原语二：锚点动态扩窗/缩窗（`setBounds`）与防漂移模式

悬浮球/桌宠在静止时应保持紧凑尺寸（如 `96×96`）减少桌面遮挡，在弹出气泡或快捷面板时动态扩窗（如 `236×184`），关闭后再缩回。

`setBounds({ width, height, x?, y?, anchor?, id? })`：
- `width`、`height` 必填且必须 `> 0`，自动钳制在 **`48..=640`** 逻辑像素。
- 返回实际生效的 `{ x, y, width, height }`。
- 宿主在底层强制先 `set_size` 再 `set_position`，规避 macOS Cocoa 默认左下角缩放锚点造成的原点偏移。
- 若省略 `x, y`，宿主按以下 **6 种 `anchor`（`BoundsAnchor`）** 自动推算新左上角坐标 `(new_x, new_y)`，使锚点在屏幕上纹丝不动：

| `anchor` | 锚定参考点 | 新原点计算公式（由 `(cur_x, cur_y, cur_w, cur_h)` → `(new_w, new_h)`） | 典型用途 |
|---|---|---|---|
| `top-left`（默认） | 左上角 | `(cur_x, cur_y)` | 向下/向右展开下拉面板 |
| `top-right` | 右上角 | `(cur_x + (cur_w - new_w), cur_y)` | 贴右边缘向左下展开 |
| `bottom-left` | 左下角 | `(cur_x, cur_y + (cur_h - new_h))` | 贴左下角向上展开 |
| `bottom-right` | 右下角 | `(cur_x + (cur_w - new_w), cur_y + (cur_h - new_h))` | 贴右下角向左上展开 |
| `bottom-center` | 底边中点 | `(cur_x + (cur_w - new_w) / 2, cur_y + (cur_h - new_h))` | 桌宠/悬浮球头顶弹气泡，脚底不动 |
| `center` | 中心点 | `(cur_x + (cur_w - new_w) / 2, cur_y + (cur_h - new_h) / 2)` | 悬浮球向四周居中展开轮盘菜单 |

#### 靠屏幕边缘防漂移实战代码（取自 `CommanderPetWidget.tsx`）

**问题原因**：当 `96×96` 悬浮球停在屏幕最右侧时，以 `bottom-center` 展开成 `236×184`，新窗口右边缘会超出屏幕而被工作区钳制向左推；如果收回时仅依赖 `bottom-center` 反算，悬浮球就会永久向左漂移！  
**解法**：展开前用 `getPosition()` 记下原始紧凑坐标 `compactOriginRef`，收回时显式传回 `(x, y)`；一旦用户手动拖动窗口，立即清空 `compactOriginRef`。

```ts
const compactOriginRef = useRef<{ x: number; y: number } | null>(null)

async function syncFloatingSize(expanded: boolean) {
  const win = window.se?.window
  if (typeof win?.setBounds !== 'function') return

  if (expanded && !compactOriginRef.current && typeof win.getPosition === 'function') {
    try {
      const pos = await win.getPosition()
      if (Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        compactOriginRef.current = { x: pos.x, y: pos.y }
      }
    } catch {
      /* 回退到纯锚点计算 */
    }
  }

  const savedOrigin = !expanded ? compactOriginRef.current : null
  if (!expanded) compactOriginRef.current = null

  const target = expanded
    ? { width: 236, height: 184, anchor: 'bottom-center' as const }
    : { width: 96, height: 96, anchor: 'bottom-center' as const }

  await win.setBounds(
    savedOrigin
      ? { ...target, x: savedOrigin.x, y: savedOrigin.y }
      : target
  )
}
```

---

### 5.3 原语三：像素级透明区域点击穿透（`setHitRects`）

透明窗口如果整体 `setIgnoreCursorEvents(true)`，在 macOS 上会收不到任何 DOM hover/click 事件；如果整体为 `false`，透明空白角会挡住底层应用。

Se Manager 在 `src-tauri/src/plugin_window_hit_test.rs` 内置了零权限区域击穿引擎：
- **原理**：当至少 1 个浮窗注册了非空 `rects` 时，宿主按需启动单个共享轻量轮询线程（活跃期 `35 ms`，鼠标静止 `400 ms` 后退避至 `120 ms`）。在 macOS 上直接读取 Cocoa `NSEvent.mouseLocation` 并按主屏高度翻转 Y 轴为顶左逻辑坐标，**无需请求“辅助功能”或“输入监控”系统权限**；仅当指针进出命中区域状态真正翻转时才调用 OS `set_ignore_cursor_events`。
- **调用签名**：`window.se.window.setHitRects(rects, windowId?)` → `{ active: boolean, count: number }`。
- **坐标系与限制**：`rects` 为窗口内局部逻辑像素坐标 `{ x, y, width, height }`（直接来自 `el.getBoundingClientRect()`，半开区间 `[x, x+width) × [y, y+height)`），最多 `MAX_HIT_RECTS = 32` 个矩形；传 `[]` 会关闭该窗口的击穿追踪。

```ts
// 生产级 ResizeObserver + rAF 节流 + 去重上报范式
function useHitRectSync(refs: Array<React.RefObject<HTMLElement | null>>, active: boolean) {
  const lastSignatureRef = useRef<string>('')
  const rafRef = useRef<number | null>(null)

  const flush = useCallback(() => {
    if (!active || typeof window.se?.window?.setHitRects !== 'function') return
    const vw = window.innerWidth
    const vh = window.innerHeight
    const rects = refs
      .map((r) => r.current?.getBoundingClientRect())
      .filter((r): r is DOMRect => Boolean(r && r.width > 0 && r.height > 0))
      .map((r) => {
        const x = Math.max(0, Math.floor(r.left))
        const y = Math.max(0, Math.floor(r.top))
        const right = Math.min(vw, Math.ceil(r.right))
        const bottom = Math.min(vh, Math.ceil(r.bottom))
        return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) }
      })
      .filter((r) => r.width > 0 && r.height > 0)

    // 关键守则：切勿在 0x0 瞬态帧发送空数组 []，否则会取消命中追踪或阻断拖拽
    if (rects.length === 0) return

    const sig = JSON.stringify(rects)
    if (sig === lastSignatureRef.current) return
    lastSignatureRef.current = sig
    void window.se.window.setHitRects(rects)
  }, [active, refs])

  const schedule = useCallback(() => {
    if (rafRef.current !== null) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      flush()
    })
  }, [flush])

  useEffect(() => {
    if (!active) return
    schedule()
    const ro = new ResizeObserver(schedule)
    refs.forEach((r) => r.current && ro.observe(r.current))
    window.addEventListener('resize', schedule)
    return () => {
      window.removeEventListener('resize', schedule)
      ro.disconnect()
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)
      // 关键守则：组件卸载/切换时仅重置去重缓存，不要调用 setHitRects([])
      lastSignatureRef.current = ''
    }
  }, [active, refs, schedule])
}
```

---

### 5.4 原语四：原生弹出菜单（`popupMenu`）

紧凑悬浮窗（例如 `96×96`）内绘制 DOM 右键菜单会被窗口边界裁切；调用 `popupMenu` 可直接弹出溢出窗口边界的 OS 原生上下文菜单。

> **运行时签名核对（重要）**：
> - `se-plugin-ui.js` 第 378 行的真实调用签名为 **`window.se.window.popupMenu(items, options?)`**，其中 `options` 为 `{ x?: number, y?: number, id?: string }`。
> - `plugin_commands.rs` 的真实返回值为 **`{ selected: boolean, actionId: string | null }`**（注意：`se-plugin-sdk.d.ts` 中历史声明的 `popupMenu({ items }) -> { selectedId }` 略有滞后，**请以 `se-plugin-ui.js` 与 `plugin-window-api.ts` 为准**）。
> - 硬限制：`POPUP_MENU_MAX_ITEMS = 64`、嵌套最大深度 `POPUP_MENU_MAX_DEPTH = 3`、单项文本/ID 长度 `1..=128` 字符（禁止控制字符）、用户无操作超时 `60s` 返回 `{ selected: false, actionId: null }`。

```ts
type NativePopupItem =
  | { kind?: 'item'; id: string; label: string; enabled?: boolean; checked?: boolean }
  | { kind: 'separator' }
  | { kind: 'submenu'; label: string; enabled?: boolean; items: NativePopupItem[] }

async function openContextMenu(e: React.MouseEvent, openDomFallback: () => void) {
  e.preventDefault()
  const popupMenu = window.se?.window?.popupMenu as
    | ((
        items: NativePopupItem[],
        options?: { x?: number; y?: number; id?: string }
      ) => Promise<{ selected: boolean; actionId: string | null }>)
    | undefined

  if (typeof popupMenu !== 'function') {
    openDomFallback() // Web / 远控 / iOS 或旧宿主自动回退到 DOM 菜单
    return
  }

  const items: NativePopupItem[] = [
    { kind: 'item', id: 'new-terminal', label: '在当前项目新建终端' },
    {
      kind: 'submenu',
      label: '快速切换风格',
      items: [
        { kind: 'item', id: 'style:compact', label: '紧凑模式', checked: true },
        { kind: 'item', id: 'style:detailed', label: '详情模式', checked: false }
      ]
    },
    { kind: 'separator' },
    { kind: 'item', id: 'close', label: '隐藏悬浮球' }
  ]

  try {
    const res = await popupMenu(items, { x: Math.round(e.clientX), y: Math.round(e.clientY) })
    if (res.selected && res.actionId) {
      handleMenuAction(res.actionId)
    }
  } catch {
    openDomFallback()
  }
}
```

---

## 6. 全量非密钥宿主能力网关（`se.host`）与安全红线

Se Manager 对插件奉行 **“除凭据与密钥外全部开放”** 的政策。单一权威注册表位于 `src-tauri/src/plugin_capability_registry.rs`（当前目录修订号 `CAPABILITY_CATALOG_REVISION = "2026-12-15.canvas.v2"`，共登记 **551** 条能力描述符，其中 **514** 条插件可调用：`495 OPEN` + `19 OPEN-REDACTED`；另有 `17 SECRET-EXCLUDED` 与 `20 INTERNAL` 永久拒绝）。Web / 离线回退只返回 `host-capability-router.ts` 中的 `RENDERER_GROUP_C_CATALOG` 子集，包含 §6.2.1 的终端画布能力。

### 6.1 三大核心 API：动态发现、调用与事件订阅

```ts
// 1. 运行时动态发现当前宿主支持的全部非密钥能力（绝不会返回 SECRET-EXCLUDED 或 INTERNAL）
const catalog = await window.se.host.capabilities() // 可传 { group: 'A' | 'B' | 'C' }
console.log(catalog.revision, catalog.capabilities.length, catalog.eventTopics)

// 2. 按规范 op ID 调用宿主能力
// - Group A/B 由 Rust 网关（plugin_capability_gateway.rs）执行
// - Group C 渲染端状态由 host-capability-router.ts 经主进程授权后操作 Zustand store
// - 标记 confirm: "per-call" 的高危操作会自动在主窗口弹出确认框，确认后自动签发 60s 单次令牌
const projReply = await window.se.host.invoke<{
  projects: Array<{ id: string; name: string; path: string }>
}>('se.projects.list', {})

const activeProj = await window.se.host.invoke<{
  project: { id: string; name: string; path: string } | null
}>('se.projects.active', {})

// 示例：在当前活动项目下打开一个新终端
if (activeProj.data?.project) {
  await window.se.host.invoke('se.terminal.spawn', {
    projectId: activeProj.data.project.id,
    cwd: activeProj.data.project.path
  })
}

// 3. 订阅白名单宿主实时事件（单插件最多 16 个活跃订阅，环形队列容量 256）
// 注意：事件只携带脱敏元数据与 revision/ID，不含文件内容或密钥，收到后按需再调 invoke 拉取
const sub = await window.se.host.subscribe(
  ['project.*', 'terminal.*', 'git.*', 'ports.*'],
  (ev) => {
    console.log(`[${ev.sequence}] ${ev.topic}`, ev.payload)
  }
)

// 清理时务必退订
await sub.unsubscribe()
```

#### 白名单事件主题命名空间（13 项，`WHITELISTED_EVENT_PREFIXES`）

`terminal.*`、`git.*`、`agentHooks.*`、`acp.*`、`conversation.*`、`project.*`、`theme.*`、`layout.*`、`attention.*`、`ports.*`、`plugins.*`、`settings.*`、`shortcuts.*`。

### 6.2 三组划分与按域代表性 `op` 速查表

在 `plugin_capability_registry.rs` 中，能力按职责划分为三组：
- **Group A（261 项）**：Agent / ACP / 对话 / 会话 / 记忆 / Skills / 定时任务 / AI 渠道 / MCP / 远控 / 插件自身 / 系统浏览器打开（如 `se.system.openFileInBrowser`）。
- **Group B（150 项）**：终端 / 快捷终端 / Git / Worktree / 端口 / 文件系统与静态预览（含 `se.fs.previewFile`）/ 搜索 / 剪贴板 / SSH / SFTP / Tunnel。
- **Group C（140 项）**：项目列表与分组 / 应用设置 / 主题 / 快捷键 / 布局与侧栏 / 浏览器标签 / Attention 通知中心 / 日志与系统（包含 66 条 `renderer` 后端的 Zustand 状态能力）。

| 能力域 | 所属组 | 代表性 `op`（均已从注册表逐条核验） | 确认级别提示 |
|---|---|---|---|
| **项目与分组** | C | `se.projects.list`, `se.projects.active`, `se.projects.select`, `se.projects.create`, `se.projects.update`, `se.projects.archive`, `se.projects.delete` | 查询/切换 `none`；`delete` 为 `per-call` |
| **终端与快捷终端** | B / C | `se.terminal.spawn`, `se.terminal.list`, `se.terminal.attach`, `se.terminal.resume`, `se.terminal.getCwd`, `se.terminal.getGitStatus`, `se.terminal.write`, `se.terminal.terminate`, `se.terminal.ui.select`, `se.quick.list`, `se.quick.create`, `se.quick.open` | 常规创建/读取 `none`；`write` / `terminate` / `quick.delete` 为 `per-call` |
| **Git 与 Worktree** | B | `se.git.status`, `se.git.diff`, `se.git.stage`, `se.git.unstage`, `se.git.stageHunk`, `se.worktree.list`, `se.worktree.create`, `se.worktree.branches`, `se.worktree.checkDirty`, `se.worktree.remove` | 读写常规 `none`；`worktree.remove` / `removeAllManaged` 为 `per-call` |
| **文件系统与搜索** | B / C | `se.fs.ls`, `se.fs.read`, `se.fs.info`, `se.fs.write`, `se.fs.delete`, `se.fs.watch`, `se.fs.copyEntries`, `se.search.content`, `se.search.fileNames`, `se.editor.openFile`, `se.editor.floatingPreview`, `se.explorer.roots` | 读写单次上限 `2 MiB`；删除类 `per-call` |
| **ACP / 对话 / 会话** | A | `se.agents.list`, `se.agents.spawn`, `se.agents.kill`, `se.sessions.list`, `se.sessions.create`, `se.sessions.resume`, `se.conversations.list`, `se.conversations.get`, `se.agentChat.snapshot`, `se.agentChat.send`, `se.agentHooks.status` | 读 `none`；写/发送 `grant`；`agents.kill` / `agentHooks.confirm` 为 `per-call` |
| **记忆 / Skills / 定时任务** | A | `se.memory.search`, `se.memory.globalSearch`, `se.skills.status`, `se.skills.sync`, `se.scheduled.list`, `se.scheduled.createDraft`, `se.scheduled.activate`, `se.usage.scan` | 读 `none`；写 `grant`；`scheduled.activate` 为 `per-call` |
| **浏览器标签** | C | `se.browser.create`, `se.browser.navigate`, `se.browser.show`, `se.browser.hide`, `se.browser.resize`, `se.browser.destroy` | `none` |
| **设置 / 主题 / 布局 / 快捷键** | C | `se.settings.get`, `se.settings.set`, `se.theme.get`, `se.theme.list`, `se.theme.set`, `se.shortcuts.list`, `se.shortcuts.set`, `se.ui.rail.get`, `se.ui.sidebar.visibility`, `se.workspace.layout`, `se.workspace.layout.canvas.get`, `se.workspace.layout.mode.set`, `se.workspace.layout.camera.set`, `se.workspace.layout.frames.update`, `se.workspace.tabs.list`, `se.commandPalette.list` | 多数 `none`；`settings.reset` / `theme.custom.write` / `workspace.layout.reset` 为 `per-call` |
| **通知 / 端口 / SSH / MCP** | A / B / C | `se.attention.list`, `se.attention.markRead`, `se.worktree.portsScan`, `se.worktree.portsProbe`, `se.worktree.portsKill`, `se.ssh.listProfiles`, `se.ssh.connect`, `se.sftp.listDir`, `se.mcp.getConfig`, `se.mcp.getStatus`, `se.tunnel.configGet` | `listProfiles` / `mcp.getConfig` / `tunnel.configGet` 为 **`OPEN-REDACTED`**；`portsKill` / `sftp.delete` 为 `per-call` |

> **如何获取完整 500+ 能力清单**：开发阶段直接阅读 `.qin-code/docs/specs/plugin-capability-catalog-spec.md` 或 `src-tauri/src/plugin_capability_registry.rs`；运行时务必调用 `await window.se.host.capabilities()` 动态探测，切勿硬编码未经探测的新增 op。

#### 6.2.1 终端工作区双布局（`split` / `canvas` 无限画布）能力

终端工作区在 `split`（分屏）与 `canvas`（无限画布）两种布局模式间切换；画布状态由渲染端 Zustand store `useTerminalCanvasStore`（契约 `src/renderer/types/terminal-canvas.ts`）持有，插件作用域固定为 **活动项目**。多项目共用一个画布时，宿主检查共享连接并从 `SpatialLayout.projects` 取当前容器、用 `owners` 验证窗口归属，不信任插件传来的所有者、分组或窗口 ID。桌面与 Web 共用同一组 Group C 渲染端 op，全部经 `se.host.invoke` 调用，不新增后端服务：

| op | class | confirm | 入参 | 返回 / 行为 |
|---|---|---|---|---|
| `se.workspace.layout.canvas.get` | R | none | `{ projectId? }` | `{ scope, activeProjectId, connected, mode, camera, frames, selected, frameCount, limits, container? }`。共享模式 `container` 为 `{ x, y, width, height }`（世界坐标，CSS px）或 null，`scope` 仅为当前项目 ID 或 null；`selected` 和计数均只含可见帧。不返回文件路径、标题或其他项目数据。仅当画布已连接活动项目时返回 `frames/selected`，否则为空且 `connected:false`。`frames` 只投影几何字段 `x/y/width/height/z/groupId`，不含终端成员、claim 或输出内容。 |
| `se.workspace.layout.mode.set` | W | none | `{ mode: 'split' \| 'canvas', projectId? }` | `{ mode, scope }`。不要求画布已连接（可从 split 切到 canvas，由宿主按需连接）。 |
| `se.workspace.layout.camera.set` | W | none | `{ camera: { x, y, zoom }, projectId? }` | `{ camera, scope }`。要求画布已连接。 |
| `se.workspace.layout.frames.update` | W | none | `{ frames: Record<frameId, Partial<CanvasFrame>>, projectId? }` | `{ scope, frames }`（仅回显本次补丁的帧）。共享模式可以用 `move: { x, y }` 或 `arrange: true` 取代 `frames`，整组平移或整理活动项目内窗口，返回 `{ scope, container }`。要求画布已连接；三种写法互斥，不能整理全局。 |
| `se.workspace.layout.reset` | W | **per-call** | `{ target?: 'panes' \| 'canvas' \| 'all', projectId? }`（默认 `panes`） | `panes` = 原分屏重置；`canvas` = `mode→split` + 相机归零到恒等变换 `{x:0,y:0,zoom:1}`，**不销毁窗口几何**；`all` = 两者。 |

**作用域与授权（fail-closed）：**
- 画布操作指定其它 `projectId` 时返回 `CAPABILITY_FORBIDDEN`。没有活动项目或画布仍指向其它项目时，写操作返回 `CAPABILITY_UNAVAILABLE`；`canvas.get` 返回空 `frames/selected`。画布未连接时可用 `mode.set` 请求进入画布，或仅重置分屏。即使默认 `panes` 也校验项目；授权或确认期间切换项目会拒绝原请求。模式和相机属于当前客户端的共享视口，不修改其他项目的容器、窗口或选择。
- 桌面端读写均先经 `plugin_host_authorize_renderer_op` 授权，再由渲染端检查项目和入参。四项新增操作无需弹窗；`reset` 仍需主窗口确认并签发单次 `confirmationToken`，Web 端 `reset` 弹本机确认框。
- 插件路径 **不会** 触发 `connect/disconnect/select/raise/flush`：终端成员的接入与断开由宿主 UI 负责，插件只能读写几何与模式。

**可信输入校验（任一非法整次拒绝，返回 `CAPABILITY_INVALID_PARAMS`）：**
- `camera`：`x/y/zoom` 必须是有限数，`|x|,|y| ≤ 1e7`，`zoom ∈ [MIN_CANVAS_ZOOM, MAX_CANVAS_ZOOM]`（契约值 `0.1–2`），拒绝未知键。
- `frames`：单次最多 64 条补丁；帧 id 必须匹配 `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$` 、不是原型保留名且 **已存在并归属活动项目**；`width/height ∈ [MIN_FRAME_WIDTH/MIN_FRAME_HEIGHT, 16384]`（契约最小值 `320×200`），`x/y` 同相机范围，`z` 为 `[0, 1e6]` 整数，`groupId` 为合法 id 字符串；拒绝未知键与空补丁。
- `move`：`x/y` 为有限世界坐标增量，增量和移动后的容器原点各轴绝对值均不得超过 `1e7`。不要用路径或稳定持久化键作帧 ID，只使用 `canvas.get` 返回的运行时键。
- 几何限制同时通过 `canvas.get` 的 `limits` 字段暴露，插件应在写入前自行校验。

**事件（避免逐帧推送）：** 订阅 `layout.*` 的插件只会在画布 `mode` 或 `scope` 变化时收到 `layout.changed`（`{ revision, area: 'canvas', mode, scope }`）；相机拖拽、选择与窗口或容器几何变化 **不产生事件**（项目切换另订阅 `project.active.changed`），需要最新几何时请主动调用 `canvas.get`，不要在 `pointermove` 中轮询。

```ts
// 示例：切到无限画布，读取当前帧并把两个终端并排（不会触发任何终端成员接入）
await window.se.host.invoke('se.workspace.layout.mode.set', { mode: 'canvas' })

type CanvasFrameGeometry = {
  x: number
  y: number
  width: number
  height: number
}
const snap = await window.se.host.invoke<{
  connected: boolean
  activeProjectId: string
  container?: CanvasFrameGeometry | null
  frames: Record<string, CanvasFrameGeometry>
}>('se.workspace.layout.canvas.get', {})

if (snap.data.container) {
  const projectId = snap.data.activeProjectId
  await window.se.host.invoke('se.workspace.layout.frames.update', { projectId, move: { x: 120, y: 0 } })
  await window.se.host.invoke('se.workspace.layout.frames.update', { projectId, arrange: true })
} else if (snap.data.connected) {
  const ids = Object.keys(snap.data.frames)
  if (ids.length >= 2) {
    await window.se.host.invoke('se.workspace.layout.frames.update', {
      frames: { [ids[0]]: { x: 0, y: 0 }, [ids[1]]: { x: 820, y: 0 } }
    })
  }
}

// 重置画布视图（per-call：桌面端主窗口确认；不会关闭任何终端、不销毁窗口几何）
await window.se.host.invoke('se.workspace.layout.reset', { target: 'canvas' })
```

> **兼容旧宿主：** 用 `await window.se.host.capabilities({ group: 'C' })` 检查所需的规范 op ID。未接入空间适配器的渲染端回退仍为 `2026-12-15.canvas.v1`。规范 ID 未变化，必须检查 `canvas.get` 的 `container` 是否存在且非空再发送容器操作。四项操作及 `reset` 也接受去掉 `se.` 前缀的别名（如 `workspace.layout.canvas.get`）；别名不单独列入目录。

---

### 6.3 暴露级别、三级确认与永久硬拦截红线

#### 四种暴露级别（`CapabilityExposure`）与错误码

| 暴露级别 | 是否对插件可见 | 运行时行为 |
|---|---|---|
| `OPEN` | 是（488 项） | 正常开放，按 `confirm` 门控执行 |
| `OPEN-REDACTED` | 是（19 项） | 返回前强制经过 `redact_capability_value` 递归脱敏：所有匹配 `token`/`secret`/`password`/`apiKey`/`privateKey`/`passphrase`/`authorization`/`bearer`/`cookie`/`credential`/`askpass`/`pairingCode`/`claim` 的字段被剥离并替换为布尔标记（如 `hasApiKey`、`hasToken`、`hasPrivateKey`）；`headers` / `env` 映射仅保留 `hasHeaders`/`headerKeys` 与 `hasEnv`/`envKeys`；URL 查询参数中敏感键替换为 `[REDACTED]` |
| `SECRET-EXCLUDED` | **否**（17 项登记 + 模式兜底） | **永久硬拦截**，无论是否传入确认令牌均 fail-closed 返回 **`CAPABILITY_SECRET_EXCLUDED`** |
| `INTERNAL` | **否**（20 项） | 仅宿主内部 UI 通信使用，调用返回 **`CAPABILITY_FORBIDDEN`** |

其他网关标准错误码（`src-tauri/src/plugin_capability_gateway.rs`）：
`CAPABILITY_UNKNOWN`（未注册 op）、`CAPABILITY_CONFIRMATION_REQUIRED`（`per-call` 未获确认）、`CAPABILITY_INVALID_PARAMS`（参数非法）、`CAPABILITY_UNAVAILABLE`（依赖服务未就绪）、`CAPABILITY_EXECUTION_FAILED`（执行失败）、`CAPABILITY_RENDERER_REQUIRED`（Group C 能力需经渲染端路由）。

#### 三级确认模型（`ConfirmLevel`，面向可调用能力）

- **`none`（359 项）**：只读或低风险 UI 操作，直接执行。
- **`grant`（71 项）**：常规变更（如发送对话、启动服务、同步配置），插件安装授权即允许。
- **`per-call`（77 项）**：高危/破坏性操作（删除、终止终端、向终端写原始输入、强推、修改 MCP 配置、杀端口等），每次调用由主窗口弹出 `requestConfirm` 弹窗，经用户确认后由主窗口签发 60 秒单次有效 `confirmationToken` 方可执行。

#### 永久硬拦截 `SECRET-EXCLUDED` 清单（9 大密钥域 / 17 条登记 op）

以下操作**永远不会向插件开放**，插件设计不得依赖它们：

1. **AI 渠道密钥**：`se.ai.setChannelKey`
2. **远控配对码**：`se.remote.pairingCode`
3. **远控凭据轮换**：`se.remote.rotateCredential`
4. **桌面远控解锁**：`se.remote.desktop.unlock`
5. **终端 Claim 凭据**：`se.terminal.rotateClaim`
6. **SSH Askpass 助手**：`se.ssh.createAskpass`
7. **SSH 密码/私钥写入**：`se.ssh.setSecret`
8. **MCP 原始密钥读取**：`se.mcp.getSecret`
9. **安全存储、凭据后端与 WebView LocalStorage 交接**：`se.secureStorage.{get,set,delete}`、`se.credentials.{get,set,delete,list}`、`se.webviewStorageHandoff.{capture,pending}`

此外，`is_secret_excluded_pattern()` 对上述前缀与 `.getSecret`/`.setSecret`/`.setChannelKey`/`.pairingCode`/`.rotateClaim`/`.createAskpass`/`.rotateCredential` 后缀执行二次兜底拦截。

#### 宿主维护同步规则（修改宿主能力时必读）

如果你同时在修改 Se Manager 宿主本身（增删改任何 Tauri 命令、Web 路由、事件或前端 store 能力），必须按 `.agents/skills/plugin-capability-sync/SKILL.md` 同步更新 `.qin-code/docs/specs/plugin-capability-catalog-spec.md` 与 `src-tauri/src/plugin_capability_registry.rs`，并在提交前运行校验脚本确保 `unclassified: 0`：

```bash
python3 .agents/skills/plugin-capability-sync/scripts/check_catalog.py
```

---

## 7. 生产实战避坑清单（Agent 必读 Guardrails）

以下全部来自 `qin-board-plugin` 与 Se Manager 真实生产踩坑记录，编写插件前务必逐条核对：

1. **浮窗动态缩窗绝不能被 `--vh` / `min-height` 锁死（裁切消失 Bug）**  
   - **现象**：主界面为了适配 iOS 软键盘常把 `html, body, #root` 设为 `height: var(--qb-vh, 100dvh)`，并在 `visualViewport.height > 180` 时写入 `--qb-vh`。一旦悬浮窗从 `236×184` 缩回 `96×96`，`--qb-vh` 仍停留在 `184px`，底部对齐的悬浮球/桌宠会被直接推到 `96px` 视口之外彻底消失！  
   - **必须做法**：悬浮窗模式严禁写入自定义 `--vh` 变量，并用专用选择器强锁高度（参考 `src-tauri/crates/qin-board-plugin/ui-src/src/index.css`）：
     ```css
     :root[data-view="floating"],
     :root[data-view="floating"] body,
     :root[data-view="floating"] #root {
       height: 100% !important;
       min-height: 0 !important;
       max-height: 100% !important;
       background: transparent !important;
       background-color: transparent !important;
     }
     ```
2. **浮窗靠近屏幕边缘扩窗后，收回必须恢复原始 `(x, y)` 防水平漂移**  
   - 如第 5.2 节所示：扩窗前调 `getPosition()` 记录紧凑原点，收回时显式传入 `x, y`，用户手动拖拽后立即清空缓存原点。
3. **透明浮窗三层根节点背景必须强制透明**  
   - `html, body, #root` 缺一不可设置 `background: transparent !important; background-color: transparent !important;`；同时排查 Tailwind/全局样式不要在 `body` 上盖回实色背景。
4. **点击穿透与拖拽冲突规避**  
   - 不要在 `useEffect` cleanup 或瞬态 `0×0` 布局帧发送 `setHitRects([])`（会撤销击穿或打断拖拽）。
   - 悬浮球点击与拖拽必须用 `> 5 px` 指针位移阈值区分：超过阈值才触发 `window.se.window.startDragging()` 并抑制本次 `onClick`。
5. **注意运行时 shim 与 `se-plugin-sdk.d.ts` 的 3 处细微差异**  
   - `se.storage` 真实 `scope` 是 `'profile' | 'project'`，且 `set`/`delete` 必填 `expectedRevision`（不要传 `'plugin'`）。
   - `se.window.popupMenu` 真实调用方式是 `popupMenu(items, { x, y })`，返回 `{ selected, actionId }`（不是 `{ selectedId }`）。
   - `se.host.platform` 在桌面端为 `'web'`，切勿用它判断桌面浮窗能力，一律检测 `typeof window.se?.window?.openFloating === 'function'`。
6. **安全与宿主稳定性红线**  
   - **严禁**以任何形式读取、缓存、透传或在日志中输出用户凭据/密钥（API Key、Token、SSH 私钥等）。
   - **严禁**在项目切换或插件清理时强行杀掉宿主的活跃 PTY 会话（保留用户已有终端）。
   - 前端打包 `vite.config.ts` 必须设 `base: './'`（插件资产挂在能力路径 `/plugin-ui/...` 下，绝对路径 `/assets/...` 会 404）。
   - 保持单次 `postMessage` 参数 ≤ `64 KiB`、单条 `se.storage` 值 ≤ `64 KiB`，大数据拆分键或走受管服务本地传输。

---

## 8. 从零构建到验收的完整 Agent Checklist

### 8.1 推荐目录结构

```text
src-tauri/crates/<my-plugin>/
├── Cargo.toml                  # crate-type = ["cdylib", "rlib"]，依赖 se-plugin-abi
├── vite.config.ts              # base: './'，输出到 target/<my-plugin>/ui-dist
├── src/
│   ├── manifest.json           # 严格匹配 parseManifest 契约
│   ├── lib.rs                  # 导出 se_plugin_entry_v1
│   ├── plugin.rs               # PluginV1 实现（纯前端插件可仅保留空实现）
│   └── bin/
│       └── <my-plugin>-pack.rs # 打包 .seplugin + 计算 SHA-256 package.json
├── ui-src/
│   ├── index.html
│   └── src/
│       ├── main.tsx
│       ├── index.css           # 含悬浮窗透明与 height: 100% !important 规则
│       └── ...
└── tests/
    └── manifest.rs             # 校验 manifest.json 可被 se-plugin-protocol 解析
```

### 8.2 构建、单测与打包命令

```bash
# 1. 前端构建与单测
bun run test

# 2. Rust 插件 crate 单测与编译（以 qin-board-plugin 为范例）
cargo test --manifest-path src-tauri/Cargo.toml -p <my-plugin>
bash scripts/build-<my-plugin>.sh   # 参考 scripts/build-qin-board-plugin.sh
```

### 8.3 真实 Tauri 桌面端验收清单

完成编译打包后，在真实运行中的 Se Manager 桌面端逐项验证：

- [ ] **安装与激活**：安装 `.seplugin` 后，插件状态进入 `active`，侧边栏/面板图标正常显示，无 `PLUGIN_INVALID_PACKAGE` / `PLUGIN_PACKAGE_INTEGRITY` 错误。
- [ ] **跨端回退检查**：确认未假设 `window.se.window` 存在；在浏览器或无 `desktopWindow=1` 场景下优雅回退为面板内 UI，不抛未捕获异常。
- [ ] **宿主能力网关验收**：验证 `se.host.capabilities()` 返回预期目录版本；验证业务所需的 `se.host.invoke(...)` 正常返回；验证 `per-call` 操作能正常弹出主窗口确认框；确认不调用任何 `SECRET-EXCLUDED` op。
- [ ] **悬浮窗真机检查（可使用 `cua-driver`）**：
  - 使用 `cua-driver` 列出窗口状态与截图，核对悬浮窗实际几何尺寸、位置与内容未被裁切（重点检查从展开尺寸缩回紧凑尺寸如 `96×96` 后图标是否完整居中可见）。
  - 鼠标悬停/点击悬浮窗透明空白角，确认点击穿透到底层窗口；点击实体按钮区域正常响应；拖动 `> 5px` 可自由移动位置且不误触点击。
  - 将悬浮窗拖至屏幕右边缘反复展开→收回气泡/面板，验证水平坐标无漂移。
  - 右键点击悬浮窗，验证 OS 原生 `popupMenu` 正常溢出窗口边界显示且选中项返回正确 `actionId`。
- [ ] **持久化与重载**：修改配置/偏好后重载或重启应用，确认 `se.storage` 正确恢复且无未处理的 `PLUGIN_STORAGE_CONFLICT`。
- [ ] **日志审计**：检查宿主运行日志，确认无异常的 `PLUGIN_INVALID_REQUEST`、`PLUGIN_UI_FORBIDDEN`、`PLUGIN_TIMEOUT`、`CAPABILITY_SECRET_EXCLUDED` 或 `CAPABILITY_FORBIDDEN`，且无任何密钥明文泄露。
