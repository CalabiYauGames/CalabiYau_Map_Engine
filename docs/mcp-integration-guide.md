# MCP 接入指南

说明如何通过 CalabiYau Map Engine MCP 服务在 AI 客户端或脚本中控制浏览器编辑器。环境与配对步骤见 [startup-guide.md](./startup-guide.md)。

## 架构与调用流程

```text
AI 客户端 ◄── JSON-RPC 2.0 (STDIO / HTTP / SSE) ──► MCP 服务端 (Python) ◄── WebSocket ──► 浏览器编辑器 (Map_Engine)
```

所有地图数据、修订号、撤销栈与自动保存均由浏览器持有，MCP 服务端只负责桥接转发与批量组合。

### 标准调用顺序

1. **发现会话**：调用 `list_sessions`，取得目标标签页的 `browser_session_id`（其余所有工具均需传入）。
2. **读取状态**：调用 `get_state`，取得 `map_session_id`、`revision`、`editing`、`busy`、`read_only`、`grid`、`selection`。
3. **带乐观锁写入**：写操作必须传入 `map_session_id` 与 `expected_revision`（使用上一次 `get_state` 或上一次写操作返回的 `revision`），且要求 `editing: true`、`busy: false`、`read_only: false`。

## 坐标与核心约定

- **网格坐标**：`cell` 为整数 `[x, y, z]`（z 向上），须落在 `grid` 范围内。
- **相机坐标**：世界米制坐标，网格到世界换算为 `world = (-cell_x, cell_z, -cell_y)`（例如 cell `[10, 6, 0]` 对应 world `[-10, 0, -6]`）。`set_camera` 与 `get_camera` 使用同一实际 `target`，可直接往返回放。
- **自由姿态与面板**：`list_items` 中 `free_transform: true` 的物品（如 Item 7 斜坡/面板）支持 `transform: { location_cm, scale?, rotation_degrees? }`（厘米 / 米 / 角度，不占格，可重叠）；`place_quad` / `place_quads` 接受四个厘米角点并自动换算为 Item 7 面板。
- **物品分类（`build_kind`）**：批量搭建仅使用 `voxel`（1×1 方块）；`component` 仅在明确需要时放置；`functional` 为玩法件；`connect_item_id != 0` 的成对套件无法通过 MCP 放置。
- **标识与格式**：所有 Actor 一律使用 `editor_id`（参数名 `actor_ids`），非原生 `actorId`；`rotation_index` 为 `0..3`；`color_linear_rgb` 为 `0..1` 线性 RGB（非 sRGB）。
- **上限与保存**：单次 `actor_ids` 最多 `256` 个；批量放置最多 `4096` 项；分页 `limit` 范围 `1..4096`（默认 `100`）。协议无保存工具，由编辑器自动保存。

## 工具总览

除 `list_sessions` 外均需 `browser_session_id`；写操作（除注明的只读/解算外）均需 `map_session_id` 与 `expected_revision`（下表仅列核心附加参数，完整 schema 以 MCP `tools/list` 为准）。

### 会话、视角与只读查询

| 工具 | 核心参数 | 说明 |
| --- | --- | --- |
| `list_sessions` | 无 | 列出已配对的浏览器标签页 |
| `get_state` | 无 | 获取地图会话、修订号、编辑状态、网格与选区 |
| `get_camera` / `set_camera` | `position`, `target`（`set_camera`） | 读取或设置视口相机（世界米制坐标，不需编辑模式） |
| `capture_view` | `position?`, `target?`, `width?`, `height?`, `image_format?`, `quality?` | 截取视口并保存到服务端本地截图目录 |
| `list_items` | `query?`, `offset?`, `limit?` | 搜索物品目录（含 `build_kind`、`placeable`、`free_transform`、`child_item_id` 等） |
| `list_actors` | `item_id?`, `selected_only?`, `cell_box?`, `offset?`, `limit?` | 分页查询 Actor（可选传快照字段保持翻页一致） |
| `list_links` | `actor_ids?`, `kind?`（`pair`/`group`/`orphan`）, `offset?`, `limit?` | 查询成对套件、有序编组与残留段 |
| `query_space` / `describe_region` | `min_cell`, `max_cell` | 查询区域内物件 / 返回物品统计、包围盒与逐层 ASCII 图 |
| `find_free_space` | `min_cell`, `max_cell`, `size`, `max_results?` | 查找可容纳指定尺寸的空闲锚点 |
| `validate_layout` | `placements` | 只读预检布局，逐项返回冲突原因与修正建议 |

### 放置、变换与批量几何（需编辑模式）

