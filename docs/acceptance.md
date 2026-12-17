# 验收条件与证据

每条验收条件（AC）都要能回答两个问题。用户做了什么？观察到什么结果才算通过？

## 先确定需要保住的行为

建议把正常路径和容易遗漏的边界分开写。比如「标签去重」还缺两个决定。重复项保留第一次还是最后一次的位置？大小写不同算不算重复？这些决定会改变用户看到的结果，适合写进 AC。具体用哪种数据结构留给设计阶段。

在 [初始化项目](../README.md#交给自己的模型) 后，按下面的规则准备输入。

- `.autopilot/goal.md` 写需求、范围和约束。`.autopilot/acceptance.md` 只放验收条目，每个非空行一条，至少一条。
- 编号格式为 `AC-` 加正整数，区分大小写，不能重复或有前导零。建议跨轮次沿用同一行为的编号，方便追踪返工。
- `[dynamic]` 用于必须实际运行才能确认的行为。每条都要在 `.autopilot/config.yaml` 配置同编号的检查命令。`[static]` 用于可直接查阅代码或文档确认的要求，不能配置检查命令。

## 用标签去重命令验证两条行为

在 `goal.md` 写明「命令 `node labels.mjs` 接受多个标签，按首次出现的顺序输出去重后的 JSON 数组。保留用户输入的大小写，并更新使用说明」。

将以下内容写入 `acceptance.md`。

```md
- AC-1 [dynamic] 依次输入 blue、red、blue，输出 blue、red，保留首次出现的顺序
- AC-2 [dynamic] 依次输入 Blue、blue，两个标签原样保留
- AC-3 [static] 使用说明明确写出标签区分大小写
```

保留 `config.yaml` 中已有的调用目标，追加两条检查命令。

```yaml
check.AC-1: ["node", "check-labels.mjs", "AC-1"]
check.AC-2: ["node", "check-labels.mjs", "AC-2"]
```

在项目根目录准备 `check-labels.mjs`。检查从命令行调用程序，比较完整输出，并把实际结果写进报告。

```js
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

const cases = {
  'AC-1': { input: ['blue', 'red', 'blue'], expected: ['blue', 'red'] },
  'AC-2': { input: ['Blue', 'blue'], expected: ['Blue', 'blue'] },
}
const id = process.argv[2]
const { input, expected } = cases[id]
const output = execFileSync(process.execPath, ['labels.mjs', ...input], { encoding: 'utf8' })
const actual = JSON.parse(output)
console.log(JSON.stringify({ id, input, expected, actual }))
assert.deepEqual(actual, expected)
```

要单独试跑检查脚本，可在空目录将以下内容保存为 `labels.mjs`，与 `check-labels.mjs` 放在一起。

```js
const labels = process.argv.slice(2)
console.log(JSON.stringify([...new Set(labels)]))
```

分别运行 `node check-labels.mjs AC-1` 和 `node check-labels.mjs AC-2`。两条命令的退出码都应为 0。再把第一行改为 `const labels = process.argv.slice(2).map(label => label.toLowerCase())`，第一条仍会通过，第二条会报告差异。

审批计划时，确认每条 AC 都有任务负责，并检查允许修改的文件。建议把独立检查脚本留在可写清单之外。`start` 会固定本轮需求、AC 和配置。要改变验收条件，可在待决定处取消本轮，核实现有改动后调整输入并重新 `start`。

## 核对正反向证据

所有任务通过评审后，Autopilot 依次派发正向和反向验证。两个角色分别读取原始需求、AC 和人工澄清。打开 `autopilot status` 中最新一轮的两份报告，按编号核对。

| 阶段 | 每条 AC 需要的证据 | 以 AC-2 为例 |
| --- | --- | --- |
| 正向 `forward` | 按 AC 声明的类型记录操作和观察结果。动态条件还要通过配置的命令检查。 | 从命令行输入两个标签，实际输出包含 `Blue` 和 `blue`，顺序正确。 |
| 反向 `backward` | 逐条提交静态证据，从实现追查约束，指出对应位置。 | 检查参数读取、比较和输出过程，确认没有统一大小写的处理。 |

报告里的 `action` 和 `observed` 来自验证者。正向验证者提交完整的通过报告后，程序才会在工作副本中执行动态检查，记录命令、结果和输出。程序能核对证据字段与命令执行结果，检查脚本决定了实际断言的范围。比如用户要求下载文件时，脚本还要打开文件核对内容，只检查下载请求成功会漏掉空文件。

动态检查遇到首个失败便停止。普通非零退出交给主控分析返工，剩余条件尚未执行。命令无法启动、超时、残留进程或证据格式不合规时，查看报告中的原因，核实环境和副作用后再按提示处理。

## 人工验收与打回

在真实入口另选一组数据试用。比如输入 `Blue blue Blue`，预期保留 `Blue` 和 `blue`。结果与 AC 不符时，把编号、复现操作、预期和实测结果一起写进打回说明。将 `ID` 换成当前人工验收的决定编号。

```sh
autopilot decide ID reject "AC-2，运行 node labels.mjs Blue blue Blue，应保留 Blue 和 blue，实际只剩 blue"
autopilot run
```

主控判断回到设计还是开发。修复后，受影响的下游任务重新评审，整体重新验证。验收通过时执行 `autopilot decide ID accept`，然后执行 `autopilot run` 生成复盘。
