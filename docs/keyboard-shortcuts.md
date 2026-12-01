# Se Manager 快捷键参考文档

本文档列出 **Se Manager**（桌面端 Tauri 与浏览器 Web 端）全部内置可自定义快捷键、平台键位规则、内置键位方案、自定义与解绑方式，以及系统保留键与冲突处理规则。

> 对应源码：`src/renderer/types/settings.ts`（`DEFAULT_KEYBOARD_SHORTCUTS`）、`src/renderer/stores/keyboard-shortcuts-store.ts`、`src/renderer/lib/keybinding-schemes.ts`、`src/renderer/layouts/WorkspaceLayout.tsx`

---

## 一、平台修饰键与终端透传规则

| 规则 | macOS | Windows / Linux |
|---|---|---|
| 主修饰键（配置写作 `ctrl+...`） | 映射为 **`⌘`（Command）**，例如 `ctrl+t` 对应 **`⌘T`** | 保持为 **`Ctrl`**，例如 `ctrl+t` 对应 **`Ctrl+T`** |
| 仅 macOS 默认分屏键（配置写作 `cmd+...`） | 对应 **`⌘`**，例如 `cmd+d` 为 **`⌘D`** | 默认不绑定（避免抢占 Shell 的 `Ctrl+D` EOF），可在设置中自行录制 |
| Shell / Readline 保护 | `Ctrl+C`、`Ctrl+D`、`Ctrl+R`、`Ctrl+L`、`Ctrl+W` 等纯 `Ctrl` 组合全部透传给终端 Shell | 未被应用全局快捷键占用的 `Ctrl+字母` 透传给 Shell；若显式绑定为全局应用快捷键，则应用优先 |
| 作用域（Scope） | `global`（全局生效）、`terminal`（仅终端聚焦生效）、`fileExplorer`（仅文件浏览器聚焦生效） | 同左；不同作用域允许复用同一按键而不冲突 |

---

## 二、全部可自定义操作快捷键一览（共 59 项）

所有标注为「未绑定」的操作均可在 **设置 → 快捷键**（`⌘,` / `Ctrl+,`）或标题栏 **快捷键面板**（`⌘/` / `Ctrl+/`）中一键录制自定义快捷键；任何已绑定的操作也可一键解绑或恢复默认。

### 1. 终端与标签页（`terminal`，15 项）

| 操作 ID | 操作名称 | macOS 默认 | Win / Linux 默认 | 作用域 | 说明 |
|---|---|---|---|---|---|
| `newTerminal` | 新建终端 | `⌘T` | `Ctrl+T` | `global` | 在当前窗格直接新建默认 Shell 终端（对应标签栏 `>_` 默认终端） |
| `agentLauncher` | Agent 启动器 | `⌘⇧T` | `Ctrl+Shift+T` | `global` | 在当前窗格显示或隐藏 Agent 启动面板 |
| `launchAgent` | 启动代理 | 未绑定 | 未绑定 | `global` | 打开 CLI 代理快速选择与启动面板 |
| `newBrowserTab` | 新建浏览器标签页 | `⌘⇧N` | `Ctrl+Shift+N` | `global` | 在当前工作区新建内嵌浏览器标签页 |
| `closeTab` | 关闭标签页 | `⌘W` | `Ctrl+W` | `global` | 关闭当前激活的终端、编辑器或浏览器标签页 |
| `nextTerminal` | 下一个标签页 | `⌘PageDown` | `Ctrl+PageDown` | `global` | 切换到当前窗格下一个标签页 |
| `prevTerminal` | 上一个标签页 | `⌘PageUp` | `Ctrl+PageUp` | `global` | 切换到当前窗格上一个标签页 |
| `terminalSwitcher` | 快速切换终端 | `⌘⇧E` | `Ctrl+Shift+E` | `global` | 按名称或项目搜索并跳转到任意终端 |
| `lastTerminal` | 回到上一个终端 | `⌘⇧L` | `Ctrl+Shift+L` | `global` | 按最近使用栈（MRU）跨窗格/跨项目跳回上一个终端 |
| `toggleTerminalList` | 切换终端列表面板 | 未绑定 | 未绑定 | `global` | 显示或隐藏工作区右侧终端列表面板 |
| `terminalSearch` | 终端内搜索 | `⌘F` | `Ctrl+F` | `global` | 在当前终端输出缓冲区中搜索 |
| `commandHistory` | 命令历史搜索 | `⌘R` | `Ctrl+R` | `global` | 打开项目命令历史搜索面板 |
| `clearTerminal` | 清屏并清空回滚 | 未绑定（iTerm2/Ghostty 方案为 `⌘K`） | 未绑定 | `terminal` | 清空当前聚焦终端的屏幕与回滚缓冲 |
| `recoverTerminals` | 恢复异常终端 | 未绑定 | 未绑定 | `global` | 重新连接并恢复无响应的终端会话 |
| `reloadAndRecover` | 重载并恢复终端 | 未绑定 | 未绑定 | `global` | 重载窗口并保留恢复活动终端会话 |

