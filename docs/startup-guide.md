# CalabiYau Map Engine 启动流程指南

本文档详细说明 CalabiYau Map Engine（前端编辑器）的完整启动流程，包括环境准备、依赖安装、资产烘焙和 MCP 连接配置。

## 目录

- [环境要求](#环境要求)
- [首次安装](#首次安装)
- [启动开发服务器](#启动开发服务器)
- [资产烘焙（可选）](#资产烘焙可选)
- [MCP 桥接配置（可选）](#mcp-桥接配置可选)
- [生产构建与预览](#生产构建与预览)
- [常见问题](#常见问题)

---

## 环境要求

在开始之前，请确保系统中已安装以下工具：

### 必需工具

1. **Node.js** `20.19+`（推荐 `22 LTS`）
   - 检查版本：`node --version`
   - 下载地址：https://nodejs.org

2. **Rustup**（Rust 工具链管理器）
   - 项目固定使用 Rust `1.93.0`，通过 `rust-toolchain.toml` 自动管理
   - 安装后需要 `wasm32-unknown-unknown` 编译目标（项目会自动安装）
   - 检查版本：`rustup --version` 和 `cargo --version`
   - 下载地址：https://rustup.rs

3. **支持的浏览器**
   - **桌面版 Chrome 或 Edge**（推荐）
   - 必须支持 **File System Access API**（用于地图目录读写）
   - 必须支持 **WebGL2**（用于三维预览）
   - ⚠️ Firefox 和 Safari 不支持 File System Access API，无法完成地图工作区工作流

### 可选工具

4. **Python 3.11+**（仅用于资产烘焙）
   - 检查版本：`python --version`
   - 用途：从游戏资源生成物品表、网格、纹理、图标和环境库

5. **uv**（Python 包管理器，仅用于 MCP 服务）
   - 检查版本：`uv --version`
   - 用途：运行后端 MCP 桥接服务
   - 下载地址：https://docs.astral.sh/uv/

---

## 首次安装

### 1. 克隆仓库

```bash
git clone https://github.com/CalabiYauGames/CalabiYau_Map_Engine.git
cd CalabiYau_Map_Engine
```

### 2. 配置 Rust 工具链

项目根目录的 `rust-toolchain.toml` 会自动固定 Rust `1.93.0` 并安装 `wasm32-unknown-unknown` 目标。

**首次运行时需要联网下载**：
- Rust 工具链 `1.93.0`
- WASM 编译目标
- Cargo 依赖

确认 Rust 和 Cargo 可用：

```bash
rustup --version
cargo --version
```

⚠️ 如果找不到 `cargo` 命令：
- **Windows**：将 `%USERPROFILE%\.cargo\bin` 加入 `PATH`
- **Linux/macOS**：将 `$HOME/.cargo/bin` 加入 `PATH`
- 重新打开终端后生效

### 3. 安装 Node.js 依赖

```bash
npm ci
```

这会根据 `package-lock.json` 安装精确版本的依赖，包括：
- React 18、React DOM
- Vite 6（构建工具）
- Three.js 0.180（三维渲染）
- Zustand 5（状态管理）
- TypeScript 5.7
- Vitest 2.1（测试框架）

---

## 启动开发服务器

### 执行开发命令

```bash
npm run dev
```

**该命令会依次执行**：
1. `npm run predev` → `npm run pack` → `node obfuscate/build-wasm.mjs`
   - 调用 Cargo 编译 `wasm/ugc-core/` Rust 核心
   - 生成加密的 WASM 包到 `src/generated/ugc.pack`
   - ⏱️ 首次构建约需 30-60 秒（取决于机器性能和网络）
2. `vite --host 0.0.0.0 --port 5173`
   - 启动 Vite 开发服务器
   - 监听 `0.0.0.0:5173`（允许同局域网设备访问）

### 访问应用

在浏览器中打开：

```
http://127.0.0.1:5173
```

或使用本机 IP 从同局域网其他设备访问：

```
http://<your-local-ip>:5173
```

### 开发服务器特性

- ✅ 热模块替换（HMR）：修改 TypeScript/React 代码后自动更新
- ✅ TypeScript 类型检查：构建时自动检查
- ✅ 自动浏览器刷新：WASM 重新构建后需要手动刷新页面
- ⚠️ 修改 Rust 代码后需要手动重启 `npm run dev`（WASM 不支持 HMR）

### 首次使用流程

1. 点击 **"打开"** 按钮，授权一个包含 `.data` 地图文件的本地目录
   - 浏览器会请求 **文件系统访问权限**
   - 推荐路径：`%USERPROFILE%\AppData\Local\CalabiYau\Saved\UGCMap`

2. 在工作区中 **打开已有地图** 或 **新建空白地图**

3. 点击 **"编辑"** 进入编辑模式（或按 `Ctrl+E`）

4. 使用工具栏中的六种工具：
   - `1` - 选择工具
   - `2` - 放置工具
   - `3` - 涂装工具
   - `4` - 删除工具
   - `5` - 变换工具
   - `6` - 连接工具

5. 使用 `Ctrl+S` 保存到原文件（或 **"另存为"** 创建新文件）

---

## 资产烘焙（可选）

### 为什么需要资产烘焙？

应用首次启动时，`generated/` 目录为空，此时：
- ✅ 地图可以正常加载和编辑
- ⚠️ 物品、网格、贴图、图标和环境会显示为 **占位内容**

若要获得完整的视觉预览，需要从 **已提取的游戏资源** 生成资产库。

### 前置条件

- 合法取得的游戏资源目录（已解包的 `.pak` 文件）
- Python 3.11 或更高版本

### 烘焙命令

在项目根目录执行以下命令：

```powershell
# 1. 物品表（必需，定义所有 ItemID）
python -m tools.map_baker items --paks <paks-directory>

# 2. ItemID 到资源映射（必需）
python -m tools.map_baker assets --paks <paks-directory>

# 3. 三维网格（推荐，用于准确预览）
python -m tools.map_baker meshes --paks <paks-directory>

# 4. 纹理（推荐，用于材质显示）
python -m tools.map_baker textures --paks <paks-directory>

# 5. 图标（可选，用于物品选择器）
python -m tools.map_baker icons --paks <paks-directory>

# 6. 环境库（可选，用于天空盒和环境预设）
python -m tools.map_baker environment --paks <paks-directory>
```

### 使用环境变量（推荐）

如果不想每次都传 `--paks` 参数，可以设置环境变量：

```powershell
$env:CALABIYAU_ROOT = "C:\path\to\extracted\game\resources"
python -m tools.map_baker items
python -m tools.map_baker assets
python -m tools.map_baker meshes
python -m tools.map_baker textures
python -m tools.map_baker icons
python -m tools.map_baker environment
```

### 输出位置

所有烘焙产物默认输出到 `generated/`：

```
CalabiYau_Map_Engine/
├── generated/
│   ├── items.json          # 物品表
│   ├── assetMap.json       # ItemID 到资源映射
│   ├── meshes/             # 网格文件
│   ├── textures/           # 纹理文件
│   ├── icons/              # 图标文件
│   └── environment/        # 环境库
```

⚠️ **请勿将游戏资源、烘焙产物或他人地图未经许可地提交、发布或再分发。**

---

## MCP 桥接配置（可选）

如果需要通过 **MCP (Model Context Protocol)** 让 AI 客户端远程控制编辑器，需要配置浏览器 WebSocket 桥接。

### 1. 安装并配对 MCP 服务

切换到 MCP 服务仓库：

```bash
cd ../CalabiYau_map_engine_mcp
```

安装依赖并生成配对凭据：

```powershell
uv sync --python 3.11
uv run python -m calabiyau_map_engine_mcp pair
```

终端会输出 JSON，包含：

| 字段 | 用途 |
| --- | --- |
| `bridge_url` | 浏览器 WebSocket 地址，默认 `ws://127.0.0.1:8765/bridge` |
| `pairing_token` | 浏览器配对凭据 |
| `http_token` | MCP HTTP 客户端认证 token |
| `mcp_url` | Streamable HTTP 地址 |
| `sse_url` | 旧 SSE 地址（兼容旧客户端） |
| `allowed_origins` | 允许连接的网页来源 |

### 2. 启动 MCP 服务

```powershell
# STDIO 模式（由 MCP 客户端启动）
uv run python -m calabiyau_map_engine_mcp --transport stdio

# Streamable HTTP 模式（手动启动，可常驻）
uv run python -m calabiyau_map_engine_mcp --transport streamable-http

# 兼容旧 HTTP+SSE 客户端
uv run python -m calabiyau_map_engine_mcp --transport sse

# 同时启用三种传输方式
uv run python -m calabiyau_map_engine_mcp --transport all
```

### 3. 在浏览器中连接

1. 在 Map_Engine 中点击 **"设置"** → **"MCP"**
2. 填写 **`bridge_url`**（例如 `ws://127.0.0.1:8765/bridge`）
3. 填写 **`pairing_token`**（从 `pair` 命令输出中复制）
4. 点击 **"连接并配对"**
5. ⚠️ 首次连接时，浏览器可能提示 **"允许访问本地网络"**，需要手动允许

### 4. 验证连接

在 MCP 客户端中调用 `list_sessions`，应该能看到已连接的浏览器会话：

```json
{
  "sessions": [
    {
      "browser_session_id": "8f56d955-cde1-4cf4-8bb6-02a6259f93d4",
      "label": "CalabiYau Map Engine",
      "connected_at": "2024-01-15T10:30:00Z"
    }
  ]
}
```

---

## 生产构建与预览

### 构建生产版本

```bash
npm run build
```

**该命令会依次执行**：
1. `npm run prebuild` → `npm run pack`（重新构建 WASM 核心）
2. `tsc -b`（TypeScript 类型检查）
3. `vite build`（生产构建）

**输出位置**：`dist/`

```
dist/
├── index.html
├── assets/
│   ├── index-<hash>.js
│   ├── index-<hash>.css
│   └── ...
└── artifacts/          # 生成的资产（复制自 generated/）
```

### 预览生产构建

```bash
npm run preview
```

访问 `http://127.0.0.1:5173` 查看生产构建效果。

---

## 常见问题

### Q1: `cargo` 命令找不到

**解决方案**：
- 确认 Rustup 已安装：`rustup --version`
- 将 Cargo 目录加入 `PATH`：
  - Windows：`%USERPROFILE%\.cargo\bin`
  - Linux/macOS：`$HOME/.cargo/bin`
- **重新打开终端**

### Q2: WASM 构建卡住或失败

**可能原因**：
- 网络问题导致 Rust 工具链下载失败
- 磁盘空间不足
- 杀毒软件拦截 Cargo 编译

**解决方案**：
- 检查网络连接，必要时使用代理
- 清理 Cargo 缓存：`cargo clean`
- 手动构建 WASM：`npm run pack`

### Q3: 浏览器无法打开地图目录

**可能原因**：
- 浏览器不支持 File System Access API（如 Firefox、Safari）
- 浏览器未授予文件系统权限

**解决方案**：
- 使用桌面版 Chrome 或 Edge
- 在浏览器地址栏的"权限"图标中检查文件系统权限
- 尝试重新授权目录

### Q4: MCP 连接失败

**可能原因**：
- MCP 服务未启动
- `pairing_token` 错误
- 浏览器阻止本地网络访问

**解决方案**：
- 确认 MCP 服务正在运行：`uv run python -m calabiyau_map_engine_mcp --transport streamable-http`
- 重新执行 `pair` 命令获取新凭据
- 在浏览器站点设置中允许本地网络访问

### Q5: 预览中物品显示为占位内容

**原因**：`generated/` 目录为空，未执行资产烘焙。

**解决方案**：按照 [资产烘焙](#资产烘焙可选) 章节执行烘焙命令。

### Q6: 测试失败：`Unsupported asset map schema: expected schemaVersion 10`

**原因**：`blockPaint.test.ts` 依赖本地游戏资源的 asset map 版本。

**解决方案**：该测试与 MCP 功能无关，可以忽略；若要修复，需要更新本地游戏资源到匹配的版本。

---

## 下一步

- 查看 [MCP 接入文档](./mcp-integration-guide.md) 了解如何使用 AI 客户端控制编辑器
- 查看 [协议文档](../../CalabiYau_map_engine_mcp/docs/protocol.md) 了解完整的桥接消息格式
- 查看 [README](../README.md) 了解快捷键和编辑工具详情
