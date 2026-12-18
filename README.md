# dsh-session-tools

DSH 的只读会话历史接口。Agent 在 Bash 中用随包的 `dsh-sessions` 命令读取 Unix socket 上的 NDJSON，再用 `jq` 筛选或统计；插件不注册会话工具。使用随包提供的 [session-stream skill](<skills/session-stream/SKILL.md>)获取可直接运行的例子。

## 配置

在 profile 中安装并启用本包组合包（通过 `dsh.bundle.patch` 挂载 `cordis.patch.yml`），或在 patch 中显式声明插件行。本包不替换查询 provider。Host 须提供 `sessionQuery`、`profileContext`、`shellEnv` 和 `skills`；搜索使用支持多会话／全库事件检索的 Session Query 与 SQLite provider。
构建依赖为 DSH `0.3.0-rc.1`。`/events` 通过观察点的只读 `SessionData.readEvents` 分批读取，读取期间追加的消息留待下次请求。`/sessions` 和 `group=event` 需要同基线的分页 Query fork；缺少该能力时返回 HTTP 503 和 `SESSION_STREAM_QUERY_UNAVAILABLE`，不扫描原始日志。

```yaml
- insert:
    - id: session-tools
      name: dsh-session-tools
      # Optional absolute path:
      # config:
      #   socketPath: /home/me/.dsh/run/custom-session.sock
```

默认地址为 `$DSH_HOME/run/session-stream-<profile>.sock`（目录 `0700`，socket `0600`）。覆盖地址必须是绝对路径；插件会以 `0700` 创建缺失的上级目录，不修改覆盖地址已存在的目录权限。启动时，如果该路径上的 socket 仍有服务在监听，插件拒绝启动；只有无人监听的残留 socket 会被替换。卸载会关闭服务并移除 socket。同一 DSH_HOME 下同时运行同名 profile 时，为每个实例指定不同地址。

**隔离实例不要把 `DSH_HOME` 设在 `/tmp`。** Linux 的 bwrap `workspace-write` 沙箱以 tmpfs 覆盖 `/tmp`，沙箱里的 Bash 看不到 Host 的 socket。Windows 不支持。Web GUI 搜索不经过该接口。

## 接口

在 Agent 的 Bash 中，`DSH_SESSION_STREAM` 指向该 socket，`DSH_SESSION_CLI` 指向随包的 `bin/dsh-sessions`。命令形式为 `"$DSH_SESSION_CLI" [--socket PATH] [--profile NAME] [--max-time 秒] <sessions|search|events|trace> [name=value ...]`：每个 `name=value` 变成一个 URL 编码的查询参数，同名可重复；输出原样是下表的 NDJSON。它只是 `curl` 的薄封装，不读 SQLite 或会话文件；也可以直接用 `curl --get --data-urlencode` 访问 socket。会话 ID 要原样使用完整值：有的以 `session-` 开头，有的是裸 UUID，不要增删前缀。已知 ID 直接用 `session=ID` 查询，不必先列出全部会话。每行一个 JSON 值，内部翻页，不暴露 cursor。默认搜索当前 Host provider 可见的全库。

| GET | 参数 | 响应行 |
| --- | --- | --- |
| `/sessions` | 可选 `cwd`、`limit`、最多 50 个 `session` | `header`（含 `id`、`cwd` 和可选 `parentSession`）、`title`（字符串或 `null`）及 `live`、`persisted` 等元数据 |
| `/search` | 必须传 `q` 和 `group=session\|event`；可选 `cwd`、`limit`、最多 50 个 `session` | 按 provider 排序的会话命中（含 `header`、`bestMatch`）或事件命中（含 `sessionId`、`session`、`seq`、`type`、`snippet`） |
| `/events` | 1–50 个 `session`；可选 `types`（逗号分隔）、`after_seq`（不含）、`until_seq`（含） | 原始事件加顶层 `session_id`；按会话输入顺序、会话内按 `seq` 排序 |
| `/trace` | 一个 `session` | `target`、`ancestors`、`descendants`、`complete`；完整时含 `root`，否则含 `unresolvedParentId` |

### 按日期统计

日期参数均为非负 Unix 毫秒，下界含、上界不含，按指定时区分别换算起止时刻。先确定要数的是新建会话、关键词命中，还是发生过目标事件的会话。

