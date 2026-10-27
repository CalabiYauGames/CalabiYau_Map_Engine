# CalabiYau Map Engine MCP 接入指南

本文档详细说明如何在 AI 应用或脚本中集成 CalabiYau Map Engine MCP 服务，实现对编辑器的编程化控制。

## 前置条件

- ✅ 已完成 Map_Engine 的启动配置（参见 [startup-guide.md](./startup-guide.md)）
- ✅ 已安装并配对 MCP 服务（参见后端仓库 `README.md`）
- ✅ 浏览器中已打开一个地图并进入编辑模式
- ✅ MCP 服务已启动（STDIO、Streamable HTTP 或 SSE 模式）

## MCP 架构概览

```
┌─────────────────┐      JSON-RPC 2.0       ┌──────────────────┐
│   AI 客户端     │ ◄──────────────────────► │   MCP 服务端     │
│  (Claude, etc)  │   STDIO / HTTP / SSE     │    (Python)      │
└─────────────────┘                          └──────────────────┘
                                                      │
                                               WebSocket (桥接)
                                                      │
                                             ┌────────▼─────────┐
                                             │  浏览器编辑器     │
                                             │  (TypeScript)    │
                                             └──────────────────┘
```

**核心流程**：
1. AI 客户端通过 MCP 协议向 Python 服务端发送工具调用请求
2. Python 服务端通过 WebSocket 桥接转发到浏览器
3. 浏览器执行编辑器操作并返回结果
4. 结果沿原路返回给 AI 客户端

## 基础工作流

### 1. 发现浏览器会话

所有地图操作都需要指定目标浏览器标签页，使用 `list_sessions` 获取：

```json
{
  "jsonrpc": "2.0",
  "method": "tools/call",
  "params": {
    "name": "list_sessions",
    "arguments": {}
  },
  "id": 1
}
```

**响应示例**：
```json
{
  "sessions": [
    {
      "browser_session_id": "8f56d955-cde1-4cf4-8bb6-02a6259f93d4",
      "label": "CalabiYau Map Engine",
      "connected_at": "2024-03-20T14:30:00Z"
    }
  ]
}
```

⚠️ **重要**：`browser_session_id` 是后续所有操作的必需参数。

### 2. 查询地图状态

使用 `get_state` 获取当前地图的会话标识和修订号：

```json
{
  "name": "get_state",
  "arguments": {
    "browser_session_id": "8f56d955-cde1-4cf4-8bb6-02a6259f93d4"
  }
}
```

**响应示例**：
```json
{
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161",
  "revision": 7,
  "editing": true,
  "busy": false,
  "read_only": false,
  "map": {
    "id": "example-map-001",
    "name": "测试地图"
  },
  "grid": { "x": 100, "y": 100, "z": 20 },
  "selection": [3, 5, 7],
  "selection_count": 3,
  "selection_truncated": false,
  "can_undo": true,
  "can_redo": false,
  "dirty": false
}
```

**关键字段**：
- `map_session_id`：地图会话标识，写操作必需
- `revision`：当前修订号，实现乐观锁
- `editing`：是否处于编辑模式
- `busy`：编辑器是否正忙
- `read_only`：是否只读状态

### 3. 乐观锁机制

所有写操作都需要传入：
- `map_session_id`：确保操作针对正确的地图
- `expected_revision`：期望的修订号

**修订冲突处理**：
```json
{
  "error": {
    "code": "REVISION_CONFLICT",
    "message": "The map changed; query its current state before retrying.",
    "details": {
      "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161",
      "revision": 8
    }
  }
}
```

当收到 `REVISION_CONFLICT` 时：
1. ❌ 不要自动重试
2. ✅ 重新调用 `get_state` 获取最新状态
3. ✅ 重新评估操作是否仍然合理
4. ✅ 使用新的修订号重新提交

## 工具详解

### 会话与状态查询

#### list_sessions

列出所有已配对的浏览器标签页。

**参数**:无

