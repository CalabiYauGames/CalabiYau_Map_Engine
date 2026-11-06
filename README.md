<p align="center">
  <img src="public/map-engine-logo.png" alt="CalabiYau Map Engine" width="560">
</p>

面向《卡拉彼丘》UGC `.data` 地图的轻量化第三方地图编辑器。Map_Engine 以浏览器为运行环境，提供本地地图工作区、三维预览、基础编辑和资产转换能力，无需常驻后端服务。

> [!IMPORTANT]
> 本项目是非官方社区工具，与游戏开发商或发行方不存在隶属、合作或授权关系。请仅使用自己合法取得且有权处理的地图和资源，并在操作前备份原始 `.data` 文件。

## 核心功能

- **本地地图工作区**：挂载本地目录，递归浏览 `.data` 地图；支持新建、打开、重命名、复制、移动、删除、写回与另存为。
- **三维地图预览**：使用 Three.js 渲染地图，支持网格、对选中游离结构体/对象/预制件的临时显示开关、绑定关系连线开关、NavMesh、相机取景，以及可调节的画质与环境预览。
- **基础编辑器**：提供选择、放置、涂装、删除、变换、连接六种工具；“选中内容”面板默认采用框选完成后打开编辑器右侧独立侧边栏的方式，可在设置 → 编辑与保存中切回原始右键菜单；放置、涂装和删除的笔刷设置也在其中设置单点、方形或圆形笔刷，并把方形/圆形切换为平面或立体（立方体/球体）；笔刷大小与间距支持滑杆和精确输入，间距可按外沿或中心计算并随笔刷大小自适应，上限随当前地图变化，落笔格数不设额外上限；放置支持实心或空心笔刷、覆盖或仅填空格，并同时显示、分别输入和记忆 XY 面（Z 层）/YZ 面（X 层）建造层；区域空心填充会为平面保留边框、为立体保留外壳；支持复制/剪切/粘贴、旋转、移动、缩放、三轴布局翻转、吸附、撤销与重做。
- **地图设置**：可编辑地图名称、尺寸、玩法模式、地板和天空预设；设置会随地图保存。
- **图片转地图画**：把图片转换为染色方块墙或缩放板材画，可预览、追加到当前地图或生成新地图。
- **模型转像素方块**：将 `GLB`、`glTF`、`OBJ`、`STL`、`FBX`、`PLY`、`VOX` 等模型转换为可写入地图的物件；“自适应塑形”先生成完整的轴对齐体素主体，普通方块与 Item 7 斜坡可共同参与逐体素选色，再由旋转后的 Item 7 原子替换收益合格的规则斜面和平滑弧面；只选择斜坡时也会通过拉伸覆盖完整模型。也可切换“经典体素”，或在“全尺寸模式”中固定使用 Item 7 拟合斜面并拉伸合并其余同色体素。支持设置三轴成品尺寸、锁定比例、垂直/水平旋转，同时选择 `.bin`、`.mtl` 与贴图旁车文件，或直接导入包含完整资源的 `ZIP`。
- **离线资产烘焙**：可从用户自行准备的已提取资源生成物品表、网格、纹理、图标和环境库，用于更完整的物品与场景预览。

## 使用流程

1. 启动 Map_Engine 后，点击“打开”并授权一个包含 `.data` 文件的本地目录。
2. 在工作区中打开已有地图，或新建空白地图。
3. 进入编辑模式进行物件编辑，或在“工具”面板中使用图片/模型转换器生成内容。
4. 使用 `Ctrl+S` 写回原文件；没有可写回源文件时使用“另存为”创建新的 `.data` 文件。

地图内容由浏览器本地读取和写入，运行时不需要后端 API。首次选择目录或重新获得权限时，浏览器会请求读写授权。

MCP 相机坐标使用世界米制坐标。地图网格 cell `[x, y, z]` 换算为世界坐标 `world = (-cell_x, cell_z, -cell_y)`；例如 cell `[10, 6, 0]` 对应 world `[-10, 0, -6]`。`set_camera` 与 `get_camera` 返回同一个实际 target，可直接用于往返回放。

## 快速开始

### 环境要求

- Node.js `20.19+`（推荐使用 `22 LTS`）
- Rustup（项目固定使用 Rust `1.93.0`，并自动安装 `wasm32-unknown-unknown` 目标）
- 桌面版 Chrome 或 Edge。地图目录读写依赖 File System Access API，Firefox 和 Safari 不支持该工作流。
- WebGL2；建议开启浏览器硬件加速以获得可用的三维预览性能。

### Rust/WASM 配置

项目根目录的 `rust-toolchain.toml` 会固定 Rust `1.93.0`，并配置 `wasm32-unknown-unknown` 编译目标。安装 Rustup 后重新打开终端，再确认以下命令可用：

```bash
rustup --version
cargo --version
```

