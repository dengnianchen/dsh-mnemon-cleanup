# Mnemon 定时清理 · @dyapple/dsh-mnemon-cleanup

`dsh-mnemon` 会周期性创建 `mnemon-task-v1-*`、`mnemon-run-v1-*`、`mnemon-review-owner-v1-*`、`mnemon-review-v1-*` 等后台会话及其子智能体；任务结束后它只调用 `archiveSession` 归档，不删除 `~/.dsh/sessions` 下的会话目录，也不会清理 `workspace.json` 里已经失效的归档 ID。时间一长，无用条目和会话目录会持续堆积。

这个插件每天在固定时间做一次清理：

- 只识别 Mnemon 自己的会话（上述 ID 前缀）以及它们的子智能体会话树；
- 整棵树里所有会话的创建时间都超过保留期（默认 1 天）才删除；
- 会话处于运行中、仍有写入句柄、被置顶或最近被写过时跳过；
- 物理删除会话目录，同时清理投影缓存、工作区成员关系和归档集合；
- 顺带移除归档集合里已经不存在对应会话文件的 Mnemon 幽灵记录；
- 在「插件 → Mnemon 清理（@dyapple/dsh-mnemon-cleanup）→ 设置」里可以改执行时刻、保留天数和开关，也可以先预演再立即清理。

> DSH 0.4 起设置页迁移到插件面板：打开「插件 → Mnemon 清理 → 设置」。要求 DSH `>=0.4.0-rc.1 <0.5.0-0`。

## 安装

从 GitHub tag 安装：

```text
github:dengnianchen/dsh-mnemon-cleanup#v0.1.0-alpha.5
```

或者让 Agent 调用：

```text
plugin_manager action=install_bundle target=github:dengnianchen/dsh-mnemon-cleanup#v0.1.0-alpha.5
```

装完刷新页面，在「插件 → Mnemon 清理（@dyapple/dsh-mnemon-cleanup）→ 设置」里确认执行时刻和开关。

## 默认行为

| 配置项 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 是否启用每日定时清理 |
| `time` | `04:00` | 每天执行的本地时间（HH:MM） |
| `timezone` | `""` | 空 = 跟随宿主本机时区；也可填 IANA 时区名，如 `Asia/Shanghai` |
| `retentionDays` | `1` | 会话创建时间超过这个天数才会删除（最小 1 小时，最大 365 天） |
| `minAgeMinutes` | `10` | 最近这段时间内被写过的会话先跳过，避免碰到正在收尾的任务 |
| `cleanStaleArchiveEntries` | `true` | 是否同时移除已无对应会话文件的 Mnemon 归档记录 |
| `catchUp` | `true` | 宿主启动时如果错过了当天的那次执行，补跑一次 |

首次安装不会立刻删东西：插件从当前时刻开始计算下一次执行。之后如果宿主在计划时间关机，启动时会补跑错过的最近一次。

配置保存在 `<DSH_HOME>/storages/dsh-mnemon-cleanup/config.json`，运行状态在 `state.json`。如果 profile 的 `cordis.patch.yml` 里给这个插件配了 `config`，它会作为默认值；Settings 保存过的值优先。

## 安全边界

- **只删 Mnemon 会话树**：ID 必须匹配 `mnemon-(task|run|review-owner|review)-v<N>-<uuid>`，或本身是 `origin: "subagent"` 且祖先链上有 Mnemon 会话。普通对话、用户手动从 Mnemon 分叉出来的会话不会被连带删除。
- **整棵树都要过期**：根会话或任一子会话未满保留期，整棵树都跳过。
- **运行保护**：live agent/session、持久化写入句柄、置顶会话、最近活动时间未过保护期的会话都会跳过。
- **不制造孤儿**：先删子会话再删父会话；如果某个子会话删除失败或被跳过，它的祖先也保留。
- **路径校验**：删除前确认会话文件位于 `<DSH_HOME>/sessions` 下的普通目录，目录名必须是该会话 ID 的转义形式。
- 删除后通过 `api-session/removed` 事件通知已连接的客户端。

