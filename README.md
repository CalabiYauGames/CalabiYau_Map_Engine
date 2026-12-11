<p align="center">
  <img src="public/map-engine-logo.png" alt="CalabiYau Map Engine" width="560">
</p>

<p align="center">
  <sub>赞助商</sub><br>
  <a href="https://ai.miyo.wiki">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/elyai-logo-dark.png">
      <img src="docs/images/elyai-logo.png" alt="ElyAI" width="96">
    </picture>
  </a>
</p>

面向《卡拉彼丘》UGC `.data` 地图的轻量化第三方浏览器编辑器，提供本地地图工作区、三维预览、基础编辑与资产转换能力，无需常驻后端服务。

> [!IMPORTANT]
> 本项目为非官方社区工具，与游戏开发商或发行方无隶属、合作或授权关系。请仅使用合法取得且有权处理的地图和资源，操作前务必备份原始 `.data` 文件。

## 核心功能

- **本地地图工作区**：挂载本地目录递归浏览 `.data` 地图，支持新建、打开、重命名、复制、移动、删除、写回与另存为。
- **三维预览**：基于 Three.js 渲染，支持网格、选中物件临时隐藏、绑定连线开关、NavMesh、相机取景及画质/环境预设。
- **基础编辑器**：提供选择、放置、变换、涂装、删除、连接六种工具；支持右侧边栏/右键选中面板、单点/方形/圆形与平面/立体笔刷、XY/YZ 建造层、区域实心/空心填充、变换、三轴翻转、吸附与撤销重做。
- **地图设置**：编辑地图名称、尺寸、玩法模式、地板与天空预设，并随地图保存。
- **图片转地图画**：将图片转为染色方块墙或缩放板材画，可预览、追加到当前地图或生成新地图。
- **模型转像素方块**：导入 `GLB`/`glTF`/`OBJ`/`STL`/`FBX`/`PLY`/`VOX`（含旁车文件或 `ZIP` 整包），支持自适应塑形、经典体素与全尺寸模式，可设三轴尺寸、锁定比例与旋转。
- **离线资产烘焙**：从用户自备的已提取游戏资源烘焙物品表、网格、纹理、图标与环境库。

## 快速开始

### 环境要求

- Node.js `20.19+`（推荐 `22 LTS`）
- Rustup（由 `rust-toolchain.toml` 自动固定 Rust `1.93.0` 与 `wasm32-unknown-unknown`）
- 桌面版 Chrome 或 Edge（需支持 File System Access API 与 WebGL2；Firefox / Safari 不支持本地目录工作流）

### 安装与启动

```bash
git clone https://github.com/CalabiYauGames/CalabiYau_Map_Engine.git
cd CalabiYau_Map_Engine
npm ci
npm run dev
```

打开 [http://127.0.0.1:5173](http://127.0.0.1:5173)。`npm run dev` / `build` / `test` 会自动调用 Cargo 构建加密 WASM 核心，无需安装 `wasm-pack` 或 `wasm-bindgen-cli`。详细环境配置与排错见 [docs/startup-guide.md](docs/startup-guide.md)。

## 基本用法

1. 点击“打开”并授权包含 `.data` 文件的本地目录（游戏 UGC 地图默认路径：`%USERPROFILE%\AppData\Local\CalabiYau\Saved\UGCMap`）。
2. 打开已有地图或新建空白地图。
3. 按 `Ctrl+E` 进入编辑模式，或在“工具”面板使用图片/模型转换器。
4. 按 `Ctrl+S` 写回原文件；无原文件时使用“另存为”。

## 准备资产库（可选）

`generated/` 不随 Git 提交；缺少时应用仍可运行，但物品、网格、贴图、图标与环境会以占位内容显示。需完整预览时，使用 Python 从已准备的游戏资源目录烘焙（子命令：`items`、`assets`、`meshes`、`textures`、`icons`、`environment`）：

```powershell
python -m tools.map_baker <subcommand> --paks <paks-directory>
```

完整烘焙命令与 `$env:CALABIYAU_ROOT` 说明见 [docs/startup-guide.md](docs/startup-guide.md)。请勿未经许可提交、发布或再分发游戏资源、烘焙产物或他人地图。

## 常用快捷键

| 快捷键 | 操作 |
| --- | --- |
| `F1` | 按键设置 |
| `Ctrl+E` | 切换编辑模式 |
| `1` - `6` | 选择、放置、变换、涂装、删除、连接 |
| `Q` / `E` / `R` | 变换工具下切换移动 / 旋转 / 缩放 |
| `Ctrl+Z` / `Ctrl+Y` | 撤销 / 重做 |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` / `Ctrl+D` | 复制 / 剪切 / 粘贴 / 向上复制选中物件一格 |
| `Ctrl+S` | 保存（无原文件时另存为） |
| `W` / `A` / `S` / `D`、`Space` / `左 Alt` | 相机水平移动、上升 / 下降 |
| `Home` / `F` | 默认视角 / 聚焦选中物件（浏览模式） |
| `左键单击` / `中键拖动或单击两点` | 单选 / 区域选择 |
| `Enter` | 对区域选区应用当前工具 |
| `Ctrl+左键` / `Ctrl+拖动` | 涂装吸色（或选择切换） / 拖动变换手柄时临时关闭吸附 |
| `G` / `V` | 选中同类物件属性设置 / 推塔射击模块设置 |
| `Delete` / `Backspace` | 删除选中物件 |

## 开发与构建

```bash
npm run test -- --run --testTimeout 15000   # 运行单元测试（单次）
npm run build                               # 生产构建（资产输出至 dist/artifacts）
npm run preview                             # 本地预览生产构建
```

技术栈：React、TypeScript、Vite、Three.js、Zustand、Rust (WASM)。核心目录：

| 路径 | 说明 |
| --- | --- |
| `wasm/ugc-core/` | `.data` 解析、编译、校验与写入 WASM 核心 |
| `src/data/ugc/wasmProtocol.ts` | 应用与 WASM 核心的扁平二进制协议 |
| `src/editor/` | 编辑模型、选区、变换、连接与撤销逻辑 |
| `src/scene/` | Three.js 场景、相机、环境与渲染 |
| `src/tools/` | 图片转地图、模型体素化等转换工具 |
| `src/mcp/` | 浏览器端 MCP WebSocket 桥接与适配层 |
| `tools/map_baker/` | 离线资产烘焙脚本 |

## 文档

- [启动与环境指南](docs/startup-guide.md)：环境配置、资产烘焙、MCP 配对与常见问题
- [MCP 接入指南](docs/mcp-integration-guide.md)：MCP 架构、坐标约定、工具总览与错误处理
- [MCP Agent 提示词](docs/mcp-agent-prompt.md)：可直接粘贴到 AI 客户端的系统提示词

## 合规与许可证

Map_Engine 原创源代码采用 [CC BY-NC 4.0](LICENSE)（知识共享署名—非商业性使用 4.0 国际许可协议）：

- 允许非商业目的 Fork、修改与分发，须保留作者署名、版权与许可声明、许可证链接并注明修改。
- 商业使用（出售或随付费产品分发等）须另行取得权利人许可。
- 第三方代码与依赖适用各自许可证；《卡拉彼丘》及其名称、地图格式、内容与资源权利归各自权利人所有。
- 本工具不保证生成或修改后的地图与任意版本游戏完全兼容，重要地图请自行备份并验证。
