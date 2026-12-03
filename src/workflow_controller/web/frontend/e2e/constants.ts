// Copyright (c) 2026 Workflow Controller Contributors
//
// Licensed under the MIT License (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://opensource.org/licenses/MIT
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Single source of truth for the fake-insight PID file path. Both
// playwright.config.ts (webServer env) and e2e/global-teardown.ts must agree on
// it; keeping it here avoids a magic string drifting between the two.
// 环境覆盖（CI 的 RUNNER_TEMP、并行跑）只能在这里解析一次：webServer 命令行里的
// 内联赋值不读进程环境，teardown 若另取 process.env 就会与 fixture 实际写入的文件错开。
export const INSIGHT_PID_FILE =
  process.env.E2E_INSIGHT_PID_FILE ?? '/tmp/workflow-controller-e2e-insight.pid'
