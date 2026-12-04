# 插件同步（dsh-plugin-sync）

让两个 DeepSeek Harness 配置（profile）的插件保持一致：默认在桌面端装一个插件，
几秒后 `web` 配置里也会有。

[English](./README.md)

## 为什么需要

桌面端（Desktop app）和 `dsh web` 各自使用自己的配置目录
（`$DSH_HOME/profiles/<name>`）。两者共享同一个 home 目录，所以能“看见”对方的
`node_modules`，但没有任何机制去对齐它们：在一个配置里装的插件，另一个配置并不知情；
一边升级了，另一边还停留在旧版本。每次装插件都得记住自己装进了哪个配置。

这个插件补上这一环。它运行在当前打开的任一端里，监听两个配置的清单文件，发现不一致
时调用**本机**插件管理器的接口来对齐——和“添加插件”按钮走的是同一条写入路径，因此
锁文件、`dsh.profile.bundles` 列表、以及随后的热重载都由 DSH 自己完成，不会去手改
`package.json`。

## 同步什么

只同步配置的**插件层（bundle 层）**：

| 会同步 | 不会同步 |
| --- | --- |
| 配置 `package.json` 里的 `dependencies` | `cordis.patch.yml`（模型提供方、语言、MCP 服务、界面行） |
| `dsh.profile.bundles`——加载哪些 bundle | `dsh.profile.unselectedBundles` / `disabledPlugins`（只跟随，不虚构） |
| 每个插件实际锁定的版本 | 插件自身的设置、会话、凭据 |
| bundle 的启用/禁用状态（`syncSelection`） | `$DSH_HOME/profiles` 以外的任何内容 |

对插件层套用的规则：

- **只管用户自己装的插件。** 安装包自带的 bundle（`@deepseek-ai/dsh-base`、
  `@deepseek-ai/dsh-web-app`、`@deepseek-ai/dsh-experimental-plugin-market-bundle`）
  被排除，安装包自己管理的差异永远不会被“纠正”。可以用 `excludedBundles` 追加。
- **只在一侧存在 → 装到另一侧**，装的是源配置锁定的那个具体版本，
  而不是范围今天解析出来的版本。
- **两侧是同一个构建 → 什么都不做**，哪怕声明的范围写法不同
  （`^1.2.3` 与 `~1.2.3` 不算分歧）。比较的是**实际安装版本**而不是范围，
  这正是两个 host 不会互相改写、来回震荡的原因。
- **版本不同 → 收敛到较高的那个**（`versionRule: lower-wins`）。改成 `newer-wins`
  则会拒绝违反旧一侧固定版本的升级。
- **`file:` / `link:` 声明永不跨配置复制。** 本地链接指向某一台机器上的检出，
  复制过去后对方的路径未必是同一个包。记为 `skipped: local-spec`。
- **安装失败即停止本次运行。** 管理器会回滚配置，日志里留下失败原因，
  下一轮再试。

## 三种模式

| `mode` | 方向 |
| --- | --- |
| `push`（默认） | 桌面端 → 目标配置（`web`）。以桌面端为准。 |
| `pull` | 目标配置 → 桌面端。 |
| `merge` | 双向：任意一侧新增的插件、以及较高的版本都会胜出。 |

默认 `push`，因为这正是最初的场景：在桌面端装好，`web` 配置跟上。

## 安装

插件就是一个 bundle，装它等于把它加进某个配置的 bundle 列表，DSH 会替你完成。

从检出的目录安装（开发用）：

```
dsh plugin --profile desktop add file:<你的检出目录路径>
```

或者在 DSH 的插件管理里用绝对目录路径安装。以本地目录安装会链接这个检出目录，
所以改动那里的内容后重载即可生效，不必重装。

然后**在两个需要同步的配置里都装一次**。插件在打开的那个 host 里运行、并读写磁盘上
两个配置，所以通常装一处就够；但两边都装可以保证无论你打开哪一端同步都在工作，
也不会出现某一端看到过期视图的情况。

## 配置

设置写在配置的 `cordis.patch.yml` 里 `plugin-sync` 那一行：

```yaml
- id: plugin-sync
  config:
    mode: merge            # push | pull | merge
    versionRule: lower-wins
    syncSelection: true
    watch: true
    intervalMinutes: 10
    dryRun: false          # 默认 true
    allowWrites: true      # 默认 false
```

### 默认不会改任何东西

装好之后插件只**记录**它打算做什么，不会写入。要真正开始同步，必须同时满足
两个开关——这是有意的双保险：

- `dryRun: false`
- `allowWrites: true`

单独打开任何一个都仍然是空跑。原因是一个正在运行的 host 会缓存它启动时校验过的
配置对象，所以「改了源码里的默认值」不会自动生效；只有两个开关都在配置里显式
成立，写入才会发生。确认第一次的空跑计划符合预期后，再把两行都写上即可。

装好后建议先看一眼计划（`plugin_sync { action: "sync", dryRun: true }`），确认
无误再开启写入。

全部字段、触发时机、锁与日志文件、命令行用法见
[detail/DETAIL.zh.md](./detail/DETAIL.zh.md)。

安装 bundle 需要完全访问权限，所以在受限会话里第一次同步可能会在日志里看到
`pluginManager` 的拒绝记录；先在完全访问的 host（桌面端）里跑一次即可完成对齐。

## 在对话里使用

插件注册了一个工具 `plugin_sync`：

- `plugin_sync { action: "status" }`——当前指向、是否在监听、上次运行结果。
- `plugin_sync { action: "sync", dryRun: true }`——只报告会改什么。
- `plugin_sync { action: "sync" }`——立即同步。

## 没有 host 时用命令行

```
node bin/cli.mjs status
node bin/cli.mjs plan                 # 只读两个配置，打印将执行的操作
node bin/cli.mjs plan --mode merge --json
node bin/cli.mjs sync                 # 同步，但只出计划；加 --apply 才真正写入
node bin/cli.mjs sync --apply         # 不开 host 也能立即同步
```

`plan` 是纯读取，看它会做什么最安全。
`sync --apply` 通过 `dsh plugin --profile <名称>` 写入——这正是插件管理器转发给 pnpm
的同一条路径——所以在另一个 profile 没开 host 时也能把它对齐。要写进 CLI 自身所在的
那个 profile，必须走管理器，这一段的写入由插件在 host 内部完成。

## 会碰到的文件

| 路径 | 用途 |
| --- | --- |
| `$DSH_HOME/profiles/<name>/package.json`、`pnpm-lock.yaml` | 读取用于规划；**只有**插件管理器会写 |
| `$DSH_HOME/plugin-sync/sync.log` | JSONL 审计日志，每次运行一行（超过上限轮转为 `.1`） |
| `$DSH_HOME/plugin-sync/sync.lock` | 跨 host 的单写者锁，持有进程消失后自动回收 |

## 测试

```
node test/run.mjs
```

（测试文件在同一进程里依次导入，而不是用 `node --test`：受限宿主可能拒绝
`node --test` 为每个文件派生的子进程。）

## 许可

MIT