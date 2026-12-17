# Autopilot

把一个已经想清楚的需求交给几个模型持续做下去。你先看方案、验收条件和允许改的文件，开发中遇到业务决定再回来，最后拿着证据亲自试一遍。

适合目标明确、需要多轮开发和评审的本地工程任务。什么时候适合把任务交给 Autopilot，哪些判断需要留到实际试用时再做，见 [Autopilot 的演进与设计取舍](docs/evolution.md)。

## 先试一遍

需要 macOS 或 Linux、Node.js 24.12 以上和 npm。本项目只从 GitHub 分发，npm 上的同名包属于其他项目。从源码目录打包，在一个空目录安装本地包。

```sh
npm ci --ignore-scripts
npm pack
package_path="$PWD/autopilot-0.1.0.tgz"
try_dir="$(mktemp -d)"
cd "$try_dir"
npm install --offline --ignore-scripts --no-audit --no-fund "$package_path"
node node_modules/autopilot/examples/demo.mjs
```

示例会在临时目录做一个命令行问候程序。第一版把所有人都叫作 World，评审打回，改完后从命令行输入 Ada，看到 `Hello Ada`。本地脚本扮演模型并模拟两次人工确认，结束后清理示例目录。

## 交给自己的模型

先准备好能独立使用的 [AI Dispatch](https://github.com/rennzhang/ai-dispatch)。调用目标由你配置。以下在刚安装的目录里开始，先记下 CLI 的绝对路径，再进入要改的项目。

```sh
autopilot_bin="$PWD/node_modules/.bin/autopilot"
cd /path/to/your/project
"$autopilot_bin" init your-target
```

把 `your-target` 换成 AI Dispatch 已配置的目标。若已将安装目录的 `node_modules/.bin` 加入当前终端的 PATH，下文可直接用 `autopilot`。把项目里的 `.autopilot/` 加入版本控制忽略清单，里面有需求、模型输入输出、执行证据和工作副本。

### 写清楚要保住的行为

在 `.autopilot/goal.md` 写需求、范围和需要人决定的问题。例如「给现有问候命令加一个可选姓名，保留无参数时的行为」。

在 `.autopilot/acceptance.md` 每行写一条验收条件（AC），编号唯一。用 `dynamic` 表示要从真实入口运行，用 `static` 表示可以从代码或文档直接核实。

```md
- AC-1 [dynamic] 输入 Ada 得到 Hello Ada，省略姓名得到 Hello World
- AC-2 [static] 帮助文档写明姓名可省略
```

在 `.autopilot/config.yaml` 配置执行目标和验证命令。支持平铺的 YAML 键值、整行注释和 JSON 格式的字符串数组。每条动态条件都要有你认可的入口检查。命令按参数数组直接启动，工作目录是项目副本。

```yaml
target: your-target
review: your-review-target
concurrency: 2
budget: 30
retries: 1
timeout: 600
check.AC-1: ["node", "check.mjs"]
```

例如事先把下面的检查放在项目根目录的 `check.mjs`。审批计划时，确认可写文件范围排除了你要保留的独立检查。

```js
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

function greet(...args) {
  return execFileSync(process.execPath, ['hello.mjs', ...args], { encoding: 'utf8' }).trim()
}
assert.equal(greet('Ada'), 'Hello Ada')
assert.equal(greet(), 'Hello World')
```

检查命令负责断言真实业务结果。退出码为 0 表示通过，普通非零退出会交给主控分析返工。命令无法启动、超时或留下进程时，调度暂停。检查应能重复执行，并自行清理产生的数据。

### 看方案，继续执行

```sh
"$autopilot_bin" start
```

这一步开始调用真实模型。程序冻结本轮输入，主控给出方案、任务依赖和写入清单。阅读每条 AC 和命令，按屏幕上的决定编号操作。下面的 `ID` 代表当前提示里的完整编号。

```sh
"$autopilot_bin" decide ID approve
"$autopilot_bin" run
```

`run` 持续巡检，遇到人工决定或结束时返回。在另一个终端进入同一项目运行 `autopilot monitor` 看进度，方向键滚动，`q` 退出。也可以用 `autopilot status --json` 读取快照。看板列出目标、实际模型、选择理由、耗时、报告位置和费用。缺少金额或币种时费用显示未知。

| 看到什么 | 如何处理 |
| --- | --- |
| 计划要调整 | `decide ID revise "要改的地方"` |
| 业务范围需要你定 | `decide ID answer "决定和理由"` |
| 达到派发次数上限 | `decide ID extend 5` 追加 5 次 |
| 失联、环境问题或回执不完整 | 先核实进程、副本和副作用，再用 `decide ID retry "核查结果"` |
| 正反向验证结束 | 看报告并实际体验，执行 `decide ID accept` 或 `decide ID reject "复现步骤"` |
| 要停止本轮 | 在人工决定处执行 `decide ID cancel`，已写回的改动保留 |

每次决定后执行 `run`。相同回复重复提交只生效一次。决定有效期七天，过期后用 `run` 获取新编号。验收通过后，最后一次 `run` 生成复盘。本轮结束后可以编辑三个输入文件，重新 `start`。

### 可选的交付海报

启用前请确认允许把复盘正文、任务目标、验收条件、任务标题、执行统计和排版指南发送给配置的复盘模型。只需要文字复盘时，留空即可。

复制完整的 [Poster 技能目录](https://github.com/rennzhang/skills/tree/main/skills/poster)，在技能目录或可信项目中准备好 Playwright 和配套 Chromium。把下面的路径换成技能目录的实际路径，写入 `.autopilot/config.yaml`，从下一次 `start` 生效。

```yaml
poster: /path/to/skills/poster
```

人工验收和复盘完成后，后台通过 AI Dispatch 调用一次复盘模型，按 Poster Skill 阅读材料、自选风格并排版。排版占一次派发预算。成稿后由本地 Chromium 导出 PNG。用 `autopilot status` 查看选版理由和文件位置，导出失败时用 `autopilot poster` 复用排版稿。已完成的任务也可以运行 `autopilot poster --skill /path/to/skills/poster`。

要找之前的交付，先用 `autopilot status --list` 查看运行编号，再用 `autopilot status --run ID` 查看详情或 `autopilot poster --run ID` 补图。示例和编辑方法见[复盘与海报](docs/retrospective.md#从复盘生成海报)。

## 使用指南

| 你正在做什么 | 读哪份文档 |
| --- | --- |
| 准备需求，写能实际运行的检查 | [验收条件与证据](docs/acceptance.md) |
| 审批计划，判断问题该退回哪一步 | [任务拆分、交接与返工](docs/workflow.md) |
| 接手中断的任务，判断能否重试 | [巡检与中断恢复](docs/runtime.md) |
| 回看一次交付，验证改进是否有效 | [复盘指南](docs/retrospective.md) |
| 理解调度过程，接入模型、检查或通知 | [运行架构与扩展](docs/architecture.md) |

## 程序管哪些事

- **角色与预算**。可按 `plan`、`design`、`test`、`develop`、`review`、`forward`、`backward`、`governor`、`retro` 指定调用目标，省略时沿用 `target`。每次派发使用独立会话。并发上限为 1–32，写任务独占工作区。预算按派发次数计，包含重试和复盘。超时单位为秒，分别应用于模型和每条检查。
- **交接**。依赖完成后才进入设计。设计、测试、开发、独立评审依次进行。发现缺口时，记录尝试过程和仍缺的决定，主控只能在程序允许的阶段内安排返工。所有任务通过后，正向从原始需求验证，反向从实现追查约束。两个验证者分别拿到原始需求和人工澄清，独立提交逐条证据。
- **恢复**。中断后在原项目执行 `run`，或用 `tick` 只巡检一次。调度器先查在途进程、回执编号、版本和文件指纹。写回前记录原始和目标内容的摘要。若中途退出，重新读取同一回执，只补还没写完的文件。遇到第三种内容会停止，保留现场。自动重试限于 AI Dispatch 明确建议重试、进程已退出且副本和原项目均无变化的瞬时故障。
- **状态和产物**。一个项目同时运行一轮需求。SQLite 在同一个事务里提交任务、依赖、尝试、决定与事件。原始需求、AC 和每次派发的提示、报告及回执保存在 `.autopilot/<运行编号>/`。写入冲突时，保留副本与 `apply.json` 供核对。任务状态以 SQLite 为准。
- **插件**。执行器、入口检查和事件接收器通过 TypeScript 接口静态装配。可独立运行 `autopilot observe 命令 参数`，每条事件以一行 JSON 送到进程的标准输入。成功后记账，失败重跑从未确认事件继续。接收器按事件 `id` 去重。Poster 单独记录每轮的生成结果。

### 工作副本的权限边界

请在可信项目中使用可信的模型工具和检查命令。每次尝试会复制项目普通文件，跳过 Git 元数据、运行目录、`node_modules` 和部分常见凭证文件。其他文件即使被 Git 忽略也可能进入副本。项目包含符号链接或特殊文件时会中止。大项目需要预留复制空间。

程序只从测试和开发的成功回执中回写批准的新增或修改文件。副本和文件校验约束的是回写过程。子进程仍拥有当前系统用户的权限，外部网络、同账号下的其他目录和外部系统副作用需要由运行环境隔离。需要独立权限边界时，在受限账号或容器里运行整套工具。

## 本地开发与验证

```sh
npm ci --ignore-scripts
npm run ci
```

这会做严格类型检查、运行测试、打包并在空目录离线安装，再走一遍示例。要连同本机 AI Dispatch 一起验证，可在运行前将 `AUTOPILOT_TEST_DISPATCH` 设为该可执行文件的绝对路径。此项使用临时 HOME 和本地替身供应商，验证真实 CLI 协议。真实模型的判断质量、额度和费用需要单独实测。