**响应示例**:
```json
{
  "sessions": [
    {
      "browser_session_id": "8f56d955-cde1-4cf4-8bb6-02a6259f93d4",
      "label": "CalabiYau Map Engine",
      "connected_at": "2024-03-20T14:30:00Z"
    }
  ]
}
```

#### get_state

读取当前地图的完整状态,包括修订号、网格尺寸、选区、历史记录等。

**参数**:
```typescript
{
  browser_session_id: string   // 必需
}
```

**响应字段**:
- `map_session_id`: 地图会话标识
- `revision`: 当前修订号
- `editing`: 是否处于编辑模式
- `busy`: 编辑器是否正忙
- `read_only`: 是否只读状态
- `map`: 地图元数据 (id, name)
- `grid`: 网格尺寸 {x, y, z}
- `selection`: 选中的 actor editor_id 数组
- `selection_count`: 选区物体数量
- `can_undo`: 是否可撤销
- `can_redo`: 是否可重做
- `dirty`: 是否有未保存更改

### 物品与 Actor 查询

#### list_items

查询编辑器已加载的物品目录,支持搜索和分页。

**参数**:
```typescript
{
  browser_session_id: string   // 必需
  query?: string               // 可选,最长 200 字符
  offset?: number              // 可选,默认 0
  limit?: number               // 可选,默认 100,范围 1-500
}
```

**响应示例**:
```json
{
  "items": [
    {
      "item_id": 1001,
      "name": "木质围墙",
      "category": "建筑",
      "placeable": true
    },
    {
      "item_id": 2003,
      "name": "石柱",
      "category": "装饰",
      "placeable": true
    }
  ],
  "total": 256,
  "offset": 0,
  "limit": 100
}
```

⚠️ 注意:`placeable: false` 的物品不能通过 `place_actor` 放置。

#### list_actors

列出地图中的 Actor (放置的物体),支持分页和过滤。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  offset?: number                  // 可选,默认 0
  limit?: number                   // 可选,默认 100,范围 1-500
  item_id?: number                 // 可选,按物品 ID 过滤
  selected_only?: boolean          // 可选,仅返回选中的 Actor
  map_session_id?: string          // 可选,用于乐观锁
  expected_revision?: number       // 可选,用于乐观锁
}
```

**响应示例**:
```json
{
  "actors": [
    {
      "editor_id": 5,
      "item_id": 1001,
      "position": [10, 20, 0],
      "rotation": [0, 0, 90],
      "scale": [1, 1, 1],
      "selected": true
    },
    {
      "editor_id": 7,
      "item_id": 2003,
      "position": [15, 25, 0],
      "rotation": [0, 0, 0],
      "scale": [1, 1, 1],
      "selected": false
    }
  ],
  "total": 128,
  "offset": 0,
  "limit": 100,
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161",
  "revision": 7
}
```

⚠️ **重要**:所有写操作都使用 `editor_id`,不是原生的 `actor_id`。

#### list_links

列出地图中的所有连接关系,包括 pair (成对) 和 group (组) 链接。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  map_session_id?: string          // 可选,用于乐观锁
  expected_revision?: number       // 可选,用于乐观锁
}
```

**响应示例**:
```json
{
  "links": [
    {
      "type": "pair",
      "members": [12, 13]
    },
    {
      "type": "group",
      "main": 20,
      "children": [21, 22, 23]
    }
  ],
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161",
  "revision": 7
}
```

### 编辑操作

#### place_actor

