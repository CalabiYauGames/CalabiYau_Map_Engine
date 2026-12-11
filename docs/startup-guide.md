# 启动与环境指南

说明 CalabiYau Map Engine 的环境准备、启动构建、资产烘焙、MCP 桥接配置与常见排错。

## 环境要求

| 组件 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | `20.19+`（推荐 `22 LTS`） | 前端开发与构建 |
| Rustup | 自动固定 Rust `1.93.0` | 由 `rust-toolchain.toml` 自动管理并安装 `wasm32-unknown-unknown` |
| 浏览器 | 桌面版 Chrome / Edge | 需 File System Access API 与 WebGL2（Firefox / Safari 不支持目录工作流） |
| Python（可选） | `3.11+` | 仅资产烘焙需要 |
| uv（可选） | 最新版 | 仅运行 MCP 服务需要 |

## 安装与开发启动

```bash
git clone https://github.com/CalabiYauGames/CalabiYau_Map_Engine.git
cd CalabiYau_Map_Engine
npm ci
npm run dev
```

- `npm run dev` 会先执行 `npm run pack` 编译 `wasm/ugc-core/` 到 `src/generated/ugc.pack`（首次需联网下载 Rust 工具链与依赖，约 30–60 秒），再启动 Vite（监听 `0.0.0.0:5173`）。
- 浏览器访问 `http://127.0.0.1:5173`（同局域网可用 `http://<本机IP>:5173`）。
- TypeScript / React 修改支持热更新；修改 Rust 代码后需重启 `npm run dev` 并刷新页面。
- 打开目录时，游戏 UGC 地图默认位于 `%USERPROFILE%\AppData\Local\CalabiYau\Saved\UGCMap`。

## 资产烘焙（可选）

`generated/` 为空时应用仍可打开和编辑地图，但物品、网格、贴图、图标与环境会显示为占位内容。如需完整预览，在仓库根目录使用已准备的合法游戏资源执行：

```powershell
python -m tools.map_baker items       --paks <paks-directory>
python -m tools.map_baker assets      --paks <paks-directory>
python -m tools.map_baker meshes      --paks <paks-directory>
python -m tools.map_baker textures    --paks <paks-directory>
python -m tools.map_baker icons       --paks <paks-directory>
python -m tools.map_baker environment --paks <paks-directory>
```

- 每条子命令均需传入 `--paks`；产物默认输出到 `generated/`（`items-v1.json`、`assets-v1.json`、`mesh-v1/`、`texture-v1/`、`icon-v1/`、`environment-v1/`）。
- 若未自动找到上级工作区，可设置 `$env:CALABIYAU_ROOT` 指向包含 `tools/ugc_map.py` 与 `Test_Maps` 的工作区根目录。
- 请勿未经许可提交、发布或再分发游戏资源、烘焙产物或他人地图。

## MCP 桥接配置（可选）

在 MCP 服务端仓库（`../CalabiYau_map_engine_mcp`）安装并生成配对凭据：

```powershell
uv sync --python 3.11
uv run python -m calabiyau_map_engine_mcp pair
```

启动服务（按客户端传输方式任选其一）：

```powershell
uv run python -m calabiyau_map_engine_mcp --transport stdio            # 由 MCP 客户端拉起
uv run python -m calabiyau_map_engine_mcp --transport streamable-http  # Streamable HTTP
uv run python -m calabiyau_map_engine_mcp --transport sse              # 兼容旧 HTTP+SSE
uv run python -m calabiyau_map_engine_mcp --transport http             # 常驻 HTTP + SSE（不读 stdin）
uv run python -m calabiyau_map_engine_mcp --transport all              # 同时启用全部传输
```

在浏览器中连接：
1. 打开 Map_Engine「设置 → MCP」，开启「使用 MCP」。
2. 填入 `pair` 输出的 `bridge_url`（默认 `ws://127.0.0.1:8765/bridge`）与 `pairing_token`，点击「连接并配对」。
3. 首次连接若弹出「允许访问本地网络」提示，点击允许；随后在 MCP 客户端调用 `list_sessions` 验证会话在线。

## 测试与生产构建

```bash
npm run test -- --run --testTimeout 15000   # 运行单元测试
npm run build                               # 构建 WASM + 类型检查 + 产出 dist/（含 dist/artifacts/）
npm run preview                             # 在 http://127.0.0.1:5173 预览生产构建
```

## 常见问题

| 问题 | 排查与处理 |
| --- | --- |
| 找不到 `cargo` | 确认已安装 Rustup，将 `%USERPROFILE%\.cargo\bin`（Linux/macOS 为 `$HOME/.cargo/bin`）加入 `PATH` 并重开终端 |
| WASM 构建卡住或失败 | 检查网络/代理与磁盘空间，排查杀软拦截，执行 `cargo clean --manifest-path wasm/ugc-core/Cargo.toml` 后运行 `npm run pack` |
| 浏览器无法打开地图目录 | 改用桌面版 Chrome / Edge，并在地址栏权限设置中重新授予文件访问权限 |
| MCP 连接失败 | 确认 MCP 服务已启动、`pairing_token` 正确（可重新 `pair` 查看），并在浏览器站点设置中允许本地网络访问 |
| 预览中物品显示占位块 | `generated/` 缺少烘焙资产，按上文执行资产烘焙 |
| `blockPaint.test.ts` 报 `schemaVersion` 不匹配 | 本地资产映射版本与测试期望不一致，与编辑器核心及 MCP 无关；重新烘焙 `assets` 即可对齐 |

## 相关文档

- [README](../README.md)：功能概览与快捷键
- [MCP 接入指南](./mcp-integration-guide.md)：工具总览、坐标约定与错误处理
- [MCP Agent 提示词](./mcp-agent-prompt.md)：供 AI 客户端使用的系统提示词
- 桥接消息协议细节见 `CalabiYau_map_engine_mcp` 仓库的 `docs/protocol.md`
