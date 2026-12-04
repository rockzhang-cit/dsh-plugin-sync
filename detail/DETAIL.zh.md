# 插件同步——详细说明

[README](../README.zh.md) 里只说了结论的部分，这里全部展开。

## 两个进程，一个 home

桌面端（Desktop app）和 `dsh web` 是两个独立的 Node 进程，各自带着自己的
`DSH_PROFILE` 启动，并从共享的 `DSH_HOME` 解析出配置目录：

```
$DSH_HOME/
  profiles/
    desktop/            桌面端配置
      package.json      dependencies + dsh.profile.bundles
      pnpm-lock.yaml    这些依赖真正解析到的版本
      cordis.patch.yml  模型提供方、MCP 服务、加载的行
    web/                `dsh web` 配置，结构相同
  plugin-sync/
    sync.log            本插件写的审计日志
    sync.lock           两个进程共享的单写者锁
```

两个配置只是同一个 home 下的两个目录，所以两个进程都能**读**对方的文件，但谁都不
负责对方。DSH 里没有任何东西会监听另一个配置——这就是“一边装的插件另一边看不见”
的原因，也是这个 bundle 存在的理由。

插件刻意运行在**当前打开的任一端**，而不是单独起一个后台进程：只有运行中的 host 才
持有 `pluginManager` 服务，而只有它能安全地改写配置的 `package.json` 与锁文件。

## 一次同步做了什么

```
读 desktop 的 package.json + pnpm-lock.yaml ─┐
                                             ├─> 规划（纯函数，lib/planner.mjs）
读 web     的 package.json + pnpm-lock.yaml ─┘
                                             │
                        operations            │  skipped + 原因
                                             ▼
                          pluginManager.installBundle(spec, { enabled: true })
                          pluginManager.setBundleEnabled(name, enabled)
                                             │
                                    由 DSH 改写配置、
                                    由 DSH 决定是否重载
```

1. **读。** 两个清单、两个锁文件。“装了什么”以锁文件里的版本为准；
   声明范围只在没有锁条目时才起作用。
2. **规划。** `planSync()` 依次判断：排除安装包自带 bundle → 单侧存在的复制过去 →
   双侧存在的比较已安装版本 → 同步 bundle 的启用状态。本地链接和无法识别的说明都记进
   `skipped` 并附原因，绝不复制。
3. **执行。** 每个操作都走 `pluginManager.installBundle`
   （`${name}@${version}`、`{ enabled: true }`）或 `setBundleEnabled`。**一次失败即
   终止本轮**：管理器已经把配置回滚了，下一轮重试，而不是在失败之上继续叠加安装。
4. **记录。** `sync.log` 里一行 JSONL；报告同时返回给调用方（工具、命令行或日志）。

`dryRun` 打开时什么都不改；`allowWrites` 不为 `true` 时同样什么都不改（两者默认即如此，
见下文“为什么要两个开关”）。插件被禁用时也不改——但禁用状态下 `status` 仍可查询。

## 触发时机

| 触发 | 何时 | 说明 |
| --- | --- | --- |
| `watch` | 任一配置的 `package.json` 变化 | 按 `watchDebounceMs`（默认 3 秒）去抖，一次安装只跑一次 |
| `manager` | 本端插件管理器完成一次操作 | 最快信号；另一端的变化由 watcher 覆盖 |
| `startup` | 插件加载 15 秒后 | 两个清单都不比上次运行新时跳过 |
| `interval` | 每 `intervalMinutes`（默认 10 分钟） | 兜底；上一轮失败时跳过以免连击 |
| `tool` / `cli` | 按需 | `plugin_sync { action: "sync" }` 或 `node bin/cli.mjs sync` |

watcher 优先使用 host 的 `fs` 服务（它知道 overlay 和沙箱映射），否则退回
`node:fs` 的 `watchFile`。两者都 `unref`，不会阻止进程退出。

## 锁

`sync.lock` 内容是 `{ pid, id, at }`。发现持有者仍活着就退让并报告
`reason: "busy"`；持有进程已不存在则回收，所以“同步到一半崩溃”不会让功能永久卡死。
抢占后会**回读校验**——只靠 `writeFileSync(..., { flag: 'wx' })` 在 Windows 上不够，
已存在的文件可能被直接截断重写而不是抛出 `EEXIST`。

两个 host 可能同时想同步（一个来自 watcher，一个来自定时器）。有了锁，其中一方干活，
另一方下一轮再看时已无事可做。

## 审计日志

`sync.log` 是 JSONL，每行一个对象：