### 2. 窗格与分屏（`panes`，9 项）

| 操作 ID | 操作名称 | macOS 默认 | Win / Linux 默认 | 说明 |
|---|---|---|---|---|
| `splitRight` | 向右分屏 | `⌘D` | 未绑定（Ghostty 方案 `Ctrl+Shift+O`） | 在右侧新建分屏终端 |
| `splitDown` | 向下分屏 | `⌘⇧D` | 未绑定（Ghostty 方案 `Ctrl+Shift+D`） | 在下方新建分屏终端 |
| `focusPaneLeft` | 聚焦左侧窗格 | `⌘⌥←` | 未绑定（Ghostty 方案 `Ctrl+Alt+←`） | 将焦点移至左侧窗格 |
| `focusPaneRight` | 聚焦右侧窗格 | `⌘⌥→` | 未绑定（Ghostty 方案 `Ctrl+Alt+→`） | 将焦点移至右侧窗格 |
| `focusPaneUp` | 聚焦上方窗格 | `⌘⌥↑` | 未绑定（Ghostty 方案 `Ctrl+Alt+↑`） | 将焦点移至上方窗格 |
| `focusPaneDown` | 聚焦下方窗格 | `⌘⌥↓` | 未绑定（Ghostty 方案 `Ctrl+Alt+↓`） | 将焦点移至下方窗格 |
| `focusPaneNext` | 下一个窗格 | `⌘]` | 未绑定 | 顺序聚焦下一个窗格 |
| `focusPanePrev` | 上一个窗格 | `⌘[` | 未绑定 | 顺序聚焦上一个窗格 |
| `togglePaneZoom` | 最大化 / 还原窗格 | `⌘⇧Enter` | 未绑定（Ghostty 方案 `Ctrl+Shift+Enter`） | 最大化当前窗格或恢复分屏布局 |

### 3. 工作区与面板（`workspace`，10 项）

| 操作 ID | 操作名称 | macOS 默认 | Win / Linux 默认 | 说明 |
|---|---|---|---|---|
| `commandPalette` | 命令面板 | `⌘K`（iTerm2/Ghostty 方案解绑） | `Ctrl+K` | 打开命令面板执行任意操作 |
| `commandPaletteAlt` | 命令面板（备用） | `⌘⇧P` | `Ctrl+Shift+P` | VS Code 风格命令面板入口 |
| `newProject` | 新建项目 | `⌘N` | `Ctrl+N` | 打开新建 / 添加项目弹窗 |
| `saveSnapshot` | 保存工作区快照 | 未绑定 | 未绑定 | 保存当前工作区布局与终端快照 |
| `openProjectSettings` | 项目设置 | 未绑定 | 未绑定 | 打开当前活动项目设置页 |
| `openAppPreferences` | 应用偏好设置 | `⌘,` | `Ctrl+,` | 打开全局应用偏好设置页 |
| `openShortcutMenu` | 快捷键速查与配置 | `⌘/` | `Ctrl+/` | 打开顶部快捷键快速搜索与配置弹窗 |
| `sidebarToggle` | 切换项目侧边栏 | `⌘⇧B` | `Ctrl+Shift+B` | 显示或隐藏左侧项目侧边栏 |
| `toggleFileExplorer` | 切换文件浏览器 | `⌘B` | `Ctrl+B` | 显示或隐藏文件树面板 |
| `toggleCliSessionPanel` | 切换 CLI 会话面板 | `⌘⇧H` | `Ctrl+Shift+H` | 显示或隐藏 CLI 会话记录面板 |

