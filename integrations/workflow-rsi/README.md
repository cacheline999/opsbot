# wrsi-opsbot：OpsBot 接入 workflow-rsi

本目录把 OpsBot 接成 workflow-rsi（gitcode.com/third-party-library-for-harmony/workflow-rsi）的执行器，并带上 CANNBot Glacier（`ops-registry-invoke-glacier` 算子开发工作流）的接入材料。workflow-rsi 只认产品声明（`wrsi.product/v1`）里的动作，不带任何 OpsBot 的代码；OpsBot 这一侧的命令行、产品声明、模拟服务与用例都在这里。

| 路径 | 内容 |
|---|---|
| `bin/wrsi-opsbot.mjs`、`lib/opsbot-adapter.mjs` | 产品动作的命令行实现与 `facts@1`，经 OpsBot 的 `/api/v1/runs` |
| `product.json` | Glacier 的产品声明，放进产品仓 |
| `assets/` | Glacier 的 policy 与 judge 资产 |
| `test/mock-opsbot.mjs`、`test/*.test.mjs` | 模拟 OpsBot 与命令行用例（`npm test`） |
| `test/loop/` | 由 `wie loop` 控制模拟 OpsBot 的常驻演示与闭环端到端（`WRSI_REPO=<workflow-rsi 的检出> npm run test:loop`） |

命令行本身只依赖 `yaml`（`npm install`），导出时装了 `@evolution/evaluation` 才把导出包投影成 trace。用例里的 `@evolution/evaluation` 是 workflow-rsi 的包，没有发布到 npm：跑 `npm test` 前把一份构建好的 workflow-rsi 检出的依赖链接进来（`ln -s "$WRSI_REPO/node_modules" node_modules`）。本目录的用例不在本仓 CI 里跑。

## 观测：让 RSI 看见 Run

这一步只做一件事：**让 RSI 看见这个 Workflow 的 Run**。诊断、修复、开 PR 沿用现有闭环。

## 这个 Workflow 的形状

- **被改进对象**是 CANNBot 的工作流定义（yaml 与 skill），改动以 PR 提交到它自己的仓。
- **执行它的是 opsbot**：调度、重试、会话与验收都归 opsbot，RSI 与 CANNBot 自己都不执行。
- 所以 RSI 在这里只是观察方。启动 Run 由产品声明的 `run@1` 驱动 opsbot；Run 的事实由 opsbot 发布的工作流包提供。

## 为什么读工作流包、不让 opsbot 另出 OTLP

opsbot 的 run 导出 API 已经把一次已结束的 Run 发布成一个目录：

```
<run_id>-bundle/
  workflow.json          # workflow-bundle v1：成员与成员之间的关系
  workflow.schema.json   # 格式本身的 schema，随包分发
  sessions/
    <sid>.native/
      <sid>.jsonl        # 该会话的行流
      <sid>.meta.json    # 会话元数据
```

`workflow.json` 的成员已经带着 RSI 需要的事实：`nodeId`、`attempt`、`attemptResult`、`verification`、`executionState`，以及成员之间 `depends_on` / `rollback` / `gen-sub-graph` / `handoff` 四类关系；`session` 成员的 `location` 指向自己的行流。导出是确定性的，并且先校验再发布。

既然事实已经齐了，再让 opsbot 另长一套遥测只是重复。所以 RSI 这边加一个内置数据源直接读包，workflow-rsi 的 `run_sources` 里配一行即可（它的 `lib/runs.mjs`）：

```json
{ "run_sources": [
  { "id": "glacier-bundles",
    "workflow_bundle": { "roots": ["/abs/path/to/opsbot/runs"], "product": "cannbot-glacier" } }
] }
```

数据源只认包的格式，不认产品：产品名是选项，代码里没有任何按产品分支的地方。提示词、消息正文、工具参数与结果一律不复制，只带结构、计数与摘要。

## 包到 trace 的映射

