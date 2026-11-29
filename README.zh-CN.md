<div align="center">

# Cache Warmer

**离开期间保住 prompt cache，仅在比冷启动便宜时执行。**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-D97757)
![Codex plugin](https://img.shields.io/badge/Codex-plugin-10A37F)

[English](README.md) · 简体中文

</div>

Cache Warmer 是 Claude Code 和 Codex 的插件。你声明离开多久，它比较续住本会话 prompt cache 所需刷新的花费与冷启动的花费，只在保温更便宜时执行。

```text
Cache Warmer · Claude Opus 5.5 (claude-opus-5-5) · TTL 1h · context 150k
Last request 14:08 · cache expires 15:08 (48 min left)

Each refresh  0.05× × 150k + about 1,050 turn overhead = 8,550 token-equivalents ≈ $0.03
Cold resume   2× × 150k = 300k token-equivalents ≈ $1.20
Break-even    up to 34 refreshes, one every 50 min: worth it while time away plus grace stays within 29 h 20 min from now
```

token-equivalents（token 当量）是按模型基础输入价折算的 token 数，cache 读取、cache 写入和输出因此能用同一个单位相加。

适用于约 10–20 万 token、离开后还要继续的会话，以及 Codex 会话。20 万 token 以上，Claude Code 的 idle compaction 通常更省。

## 安装

需要 Node.js 22.15 或更新版本（23 要 23.8 以上）。在 macOS 上测试，版本为 Claude Code 2.1.332 和 Codex 0.172.0。

### Claude Code

```text
/plugin marketplace add syy674998887/cache-warmer
/plugin install cache-warmer@cache-warmer
```

安装或更新后新开会话，或 `/exit` 再 `claude --resume`。插件的 monitor 只在会话开始时启动。

### Codex

```text
codex plugin marketplace add syy674998887/cache-warmer
codex plugin add cache-warmer@cache-warmer
```

需要 GPT-6 系列模型，它提供 `sleep` 工具。Codex 启动时会提示审查插件的 Stop hook，选择信任；每次更新后要重新信任。这个 hook 只负责回来时的总结，其余功能不依赖它。

## 用法

| Claude Code | Codex | 作用 |
|---|---|---|
| `/cache-warmer:start` | `$cache-warmer:start` | 显示 cache 到期时间、刷新与冷启动的花费、持平点 |
| `/cache-warmer:start 2h` | `$cache-warmer:start 2h` | 划算时按声明的时长保温 |
| `/cache-warmer:stop` | 任意消息或 Esc | 提前结束 |
| `/cache-warmer:dashboard` | `$cache-warmer:dashboard` | 列出历次保温的花费、结果和累计节省 |

时长写作 `2h`、`90m` 或 `1h30m`。`start <时长>` 的选项：

| 选项 | 作用 |
|---|---|
| `--grace 45m` | 宽限时间，回来晚了仍有 cache。默认 30 分钟。 |
| `--force` | 超过持平点也保温。默认拒绝启动并说明原因。 |
| `--no-awake` | 保温期间不阻止 macOS 空闲休眠。 |

回来后发一条消息即结束保温，并显示一行总结：花费与节省。输出是英文；经过模型回合的命令，模型会用你使用的语言转述。

## 工作原理

| | Claude Code | Codex |
|---|---|---|
| 刷新 | 插件的 monitor 发一条 `Pause and wait` 通知，Claude 回一句，该请求重读 cache | 模型循环调用 `sleep`，每次 25 分钟，醒来的请求重读 cache |
| 时机 | 1h 档在过期前 10 分钟，早于空闲约 54 分钟的 idle compaction；5m 档在过期前 45 秒 | 30 分钟保留时间到期前 5 分钟 |
| 校验 | 每次刷新后核对，cache 读取不足 90% 即停止 | 不逐次校验，未命中的次数记入总结和 dashboard |
| 不产生模型回合的命令 | 不带时长的 `start`、`stop`、`dashboard` | 无 |

你发出消息时保温结束。不是你输入的消息（例如其他会话发来的）不会结束保温：每条都会触发一轮回复，读取并续期 cache，所以下次刷新往后推，一次保温可能一次也不用刷新。只有刷新确实保住了 cache，才计入节省。

价格取自官方价格页的带日期快照（[`src/pricing.json`](src/pricing.json)），每天最多从本仓库更新一次。表中没有的模型按同家族默认倍率估算，输出中会注明。

### Claude Code 内置的 cache 续期

由 Anthropic 按账号开启，不是用户设置。开启后，Claude Code 的 cache 写入按 5 分钟档计价（输入价的 1.25 倍，而不是 2 倍），并在你最后一次活动后 60 分钟内自动续期。`~/.claude.json` 里的 `tengu_sequential_cloud` 显示账号是否开启；在设置里写 `"promptCacheTtl": "1h"` 可以关掉。

插件从 transcript 的请求元数据识别续期，然后：

- 把 cache 当作保持 60 分钟，和 1h 档一样每 50 分钟刷新一次；
- 冷启动按 5 分钟档的写入价计算；
- 阻止空闲休眠到离开时长加宽限结束：电脑睡眠或 Claude Code 退出后续期停止，cache 只剩 5 分钟。

两者互补：续期让冷启动变便宜，插件覆盖超过 60 分钟的离开。Claude Opus 5.5、15 万上下文、离开 2 小时，按 API 价：

| | 不用插件，回来冷启动 | 插件保温 |
|---|---|---|
| 1h 档 | 约 30 万 token 当量 | 约 2.5 万 |
| 内置续期 | 约 18.8 万 | 约 2.4 万 |

识别方式依据 Claude Code 的代码和用户报告，尚未在开启续期的账号上实测。

## 单独的 skill

这个分支还带着 skill 形式的 Cache Warmer：[`skills/cache-warmer`](skills/cache-warmer)，一个 `SKILL.md` 加三个互不依赖的脚本，不需要插件、hook 和 monitor。它给不想安装插件的环境用。装了插件就不需要它；在 Codex 里两者不要用在同一个会话：插件的 hook 会把 skill 的保温也总结一遍。

把这个文件夹复制到 agent 读取 skill 的位置：

| Agent | 位置 |
|---|---|
| Claude Code | `~/.claude/skills/cache-warmer`，或项目里的 `.claude/skills/cache-warmer` |
| Codex | `~/.agents/skills/cache-warmer`，或仓库里的 `.agents/skills/cache-warmer` |

需要 Node.js 22 或更新版本。Claude Code 要是带定时任务（CronCreate 工具）的交互式会话；Codex 需要 GPT-6 系列模型。

| Claude Code | Codex | 作用 |
|---|---|---|
| `/cache-warmer` | `$cache-warmer` | 显示 cache 到期时间、刷新与冷启动的花费和持平点 |
| `/cache-warmer 2h` | `$cache-warmer 2h` | 划算的话，在声明的时间内保温 |
| 任意消息 | 任意消息，或 Esc | 提前停止 |
| 问一句这次保温怎么样 | 问一句这次保温怎么样 | 总结这次保温的花费和节省 |

`--grace`、`--force`、`--no-awake` 的用法同上。在 Claude Code 里也可以直接用自己的话说，比如「离开两小时，帮我把这个会话保温」。

它和插件有三点不同：

- 在 Claude Code 里，全部刷新在开始时一次排成一次性定时任务，最多 48 个。排任务本身要两次请求，预估里已经算上。
- 不逐次校验刷新是否命中；总结要你问了才给，不会在你回来时自动显示。
- 没有 dashboard；价格是写在脚本里的一张表，随这个分支更新。

## 限制

- 电脑休眠时不运行。插件能阻止空闲休眠，不能阻止合盖休眠。
- Claude Code 的 monitor 是实验性功能，只在交互式 CLI 中运行。`/clear` 和 `/resume` 不会重启 monitor：换到别的会话后要保温，先 `/exit` 再 `claude --resume`。进行中的保温在切换会话时结束。
- 开启 `disableAllHooks` 时 monitor 不启动：Claude Code 无法保温，其余命令各多一个模型回合。
- Claude Code 每次刷新会在对话中留下一小段记录。Codex 在保温期间一直显示正在工作。
- Claude Code 中由 hook 回答的命令，输出上方有一行 `UserPromptExpansion operation blocked by hook:`。这是 Claude Code 加的标题，不是错误。
- 节省按 API 价折算。订阅用户省下的是额度和等待时间。
- 插件读取客户端 transcript 和 rollout 的内部格式，这些格式可能随版本变化。
- Codex 不保证 cache 的保留时间：睡 25 分钟后醒来，偶尔只命中一部分。

## 隐私

- 只读取 transcript 和 rollout 中的 token 用量、时间戳和记录元数据，不读消息内容，不读凭据文件。
- 所有模型请求由官方客户端发出，插件不调用模型 API。
- 唯一的网络请求是下载本仓库的价格表。
- 保温记录只保存在本机。

## 开发

```text
npm install
npm test          # 编译后运行测试
npm run package   # 把运行时复制进 plugins/*/dist，与 src/ 的改动一起提交
```

本地试用 Claude Code 版：`claude --plugin-dir plugins/claude`。

## 许可证

[MIT](LICENSE)