### 4. 页面导航（`navigation`，10 项）

| 操作 ID | 操作名称 | 默认键位 | 目标路由 | 说明 |
|---|---|---|---|---|
| `openWorkspace` | 终端工作区 | 未绑定 | `/` | 返回主终端工作区 |
| `openConversations` | 对话列表 | 未绑定 | `/conversations` | 打开 Agent 对话列表页 |
| `openTerminalBoard` | 终端总览 | 未绑定 | `/terminals` | 打开跨项目终端总览板 |
| `openQuickTerminals` | 快捷终端 | 未绑定 | `/quick-terminals` | 打开目录快捷终端页 |
| `openPlugins` | 插件管理 | 未绑定 | `/plugins` | 打开插件管理与视图入口页 |
| `openSnapshots` | 工作区快照 | 未绑定 | `/snapshots` | 打开已保存的工作区快照列表 |
| `openScheduledTasks` | 定时任务 | 未绑定 | `/scheduled-tasks` | 打开定时任务管理页 |
| `openSkills` | 技能中心 | 未绑定 | `/skills` | 打开 Skills Hub 技能管理页 |
| `openMcp` | MCP 服务 | 未绑定 | `/mcp` | 打开 MCP 服务器管理页 |
| `openAiChannels` | AI 模型通道 | 未绑定 | `/ai-channels` | 打开 AI 提供商与模型通道配置页 |

### 5. 编辑器与文件管理（`editor`，3 项）

| 操作 ID | 操作名称 | macOS 默认 | Win / Linux 默认 | 作用域 | 说明 |
|---|---|---|---|---|---|
| `saveFile` | 保存文件 | `⌘S` | `Ctrl+S` | `global` | 保存当前编辑器打开的文件 |
| `fileExplorerRename` | 重命名文件 | `F2` | `F2` | `fileExplorer` | 重命名文件浏览器中选中的文件/目录 |
| `fileExplorerDelete` | 删除文件 | `Delete` | `Delete` | `fileExplorer` | 删除文件浏览器中选中的文件/目录 |

### 6. Git Worktree（`worktree`，8 项）

| 操作 ID | 操作名称 | macOS 默认 | Win / Linux 默认 | 说明 |
|---|---|---|---|---|
| `worktreeCreate` | 创建 Worktree | `⌘⇧⌥N` | `Ctrl+Shift+Alt+N` | 打开新建 Git Worktree 弹窗 |
| `worktreeSwitchNext` | 下一个 Worktree | `⌘⇧↓` | `Ctrl+Shift+↓` | 切换到侧边栏下一个 Worktree |
| `worktreeSwitchPrev` | 上一个 Worktree | `⌘⇧↑` | `Ctrl+Shift+↑` | 切换到侧边栏上一个 Worktree |
| `worktreeOpenTerminal` | 在 Worktree 打开终端 | `⌘⇧⌥T` | `Ctrl+Shift+Alt+T` | 在当前 Worktree 目录新建终端 |
| `worktreeMergeToMain` | 合并 Worktree 到主分支 | `⌘⇧M` | `Ctrl+Shift+M` | 启动合并至主分支流程 |
| `worktreeSyncMain` | 同步主分支到 Worktree | `⌘⇧⌥S` | `Ctrl+Shift+Alt+S` | 启动主分支同步至当前 Worktree 流程 |
| `worktreeArchive` | 归档当前 Worktree | `⌘⇧A` | `Ctrl+Shift+A` | 归档当前活动 Worktree |
| `worktreeSwitchRoot` | 切回项目根目录 | `⌘⇧Home` | `Ctrl+Shift+Home` | 将上下文切回主仓库根目录 |

