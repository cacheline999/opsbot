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

import type { ClaudeEvent } from '../types/api'

/** Reviewer 输出被 max_tokens 截断时，前端弹出的提醒文案。 */
export const REVIEWER_TRUNCATED_WARNING =
  'Reviewer 返回内容超出输出上限被截断。请调大「最大输出 tokens」配置后重启会话以生效。'

/** 判定事件是否为 reviewer 因 max_tokens 截断而 fallback 的 AUQ 判定。 */
export function isReviewerTruncated(ev: ClaudeEvent): boolean {
  if (ev.event_type !== 'log_auto') return false
  const data = ev.data as Record<string, unknown> | null
  return data?.hook === 'pretool_hook_llm' && data?.truncated === true
}
