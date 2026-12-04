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

import { existsSync, readFileSync, rmSync } from 'node:fs'

// 插件临时启用写在隔离配置根的用户级覆盖目录（boot-server.sh 4 段），不触及
// 工作区，teardown 无需还原。

// reviewer mock 进程随 boot-server.sh 起在 webServer 进程之外（exec 前），
// playwright 只回收 webServer 本体，这里按 boot 落盘的 pidfile 收尾。
const mockPidFile = process.env.WORKFLOW_CONTROLLER_E2E_ANTHROPIC_PID || '/tmp/workflow-controller-e2e-anthropic-mock.pid'

function killMock(): void {
  if (!existsSync(mockPidFile)) return
  const pid = Number.parseInt(readFileSync(mockPidFile, 'utf-8').trim(), 10)
  if (Number.isInteger(pid)) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 进程已不在（硬杀 / 提前退出）——boot 的自愈清理兜底。
    }
  }
  rmSync(mockPidFile, { force: true })
}

export default async function (): Promise<void> {
  killMock()
}