| 包里的东西 | trace 里的东西 |
|---|---|
| 清单自身 | `invoke_workflow` 根 span；`exportDataComplete` 为假记入 `wrsi.trace.gaps` |
| `process` / `workflow` 成员 | 每次尝试一个阶段 span，按 `attempt` 排序、用 `wrsi.attempt.supersedes` 串成链 |
| 成员的 `verification` | 该阶段下的门禁 span；reject 写在 `wrsi.gate.verdict` 上，门禁 span 自身不算错误 |
| `session` 成员 | 其阶段下的 `invoke_agent`，再按行流展开每轮 `chat` 与每次 `execute_tool` |
| 嵌套的 `workflow` 成员 | 自己也是一个阶段，它的成员一并展开 |
| `relations` | 不进 trace。声明的结构归 Γ（FR-S01），trace 只记发生过什么 |

读不到的会话、未给出结局的成员、导出方自己标的不完整，都记进 `wrsi.trace.gaps`，并把 `wrsi.trace.completeness` 置为 `partial`。

## 资产

| 文件 | 作用 |
|---|---|
| `assets/policy-loop.json` | 停止归类：16 条规则加兜底 F14。验收断言失败归 F5（验证未通过，交诊断），不归 F1（契约违例，交引擎修） |
| `assets/judge-replay-outcome.json` | 判定一次重放算不算改进。只认可计数的确定性信号（验收断言满足数、门禁判定、测试计数），不认模型自述的字段 |

两份都过了 workflow-rsi 的 `checkPolicyAsset` 与 `checkJudgeAsset`，注册方式见 `wie judge import`。

## 在线控制：OpsBot 作为 workflow controller

`product.json` 是这个应用的产品声明，动作由 `wrsi-opsbot`（`lib/opsbot-adapter.mjs`）经 OpsBot 的 `/api/v1/runs` 实现，与 DSH 静态工作流用同一套接口（workflow-rsi 的 spec §4.20、architecture.md §8.4）：

| 动作 | 调 OpsBot 的什么 |
|---|---|
| `run@1` | `POST /api/v1/runs`（`graph-yaml@1`，图在仓里的 `workflows/op-develop.yaml`；带上 RSI 写在 `{input_dir}/budgets.json` 的阶段预算）、`GET …/state`、`GET …/events` |
| `control@1` | `POST …/pause`（等到 Run 停下）、`POST …/resume`、`POST …/stop`（合入后从头跑时收掉停在预算处的旧 Run） |
| `rewind@1` | `POST …/driver/op`，`op: rollback`，参数取自 RSI 写的 `{input_dir}/rewind.json`：RSI 算定的节点集合与还原点，OpsBot 按此执行 |
| `replay@1` | `POST /api/v1/runs` 建切片 Run：节点取 RSI 写的 `{input_dir}/graph.yaml`，图级设置（`agents_dir` 按 `workflows/op-develop.yaml` 解析、`variables` 等）取自产品的图；起点按 `{input_dir}/slice.json` 还原；跑完 `DELETE …` |
| `structure@1` | 不调 OpsBot：把 `workflows/op-develop.yaml` 导出成 Γ（每个节点一个任务，按依赖排序，节点定义与依赖放在 `wrsi.definition`、`wrsi.depends_on`，节点的 `executor` 与 `acceptance.verifier` 对应 `agents_dir` 下的 agent 文件放在 `wrsi.content`，图级设置放在 `wrsi.graph`：随切片走，改了判越界），用来算改动的节点与切片图 |
| `export@1` | `POST …/export` 轮询到 `done`，一次性下载导出包的 zip，投影成 trace；同时写停止事实 |

`OPSBOT_URL` 指向 OpsBot（缺省 `http://127.0.0.1:18600`），在 `wie` 的环境里设置。loop 配置的 `run.budgets` 写阶段预算，例如 `{ stage: kernel-impl, active: 45m, when: passed }`：`kernel-impl` 是子图节点，阶段是它加当前一代的全部子节点，全部验收通过后判累计。按阶段预算停下的 Run 走 `overrun`（超时）请求，policy 的 `routes.overrun` 写明只许改 `workflows/**` 与验收（`k`、`min_gain`），没写时也走 `repair`；`validate.overrun.agent` 是选切片的 eval agent。overrun 修复的越界检查按 Γ 把改动放到节点上：图文件，以及节点的 `executor`、`acceptance.verifier` 指向的 agent 文件；agent 文件里再引用的 skill、验收脚本里调用的脚本没有结构化地列出，改这些文件的候选会判越界。`wie.config.json` 里 `adapter` 的 `module`（`lib/opsbot-adapter.mjs`）要与 `declaration` 一起保留：只有声明、没有模块时闭环走另一条视图，那条视图的 `rewind` 不读 `rewind.json`。