| 工具 | 核心参数 | 说明 |
| --- | --- | --- |
| `select_actors` | `actor_ids`, `mode?`（`replace`/`add`/`toggle`） | 更新选区；空数组 + `replace` 清空选区 |
| `place_actor` | `item_id`, `cell` 或 `transform`, `rotation_index?`, `color_linear_rgb?` | 放置单个物件并返回 `editor_id` |
| `place_actors` | `placements`（最多 4096 项） | 原子批量放置（容忍逐项失败，返回 `placed_actors` 与 `placement_errors`） |
| `apply_layout` | `placements` | 预检通过后整批落图，任一冲突即整体拒绝（`LAYOUT_CONFLICT`） |
| `place_quad` / `place_quads` | `vertices` / `quads`（最多 4096 项） | 用四个厘米角点放置 Item 7 平面矩形面板 |
| `update_actors` | `actor_ids`, `color_linear_rgb?`, `rotation_index?`, `item_id?`, `params?`, `location_cm?`/`location_delta_cm?`/`scale?`/`rotation_degrees?` | 原地更新属性或自由姿态（自由字段仅限 `free_transform` 物件） |
| `move_actors` | `actor_ids`, `delta` | 按整数格子增量整体移动（可能被地图边界钳制，以返回为准） |
| `delete_actors` / `delete_region` | `actor_ids` / `min_cell`, `max_cell`, `item_id?` | 删除指定物件或区域物件（会连带删除 pair 伙伴） |
| `fill_box` / `fill_sphere` | `min_cell`/`max_cell` 或 `center`/`radius`, `item_id`, `mode?`, `skip_occupied?` | 一次填充长方体（`solid`/`shell`/`walls`）或球体（`solid`/`hollow`），仅限 `voxel` |
| `copy_actors` / `mirror_actors` | `actor_ids`, `offset` / `axis`, `origin` | 按偏移复制或按平面镜像（不复制连接） |
| `array_actors` / `polar_array` | `actor_ids`, `direction`/`spacing`/`count` / `center`/`axis`/`count`/`rotate_with_angle?` | 线性阵列或环形阵列（`count` 含原件，不复制连接） |

### 连接、工程对象、模型导入与历史

| 工具 | 核心参数 | 说明 |
| --- | --- | --- |
| `connect_actors` | `main_actor_id`, `child_actor_ids` | 替换式重建编组；主件须声明 `child_item_id` 且子件匹配，顺序即路径，不接受 pair 成员 |
| `disconnect_actors` | `actor_ids` | 断开 pair 或切分 group 链接 |
| `create_scene_object` / `delete_scene_object` | `name`, `actor_ids` / `object_id` | 创建或删除工程对象（删除会连带移除成员 Actor，可撤销） |
| `import_model` / `discard_model` | `path`（配 `origin`）或 `plan_token`, `mode?`, `resolution?`, `target_size?`, `dry_run?`, `overwrite?` / `upload_id` | 导入模型体素化/面板拟合落图（推荐先 `dry_run: true` 再传 `plan_token` 应用；`dry_run: true` 与 `discard_model` 无需快照参数） |
| `undo` / `redo` | 无 | 走编辑器统一历史（可能影响用户手动操作） |

## 错误处理

| 错误码 | 含义与处理 |
| --- | --- |
| `REVISION_CONFLICT` / `STALE_SESSION` | 地图已变化或已切换；重新调用 `get_state` 并重新规划，禁止原样重试 |
| `EDIT_MODE_REQUIRED` | 未进入编辑模式；请用户按 `Ctrl+E` |
| `EDITOR_BUSY` | 编辑器正忙；稍等后重新查询状态 |
| `READ_ONLY` / `UNSUPPORTED_PREVIEW` | 只读或预览状态；不可强行修改 |
| `BROWSER_NOT_CONNECTED` / `BROWSER_DISCONNECTED` / `BROWSER_TIMEOUT` | 连接断开或超时；**改动结果未知，禁止盲目重放写操作**，应先 `list_sessions` 与 `get_state` 核对 |
| `CELL_OCCUPIED` / `OUT_OF_BOUNDS` / `MOVE_REJECTED` / `LAYOUT_CONFLICT` | 坐标占用、越界或布局冲突；按返回详情调整坐标后重试 |
| `ITEM_NOT_PLACEABLE` / `ITEM_NOT_FREELY_PLACEABLE` / `ACTOR_NOT_FREELY_PLACEABLE` | 物品不可放置或不支持自由姿态；查 `list_items` 后调整 |
| `ITEM_NOT_CONNECTABLE` / `CHILD_ITEM_MISMATCH` / `ACTOR_IN_PAIR` | 连接契约不满足或成员在 pair 中（先 `disconnect_actors`） |

## 相关文档

- [启动与环境指南](./startup-guide.md)
- [MCP Agent 提示词](./mcp-agent-prompt.md)
- 完整桥接帧格式与错误细节见 `CalabiYau_map_engine_mcp` 仓库的 `docs/protocol.md`
