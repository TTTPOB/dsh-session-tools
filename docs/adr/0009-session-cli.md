# ADR 0009：会话数据流的命令行封装

- 状态：Accepted（已采纳）

## 背景

[ADR 0007](<0007-session-stream.md>) 让模型在 Bash 中用 `curl` 访问 Unix socket。每次查询都要写 `curl -sS --fail-with-body --max-time 300 --unix-socket "$DSH_SESSION_STREAM" --get http://localhost/… --data-urlencode …`，参数一多命令就很长，容易漏掉 `--fail-with-body` 或 `--max-time`。查询其他机器（NAS、服务器）的会话时，原有做法是扫描远端日志，拿不到远端的索引搜索和尚未持久化的实时事件。

## 决定

随包提供 bash 脚本 `bin/dsh-sessions`，Agent 的 Bash 通过 `DSH_SESSION_CLI` 拿到它的绝对路径，与 `DSH_SESSION_STREAM` 的注入条件相同。命令形式为 `dsh-sessions [--socket PATH] [--profile NAME] [--max-time 秒] <sessions|search|events|trace> [name=value ...]`。

- 脚本只是 `curl` 的薄封装：每个 `name=value` 变成一个 `--data-urlencode`，输出原样是 NDJSON，`jq` 过滤不变。它不打开 SQLite 或会话文件，不校验端点参数（由服务端校验），不重试，不缓存。错误行照常写到 stdout，退出码沿用 curl 的非零状态；参数或 socket 问题以状态 2 退出。
- Socket 的选择顺序：`--socket`；`--profile` 对应的 `${DSH_HOME:-$HOME/.dsh}/run/session-stream-<profile>.sock`；`DSH_SESSION_STREAM`；最后在该 `run` 目录下查找 `session-stream-*.sock`，恰好一个时使用，多个或没有时报错。显式的 `--profile` 优先于当前 Host 注入的变量。
- 脚本只依赖 `bash` 和 `curl`，不读同目录的其他文件，因此可以原样经标准输入交给另一台机器的 `bash -s` 执行。远端查询由调用方选择传输方式，skill 的 [remote.md](<../../skills/session-stream/remote.md>) 给出关闭转发的普通 ssh 用法，参数先经 `printf '%q '` 转义。远端 Bash 没有 `DSH_SESSION_STREAM`，脚本按上面的顺序发现远端 Host 自己的 socket，结果覆盖远端的索引搜索和实时会话；远端不安装、不写入任何文件。该用法已在 NAS 上手工验证。

远端传输不放进脚本。内置 `--host` 意味着脚本要负责 ssh 选项、远端引号、连接失败与查询失败的区分，并把命令行封装和一种传输方式绑在一起；保持脚本可移植，由调用方用 `bash -s` 搬运，更简单，也不排斥 ssh 以外的通道。

## 否决的方案

- **封装直接读 SQLite 索引：**索引是 provider 私有的派生模型，schema 不匹配时会重建；实时会话的文档在 Host 连接的 TEMP 表里，BM25 对持久化和实时文档统一排序；索引也只在 Host 运行时更新。绕过 Host 读索引既拿不到实时会话，排序和语义也会与 `/search` 不一致。
- **包装 `ctx.shell.resolve` 把命令放进 PATH：**上游没有修改 PATH 的扩展点，`shellEnv` 只接受 `DSH_*` 变量。为了更短的命令名去 monkey-patch 核心服务不值得，用 `"$DSH_SESSION_CLI"` 即可。

## 后果

模型的查询命令变短，参数编码和 curl 选项由脚本统一处理。直接 `curl` 访问 socket 的协议不变，skill 保留一个等价的原始请求。远端机器只要运行着装有本插件的 Host 就能查询；没有 socket 时脚本报错，调用方回退到扫描远端日志。远端登录 shell 需要理解 `printf '%q'` 可能产生的 `$'…'` 引号（bash 和 zsh 可以）。