### OpsBot 侧要补的接口

OpsBot（Run 的 HTTP 接口与 graph 驱动在 guixu-labs/axcor）已有暂停、继续、事件、导出、删除 Run。下面四项待补齐，见本仓 issue #16～#19，形状按此（模拟 OpsBot `test/mock-opsbot.mjs` 按同样的形状实现）：

1. **节点检查点**：每个节点每次 executor 开始前打点（带 run、node、gen、attempt），`node_history` 的 data 增加 `checkpoint: { kind, ref }`。`kind`、`ref` 的取值由 OpsBot 定，RSI 原样记录与比较。
2. **按清单还原**：`POST /api/v1/runs` 接受 `restore: { run_id, checkpoint }`，在启动前把 `work_dir` 还原成那个 Run 的那个检查点；响应带 `restored: { checkpoint, excluded }`，`excluded` 是快照没包含的路径。不支持时回 501。
3. **阶段预算**：`POST /api/v1/runs` 接受 `budgets: [{ stage, active_ms, when, members? }]`。阶段成员：普通节点只有它自己，`task_type: subgraph` 节点是它加当前一代的子图节点，或 `members` 列表。累计超限时发事件 `budget_exceeded`，data 为 `{ stage, members, active_ms, limit_ms, when, gen }`；`running` 在仍有成员运行时判，`passed` 在成员全部验收通过后判；同一阶段同一代只发一次。
4. **按给定节点集合回滚**：driver op `rollback` 的 args 为 `{ nodes, checkpoint?, program_path? }`，在暂停的 Run 上执行。范围由 RSI 算定：合入前后改动的节点与停止的阶段（子节点算作它的 generator），加上它们在合入后的图上的下游；集合里最早的节点有检查点时还原到它，开始时间晚于它的节点（不是它祖先的、已开始的节点）一并进集合。OpsBot 只执行：给了 `checkpoint` 先还原工作目录，把 `nodes` 恰好这些节点置回新一代的 pending，被重置的 generator 丢弃旧子节点、重新生成，给了 `program_path` 就换成合入后的图；不扩大也不缩小范围。返回 `{ reset, discarded, restored, generation }`，Run 保持暂停，之后 `resume` 继续同一个 Run。RSI 核对：`reset` 等于请求，`discarded` 是其中 generator 的当前子节点，`restored` 是请求的检查点，代次前进。今天的 `plan_rollback` 只接受失败节点，预算暂停时节点是 running 或 passed，需要一个非失败的入口；不带 `checkpoint` 的形式不依赖第 1 项。

没有这些能力时：没有检查点，切片从 Run 的起点跑（RSI 在图里加上所选节点的上游节点、把准备好的源码放进切片的 `work/`，建 Run 不带 `restore`，上游节点照跑、只对所选阶段计时），比从检查点起跑多花上游节点的时间；没有预算事件，RSI 按节点事实自判；没有 `rollback`，OpsBot 回 404/501/503，`wrsi-opsbot` 退出 3，合入后从头跑；有 `rollback`、没有检查点时，RSI 的请求不带 `checkpoint`，不还原文件，范围只含改动的节点、停止的阶段与它们的下游。模拟 OpsBot 用 `{ checkpoints: false, restore: 'ignore', budgets: false, rollback: false }` 模拟今天的 OpsBot，闭环端到端用例有这一条。

### 对真实 OpsBot 冒烟