```json
{"at":"2026-11-24T09:17:11.812Z","event":"sync","reason":"watch","dryRun":true,
 "mode":"push","target":"web","changed":false,"failed":false,
 "planned":["install dshmarket@1.80.0 into web (present on desktop)"],
 "applied":[],
 "skipped":[]}
```

`event` 取 `sync`、`sync-skipped`（禁用、忙、配置不可读、无 manager）或
`sync-error`。超过 `logMaxBytes` 后轮转为 `sync.log.1`。

## 配置项

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。关闭后 watcher、定时器、工具全部不工作。 |
| `mode` | `'push'` | `push` = desktop → target，`pull` = target → desktop，`merge` = 双向。 |
| `desktopProfile` | `'desktop'` | 参考配置，可以是任意配置名。 |
| `targetProfile` | `'web'` | `push` 写入的配置。 |
| `versionRule` | `'lower-wins'` | `lower-wins` 总是取较高版本；`newer-wins` 拒绝违反对方范围的升级（记 `skipped: version-pin`）。 |
| `syncSelection` | `true` | 同时同步 `disabledPlugins`/`unselectedBundles`，让“一边关掉的 bundle”在另一边也关掉。 |
| `syncDeletions` | `false` | v1 保留项：删除尚未实现，插件只做新增与升级。 |
| `watch` | `true` | 监听两个清单。 |
| `watchDebounceMs` | `3000` | 变化后的静默期。 |
| `intervalMinutes` | `10` | 兜底周期，`0` 关闭。 |
| `excludedBundles` | `[]` | 额外永不同步的包名（安装包自带的永远排除）。 |
| `logMaxBytes` | `262144` | 日志轮转阈值。 |
| `dryRun` | `true` | 只规划并记录，不做任何修改。 |
| `allowWrites` | `false` | 写入的第二道开关。只有 `dryRun: false` 且 `allowWrites: true` 时才真正写。 |

写进配置的 `cordis.patch.yml`：

```yaml
- id: plugin-sync
  config:
    mode: merge
    versionRule: newer-wins
    intervalMinutes: 5
    dryRun: false
    allowWrites: true
    excludedBundles:
      - only-on-this-machine
```

### 为什么要两个开关

一个正在运行的 host 会缓存启动时校验过的配置对象：改源码里的默认值，对已经跑起来的
进程不生效（插件热更新只重载模块，不重读 config）。所以“是否允许写”不能只依赖一个
可能过期的布尔值。`allowWrites` 必须由用户显式写进配置才成立，单一开关被误留为
`false` 或有缓存时，结果永远是空跑而不是误写。

注意：匹配插件 id 的 patch 行会**整体替换**该行的 config，所以要把想保留的字段都写全，
不要指望默认值自动补上。

## 命令行

```
node bin/cli.mjs status [--json]
node bin/cli.mjs plan   [--mode push|pull|merge] [--desktop NAME] [--target NAME]
                        [--version-rule lower-wins|newer-wins] [--no-selection] [--json]
node bin/cli.mjs sync   [--apply]
```

`plan` 和 `status` 在没有 host 的情况下也能跑（从 `$DSH_HOME` 或 `~/.dsh` 读取配置）。
`sync` 不加 `--apply` 只出计划、什么都不改；加 `--apply` 则通过
`dsh plugin --profile <名称>` 写入——这正是插件管理器转发给 pnpm 的同一条路径——
所以另一个 profile 没开 host 时也能对齐。要写进调用者自己所处的那个 profile 仍需
管理器，这种情况会明确报 `selection-needs-manager` 而不是做一半。
退出码：`0` 正常、`1` 运行失败、`2` 配置问题。

## 失败情况对照

| 现象 | 含义 |
| --- | --- |
| `did not run (disabled)` | 配置里 `enabled: false`。 |
| `did not run (busy)` | 另一端（或上一轮）仍持有锁。 |
| `did not run (unreadable-profile)` | 某个配置的 `package.json` 读不出来，detail 里有文件名。 |
| `did not run (no-manager)` | 只可能出现在命令行或没有插件管理器的 host 里；请在 DSH 内运行。 |
| `skipped: local-spec` | `file:`/`link:` 声明，跨配置没有意义。 |
| `skipped: version-pin` | `newer-wins` 拒绝了越界的升级。 |
| `skipped: unknown-version` | 锁文件和声明都没有给出可安装的版本。 |
| `FAILED: <name>` | 管理器拒绝或安装失败；配置已回滚，下一轮重试。 |

## 为什么不做成后台服务？

一个脱离 host 的插件要自己负责进程守护、自带一份 DSH 运行时、还要重载不属于自己的
配置。跑在 host 里，host 关闭时零开销，而“定时兜底 + 启动补跑”已经覆盖了两个 host
从不同时打开的情况。