- `/sessions` 用 `created_from`、`created_before` 限定创建日期。`fields=header` 跳过标题查询，保留 `header.parentSession`、`live`、`persisted` 和可用时的 `modifiedAt`。过滤后才应用 `limit`。
- `/sessions` 的 `modified_from`、`modified_before` 筛选持久化文件修改时间，不是事件时间。实时会话即使未落盘也保留为候选。非实时记录缺少修改时间时返回 `SESSION_STREAM_MTIME_UNAVAILABLE`，需配套支持 `modifiedAt` 的 JSONL 与 Query，不能取消过滤重试。目录缓存可能短暂滞后，复制、迁移或保留旧时间戳会影响候选范围。
- `/events` 和 `/search` 用 `from_time`、`before_time` 限定事件时间。搜索仍需关键词，按时间过滤后再分组。原文按既有方式读取，用 `own_only=true` 跳过继承前缀；不传则保持原行为。

统计窗口内的活动用 `sessions fields=header modified_from=$START created_before=$END` 先看候选规模。不要用 `modified_before=$END` 排除随后又续聊的会话。仅对候选 ID 分批执行 `events session=… own_only=true from_time=$START before_time=$END types=…`，按命中事件的 `session_id` 去重，子会话单列。候选太宽时先缩小项目或日期范围，不自动遍历原文。

- `cwd` 是会话元数据中的精确绝对目录，不是权限隔离。限制范围时显式传入。查询语法由 provider 解析。索引预热期间，一个 `/search` 请求总共最多等待 120 秒。索引失败时不扫日志补搜索结果。中文、日文、韩文按任意连续片段匹配。索引不收工具调用事件、系统注入的用户消息（指令、skill 目录、运行时上下文等提醒）和超过 10000 字符的工具结果，这些内容用 `/events` 读原文后自行过滤。
- `limit` 为正安全整数，省略时返回全部结果；常见词的命中可能有数万行，`/search` 和 `/sessions` 应带上 `limit`。`/sessions` 不带 `session` 时按新到旧列出，返回行数越多越慢；已知 ID 时传 `session`，只返回这些会话。请求必须使用 GET；未知参数、非重复参数多次出现、目标 ID 不存在均报错。
- `/events` 默认排除 `request/header` 和 `system/message`；显式 `types` 可选中它们。每个会话取一次固定观察点（含尚未持久化的实时事件），不是持续订阅。不做历史消息折叠或事件正文裁剪。

```bash
set -o pipefail
"$DSH_SESSION_CLI" sessions "cwd=$PWD" limit=10 | jq -c '{id: .header.id, title, cwd: .header.cwd}'
# Equivalent raw request:
curl -sS --fail-with-body --max-time 300 --unix-socket "$DSH_SESSION_STREAM" --get http://localhost/sessions \
  --data-urlencode "cwd=$PWD" --data-urlencode limit=10
```

Socket 的选择顺序：`--socket`；`--profile NAME` 对应 `${DSH_HOME:-$HOME/.dsh}/run/session-stream-NAME.sock`；`DSH_SESSION_STREAM`；最后在 `${DSH_HOME:-$HOME/.dsh}/run/` 下找 `session-stream-*.sock`，恰好一个时使用，多个时列出并要求 `--profile`，没有时报错（Host 未运行或未安装本插件）。查询失败时命令以 curl 的非零状态退出；参数或 socket 有问题时以状态 2 退出。

### 远端机器

脚本自包含，只需要 `bash` 和 `curl`。查询另一台机器的会话时，把它经 ssh 交给远端的 `bash -s`，连接远端 Host 自己的 socket，覆盖远端的索引搜索和实时会话；远端不安装、不写入任何文件：

```bash
ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ClearAllForwardings=yes -o ForwardAgent=no -o ForwardX11=no nas \
  bash -s -- "$(printf '%q ' search 'q=connection refused' group=session limit=5)" < "$DSH_SESSION_CLI"
```

ssh 把参数拼成一个字符串交给远端 shell，所以参数要先经 `printf '%q '` 转义。远端 Bash 没有 `DSH_SESSION_STREAM`，按上面的顺序自动发现 socket。完整说明见 skill 的 [remote.md](<skills/session-stream/remote.md>)。

### 错误

发出首行之前发生错误时，响应为非 2xx 和一行 NDJSON：

```json
{"error":{"code":"SESSION_QUERY_SESSION_NOT_FOUND","message":"Sessions not found: some-id"}}
```

已发出记录后出错时，插件追加相同格式的错误行并中止传输。**出现 `error` 行或命令非零，结果不完整。** `dsh-sessions` 把错误行原样输出到 stdout，并以 curl 的非零状态退出。Bash 管道使用 `set -o pipefail`，避免 `jq` 的成功退出掩盖查询失败；`--max-time`（默认 300 秒）让停住的传输报错退出，不会一直挂着。

设计与平台验证见 [ADR 0007](<docs/adr/0007-session-stream.md>)，命令行封装见 [ADR 0009](<docs/adr/0009-session-cli.md>)。