本仓自带不调模型的 CLI 替身（仓库根的 `tests/e2e-shims/`）和图样例（`src/workflow_controller/web/frontend/e2e/matrix/fixtures/`）。按 `e2e/matrix/boot-server.sh` 的做法在隔离的 HOME 与端口起 `workflow-controller web`（PATH 前置替身，另起 `anthropic_mock.py` 作为 reviewer 端点；本机设了代理时先清掉代理变量），`OPSBOT_URL` 指向它，再在样例图所在目录逐个跑 `wrsi-opsbot`：`structure`、`start`/`drive`/`status`、`export`、`pause`/`resume`/`stop`、`replay`（带与不带起点）、`rewind`。对本仓 `3723726`（axcor `0cc63cc`）：前几项照接口工作；`budgets` 与 `restore` 字段被忽略（没有预算事件，带起点的切片 Run 回应里没有 `restored`，删掉后退出 3）；`rollback` 回 503，`rewind` 退出 3。

## 本地演示：模拟 OpsBot，由 `wie loop` 控制

`test/loop/` 是一套常驻的本地演示，需要一份构建好的 workflow-rsi 检出（环境变量 `WRSI_REPO`）：模拟 OpsBot（`test/mock-opsbot.mjs`，路由与事件形状对齐 guixu-labs/opsbot 与 axcor 的 graph 驱动，另外实现了上面四项）、模拟 GitCode（`fake-gitcode.mjs`）、准备脚本（`demo.mjs`）。图按 op-develop 的形状：`write-tiling-ut` → `generate-kernel-subgraph`（写出子图文件）→ `kernel-impl`（`task_type: subgraph`，子节点共 90 分钟模拟时间）→ 白盒门禁与 fix-findings 并行 → doc-gen；阶段预算 45 分钟。诊断、选切片与修复 agent 是脚本。

```bash
export WRSI_REPO=/path/to/workflow-rsi
node test/loop/demo.mjs setup /tmp/opsbot-demo
node test/loop/demo.mjs serve /tmp/opsbot-demo          # 终端 A：模拟时间 ×300，Ctrl-C 结束
source /tmp/opsbot-demo/env.sh                          # 终端 B
wie loop start abs baseline --loop-config "$DEMO/glacier.loop.json"
wie loop watch <loop_id>
node test/loop/demo.mjs merge /tmp/opsbot-demo && wie loop tick   # 等到 AWAITING_MERGE 之后
wie serve                                               # 终端 C（同样 source env.sh）：打开它打印的 loop page 地址
```

能看到：kernel-impl 阶段的子节点累计超预算，模拟 OpsBot 报 `budget_exceeded`，RSI 复核后暂停，停止族 F3；overrun 请求的 eval agent 选出切片（tiling 节点、子图写出节点、kernel-impl），base 在切片上复现超时后冻结；修复同时改了 tiling 节点与子图的 run 节点；候选在冻结切片上计时，90 分钟对 30 分钟；开 PR；合入后 RSI 算定回滚范围（从 `write-tiling-ut` 起），模拟 OpsBot 在同一个 Run 上按此回滚、丢弃旧子节点，按合入后的图跑完，闭环 SUCCEEDED。闭环看板上同时能看到节点活跃时间对照预算、停止、诊断、计时对比、PR 与续跑集合。`test/loop/loop-e2e.test.mjs` 用同一套脚本把这个过程当用例跑。

## 待办

- OpsBot 侧四项接口落地后，去掉模拟 OpsBot 的对应实现差异，对真实 OpsBot 重跑闭环端到端。
- overrun 越界检查要覆盖 agent 文件引用的 skill 与验收脚本调用的脚本：需要 OpsBot 的节点或 agent 定义结构化地列出这些文件。
- 真模型下的 Glacier 闭环：真实 OpsBot、真实 op-develop 与模型跑一次 F3 → overrun → 合入。
- 回执 `restored` 的形状与 `nodes` 以哪张图为准写进 issue #19（`ref` 字符串；合入后图里新增的节点作为新一代 pending 加入），模拟 OpsBot 与用例跟着改。

## workflow-rsi 侧还缺什么

- **`replayEvidence` 丢掉了 OTLP**（workflow-rsi 的 `lib/grading.mjs`）：judge 现在只拿到 `replay.json` 的三个字段，上面那份 judge 里凡是要读 OTLP 的判据都会退化成「证据缺失即放过」。要让它真正加严，这条透传得补上。
- **`env@1`**：缓存键的环境指纹。
- **评测配置**：`workflow-profile` 的 `eval_config` 要指向一份已注册的评测资产。