## 关于「子智能体还在」

DSH 把「父会话有哪些子智能体」作为 `subagent/catalog` 事件永久记在**父会话**里。插件删除子会话目录后，父会话里的这条目录记录不会被 DSH 删除，于是环境面板仍会列出该子智能体，点开时得到 `subagent is unavailable (subagent/not-found)`。

本插件会在客户端隐藏这类幽灵条目：只过滤「ID 是 Mnemon 会话，且客户端没有对应 Session 摘要（只有从目录合成、`updatedAt: 0` 的占位记录）」的目录项，不影响仍在世的子智能体、普通子智能体和 external 任务。父会话自身的日志不会被改写。

## 设置页面

- 显示下次执行时间、上次执行时间、上次结果、当前保留期。
- 修改执行时刻、时区、保留天数、活动保护时长、是否清理失效归档、是否补跑。
- **预演**：只列出会被删除的会话树、跳过的树及原因、失效归档记录数量，不删除任何东西。
- **立即清理**：按当前条件立即执行一次，会给出删除/跳过/失败的数量。

## Host 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/dsh-mnemon-cleanup/state` | 当前配置、下次执行时间、上次结果、运行状态 |
| `POST` | `/api/dsh-mnemon-cleanup/config` | 修改并保存配置，立即重算下一次执行时间 |
| `POST` | `/api/dsh-mnemon-cleanup/run` | `{ "dryRun": true }` 预演；`{ "dryRun": false }` 立即清理 |

## 实现要点

| 部分 | 做法 |
|---|---|
| 定时器 | 宿主插件内的 `setTimeout`，按配置的本地时间计算下一次，执行后重新设定 |
| 会话发现 | `ctx.sessionPersistence.list()` 取得 header、文件路径和大小，不直接解析 zstd 日志 |
| 删除 | 校验路径后 `rm -rf` 会话目录，再清理投影缓存、工作区成员关系和归档集合 |
| 活跃检测 | `ctx.agents.get`、`ctx.sessions.get`、持久化写入句柄和文件 mtime 四层保护 |
| 状态持久化 | `storages/dsh-mnemon-cleanup/state.json`，记录上次完成的计划时刻，支持重启补跑 |
| 设置页 | `plugins.bundle.settings` 槽位，Host 同源 JSON 接口 |

## 变更

- `0.1.0-alpha.5` — 设置页迁移到插件面板「Mnemon 清理 → 设置」页签（`plugins.bundle.settings`，移除 `settings.section` 与图标）；要求 DSH `>=0.4.0-rc.1`。

- `0.1.0-alpha.4` — 修复幽灵子智能体过滤未生效：客户端会为目录里每个子会话合成 `byId` 占位（`updatedAt: 0`），改为按「没有真实 Session 摘要」判断，而不是只看 `byId` 是否存在。
- `0.1.0-alpha.3` — 隐藏父会话子智能体目录中已不存在的 Mnemon 子会话条目；这些幽灵条目是 DSH 保留 `subagent/catalog` 事件而删除子会话后留下的，点击会报 `subagent is unavailable`。
- `0.1.0-alpha.2` — 预演完成提示同时显示失效归档记录数量，避免「0 个会话」掩盖可清理的归档记录。
- `0.1.0-alpha.1` — 首个版本：每日定时清理 Mnemon 会话树、失效归档记录和投影缓存；设置页支持配置、预演与立即清理。

## 开发

```bash
# 沙箱联调：link 安装到 3098 沙箱宿主，改完重启沙箱宿主
DSH_HOME=/home/dengnianchen/projects/test/dsh-sandbox dsh plugin --profile web install link:/home/dengnianchen/projects/dsh-plugins-dev/dsh-mnemon-cleanup

# 本地测试与语法体检
npm test
npm run check
```

## License

MIT