首次运行需要联网下载固定的 Rust 工具链、WASM 编译目标和 Cargo 依赖。`npm run dev`、`npm run build` 和 `npm test` 都会先调用 Cargo 生成加密的 WASM 包，不需要额外安装 `wasm-pack` 或 `wasm-bindgen-cli`。

如果终端提示找不到 `cargo`，请重新打开终端；仍不可用时，将 Rustup 安装目录下的 Cargo 可执行文件目录加入 `PATH`（Windows 默认是 `%USERPROFILE%\.cargo\bin`，Linux 和 macOS 默认是 `$HOME/.cargo/bin`）。

克隆项目并在仓库根目录执行：

```bash
git clone https://github.com/CalabiYauGames/CalabiYau_Map_Engine.git
cd CalabiYau_Map_Engine
npm ci
npm run dev
```

打开 [http://127.0.0.1:5173](http://127.0.0.1:5173)。开发命令会自动构建并生成加密的 WASM 地图核心。

## 准备完整资产库

`generated/` 是不随 Git 提交的本地生成目录。缺少它时，应用仍可启动和处理地图，但物品、网格、贴图、图标或环境可能以占位内容显示。若要获得完整预览，请使用合法取得、已准备好的游戏资源目录生成资产库。

资产烘焙工具需要 Python，并将输出默认写入 `generated/`：

```powershell
python -m tools.map_baker items       --paks <paks-directory>
python -m tools.map_baker assets      --paks <paks-directory>
python -m tools.map_baker meshes      --paks <paks-directory>
python -m tools.map_baker textures    --paks <paks-directory>
python -m tools.map_baker icons       --paks <paks-directory>
python -m tools.map_baker environment --paks <paks-directory>
```

这些命令分别生成物品表、ItemID 到资源映射、网格、纹理、物品及推塔射击卡牌图标与环境库，可通过环境变量指定工作区根目录：

```powershell
$env:CALABIYAU_ROOT = "这里需要已解包好的游戏资源"
```

卡丘UGC地图快捷路径：%USERPROFILE%\AppData\Local\CalabiYau\Saved\UGCMap

请勿将游戏资源、烘焙产物或他人地图未经许可地提交、发布或再分发。

## 常用快捷键

| 快捷键 | 操作 |
| --- | --- |
| `F1` | 按键设置 |
| `Ctrl+E` | 进入或退出编辑模式 |
| `1` - `6` | 选择、放置、涂装、删除、变换、连接 |
| `Ctrl+Z` / `Ctrl+Y` | 撤销 / 重做 |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | 复制 / 剪切 / 粘贴选区 |
| `Ctrl+D` | 复制选中的物件 |
| `Ctrl+S` | 保存到原文件；无原文件时另存为 |
| `W` / `A` / `S` / `D` | 相机水平移动 |
| `Space` / `左 Alt` | 相机垂直上升 / 下降 |
| `Q` / `E` / `R` | 变换工具下切换移动 / 旋转 / 缩放 |
| `Ctrl+左键` | 涂装工具下吸取方块颜色；拖动变换手柄时临时关闭吸附 |
| `左键单击` / `中键拖动或单击两点` | 选择单个物件 / 区域选择 |
| `Enter` | 对当前区域选区应用当前工具 |
| `Home` / `F` | 返回默认视角 / 聚焦选中物件 |
| `G` | 打开选中物件的属性设置（仅支持带自定义属性的同类物件） |
| `V` | 打开模块设置（仅推塔射击模式） |
| `Delete` / `Backspace` | 删除选中物件 |

## 开发、测试与构建

```bash
# 运行单元测试一次（非监听模式；UGC 字节级用例在较慢机器上需要更长时间）
npm run test -- --run --testTimeout 15000

# 生成生产构建；生成的资产会复制到 dist/artifacts
npm run build

# 本地预览生产构建
npm run preview
```

项目由 React、TypeScript、Vite、Three.js 和 Zustand 构建。核心目录如下：

| 路径 | 说明 |
| --- | --- |
| `wasm/ugc-core/` | 受保护的 `.data` 解析、编译、校验与写入核心 |
| `src/data/ugc/wasmProtocol.ts` | 应用与 WASM 核心之间的扁平二进制协议 |
| `src/editor/` | 编辑模型、选区、变换、连接与撤销逻辑 |
| `src/scene/` | Three.js 场景、相机、环境、光照与渲染 |
| `src/tools/` | 图片转地图、模型体素化等前端转换工具 |
| `tools/map_baker/` | 离线资产烘焙命令 |

## 合规与许可证

- 《卡拉彼丘》及其相关名称、地图格式、游戏内容和资源的权利归各自权利人所有。
- 本仓库当前未附带项目许可证；在许可证明确前，请勿假定其代码、品牌或衍生资源可被自由使用、修改或再分发。
- 本工具不保证生成或修改后的地图与任意版本游戏完全兼容。重要地图请保留原始备份，并自行验证结果。