在地图中放置一个新物体。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  map_session_id: string           // 必需
  expected_revision: number        // 必需
  item_id: number                  // 必需
  cell: [number, number, number]   // 必需,整数网格坐标 [x, y, z]
  rotation?: [number, number, number]  // 可选,欧拉角 [pitch, yaw, roll]
  scale?: [number, number, number]     // 可选,缩放 [x, y, z]
}
```

**响应示例**:
```json
{
  "editor_id": 42,
  "revision": 8,
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161"
}
```

⚠️ 注意:
- `cell` 必须是整数网格坐标,不是世界空间坐标
- 放置会自动进入历史记录,可撤销
- 如果物品的 `placeable` 为 `false`,操作会失败

#### move_actors

移动一个或多个 Actor 到新位置。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  map_session_id: string           // 必需
  expected_revision: number        // 必需
  editor_ids: number[]             // 必需,最多 256 个
  offset: [number, number, number] // 必需,相对偏移量 [dx, dy, dz]
}
```

**响应示例**:
```json
{
  "moved_count": 3,
  "revision": 9,
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161"
}
```

⚠️ 注意:`offset` 是相对偏移,不是绝对位置。

#### delete_actors

删除一个或多个 Actor。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  map_session_id: string           // 必需
  expected_revision: number        // 必需
  editor_ids: number[]             // 必需,最多 256 个
}
```

**响应示例**:
```json
{
  "deleted_count": 3,
  "revision": 10,
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161"
}
```

⚠️ 注意:删除会连带解除该 Actor 的所有链接关系。

#### select_actors

改变当前选区。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  map_session_id: string           // 必需
  expected_revision: number        // 必需
  editor_ids: number[]             // 必需,最多 256 个,空数组表示清空选区
  mode: "set" | "add" | "remove"   // 必需,选择模式
}
```

**响应示例**:
```json
{
  "selection_count": 5,
  "revision": 11,
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161"
}
```

**选择模式**:
- `set`: 替换整个选区
- `add`: 添加到选区
- `remove`: 从选区移除

### 连接管理

#### connect_actors

创建或重建一个 group 链接,将多个子物体连接到主物体。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  map_session_id: string           // 必需
  expected_revision: number        // 必需
  main_editor_id: number           // 必需,主物体
  child_editor_ids: number[]       // 必需,至少 1 个,最多 256 个
}
```

**响应示例**:
```json
{
  "revision": 12,
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161"
}
```

⚠️ **重要约束**:
- 主物体必须声明一个 `ChildItemID`,所有子物体的 `item_id` 必须匹配这个 ID
- 连接会**替换**现有的成员关系
- 子物体顺序决定了路径顺序
- Pair 链接的成员不能作为 connect 目标
- 如果主物体已在另一个 group 中,操作会失败

#### disconnect_actors

解除一个或多个 Actor 的所有链接关系。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  map_session_id: string           // 必需
  expected_revision: number        // 必需
  editor_ids: number[]             // 必需,最多 256 个
}
```

**响应示例**:
```json
{
  "revision": 13,
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161"
}
```

⚠️ 注意:解除链接后,这些 Actor 变为独立物体。

### 历史记录

#### undo

撤销上一次操作。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  map_session_id: string           // 必需
  expected_revision: number        // 必需
}
```

**响应示例**:
```json
{
  "revision": 12,
  "can_undo": true,
  "can_redo": true,
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161"
}
```

#### redo

重做上一次撤销的操作。

**参数**:
```typescript
{
  browser_session_id: string       // 必需
  map_session_id: string           // 必需
  expected_revision: number        // 必需
}
```

**响应示例**:
```json
{
  "revision": 13,
  "can_undo": true,
  "can_redo": false,
  "map_session_id": "ca8cbb99-5bc6-4d19-bf6b-92c919b67161"
}
```

## 完整工作流示例

### 示例 1: 放置三个围墙并连接成组

```python
# 1. 获取会话
sessions = await list_sessions()
browser_id = sessions["sessions"][0]["browser_session_id"]

# 2. 获取当前状态
state = await get_state(browser_id)
map_id = state["map_session_id"]
rev = state["revision"]

# 3. 搜索围墙物品
items = await list_items(browser_id, query="围墙")
wall_item_id = items["items"][0]["item_id"]

# 4. 放置三个围墙
wall1 = await place_actor(browser_id, map_id, rev, wall_item_id, [10, 20, 0])
rev = wall1["revision"]