### 7. 外观与缩放（`appearance`，4 项）

| 操作 ID | 操作名称 | macOS 默认 | Win / Linux 默认 | 说明 |
|---|---|---|---|---|
| `colorThemePicker` | 切换配色主题 | `⌘⌥T` | `Ctrl+Alt+T` | 打开支持实时预览的主题选择器 |
| `zoomIn` | 放大界面 | `⌘=` | `Ctrl+=` | 放大整体界面缩放比例 |
| `zoomOut` | 缩小界面 | `⌘-` | `Ctrl+-` | 缩小整体界面缩放比例 |
| `zoomReset` | 重置缩放 | `⌘0` | `Ctrl+0` | 重置整体界面缩放到 100% |

### 8. 插件贡献快捷键（`plugins`，动态注册）

已安装且处于活跃状态的插件可通过 `manifest.json` 的 `contributes.keybindings` 动态注册快捷键。插件快捷键优先级低于内置快捷键，支持在 **设置 → 快捷键** 的「插件」分组中自定义、解绑与冲突检查。

---

## 三、系统固定快捷键与保留键

以下快捷键由工作区或桌面原生菜单固定占用，录制自定义快捷键时若与之冲突会弹出警告提示：

| 快捷键 | 功能 | 说明 |
|---|---|---|
| `⌘1` – `⌘9` / `Ctrl+1` – `Ctrl+9` | 快速切换第 1–9 个项目 | 按侧边栏项目顺序切换 |
| `⌘C` / `⌘V` / `⌘X` / `⌘Z` / `⌘A` | 复制 / 粘贴 / 剪切 / 撤销 / 全选 | 原生编辑与终端选区操作 |
| `⌘Q` / `⌘H` / `⌘M`（macOS） | 退出 / 隐藏 / 最小化应用 | macOS 系统级菜单保留键 |
| `⌘⇧U` / `Ctrl+Shift+U` | 检查应用更新 | 原生菜单触发 |

---

## 四、自定义快捷键、内置方案与外部 JSON 方案

### 1. 界面内自定义

1. 按 **`⌘/`**（`Ctrl+/`）打开顶部快捷键速查弹窗，或按 **`⌘,`**（`Ctrl+,`）进入 **设置 → 快捷键**。
2. 顶部搜索框支持按**中文/英文名称、操作 ID 或按键符号**（如 `终端`、`⌘T`、`split`）实时过滤。
3. 点击任意操作右侧键位胶囊进入录制状态，直接按下组合键即保存（按 `Esc` 取消录制；macOS 录制期间会自动暂停原生菜单拦截，确保 `⌘W`/`⌘R` 等键位也能正常录入）。
4. 点击键位旁的 **解绑（×）** 按钮可清空绑定；点击 **恢复默认（↺）** 可还原为当前方案默认值；页面左侧提供 **全部重置** 按钮。
5. 所有自定义修改自动持久化到 `settings/keyboard-shortcuts`（桌面端 Tauri 与远程 Web 端双向同步）。

### 2. 内置与自定义 JSON 键位方案

键位生效优先级为：**用户手动自定义 > 当前键位方案 > 内置默认键位**（切换方案不会丢失手动录制过的键位）。

- 内置方案：`Se`（默认）、`iTerm2`（`⌘K` 清屏、`⌘⇧]`/`⌘⇧[` 切标签）、`Ghostty`（兼顾 Linux/Windows 分屏默认键）。
- 自定义 JSON 方案目录：`~/.se-manager/keybindings/*.json`，示例：

```json
{
  "name": "My Keys",
  "extends": "se-default",
  "bindings": {
    "newTerminal": "ctrl+t",
    "agentLauncher": "ctrl+shift+t",
    "openPlugins": "ctrl+alt+p",
    "openTerminalBoard": { "mac": "cmd+shift+k", "other": "ctrl+shift+k" },
    "commandPaletteAlt": null
  }
}
```