wall2 = await place_actor(browser_id, map_id, rev, wall_item_id, [11, 20, 0])
rev = wall2["revision"]

wall3 = await place_actor(browser_id, map_id, rev, wall_item_id, [12, 20, 0])
rev = wall3["revision"]

# 5. 将三个围墙连接成路径 (假设 wall1 是主物体)
result = await connect_actors(
    browser_id,
    map_id,
    rev,
    wall1["editor_id"],
    [wall2["editor_id"], wall3["editor_id"]]
)
```

### 示例 2: 查找并删除所有特定物品

```python
# 1. 获取状态
state = await get_state(browser_id)
map_id = state["map_session_id"]
rev = state["revision"]

# 2. 列出所有石柱 (item_id = 2003)
actors = await list_actors(browser_id, item_id=2003, limit=500)

# 3. 删除所有石柱
if actors["actors"]:
    ids = [a["editor_id"] for a in actors["actors"]]
    result = await delete_actors(browser_id, map_id, rev, ids)
    print(f"Deleted {result['deleted_count']} actors")
```

### 示例 3: 批量移动选中物体

```python
# 1. 获取状态
state = await get_state(browser_id)
map_id = state["map_session_id"]
rev = state["revision"]

# 2. 如果有选区,向右移动 5 格
if state["selection"]:
    result = await move_actors(
        browser_id,
        map_id,
        rev,
        state["selection"],
        [5, 0, 0]  # 沿 X 轴移动 5 格
    )
    print(f"Moved {result['moved_count']} actors")
```

## 错误处理

### 常见错误码

| 错误码 | 含义 | 处理方式 |
| --- | --- | --- |
| `REVISION_CONFLICT` | 修订号冲突 | 重新调用 `get_state` 获取最新状态 |
| `NOT_EDITING` | 不在编辑模式 | 提示用户进入编辑模式 (`Ctrl+E`) |
| `BUSY` | 编辑器正忙 | 等待 1-2 秒后重试 |
| `READ_ONLY` | 地图只读 | 无法修改,检查文件权限 |
| `SESSION_NOT_FOUND` | 浏览器会话不存在 | 重新调用 `list_sessions` |
| `INVALID_ITEM_ID` | 无效的物品 ID | 使用 `list_items` 验证 ID |
| `INVALID_EDITOR_ID` | 无效的 editor_id | 使用 `list_actors` 验证 ID |
| `LINK_CONSTRAINT_VIOLATION` | 链接约束冲突 | 检查主物体的 `ChildItemID` 和子物体的 `item_id` |

### 超时与重连

如果 WebSocket 连接断开或超时:

1. ❌ **不要盲目重放操作**
2. ✅ 重新调用 `list_sessions` 检查会话是否仍然存在
3. ✅ 调用 `get_state` 确认地图的当前状态
4. ✅ 根据实际状态决定是否继续

## 最佳实践

### 1. 始终验证状态

在每次写操作前,确保:
- 地图处于编辑模式 (`editing: true`)
- 编辑器不忙 (`busy: false`)
- 地图不是只读 (`read_only: false`)

### 2. 小批量操作

单次操作不要超过 256 个 Actor,如果需要处理更多,分批进行。

### 3. 使用乐观锁

所有写操作都传入 `expected_revision`,让编辑器检测冲突。

### 4. 保留撤销机会

所有修改都自动进入历史记录,提示用户可以用 `Ctrl+Z` 撤销。

### 5. 搜索优化

使用 `list_items` 的 `query` 参数而不是获取所有物品再过滤。

### 6. 链接验证

在 `connect_actors` 前,先用 `list_items` 确认主物体和子物体的 `item_id` 兼容性。

## 下一步

- 查看 [启动流程文档](./startup-guide.md) 了解如何配置开发环境
- 查看后端仓库的 `docs/protocol.md` 了解完整的桥接消息格式
- 查看 `tools.py` 了解工具的完整参数定义
