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

import { describe, expect, it } from 'vitest'
import type { ClaudeEvent } from '../../types/api'
import { isReviewerTruncated, REVIEWER_TRUNCATED_WARNING } from '../reviewerTruncated'

const ev = (
  event_type: string,
  data: Record<string, unknown>,
): ClaudeEvent =>
  ({ event_type, data, rowid: 0, session_id: 's1', iteration: 0, timestamp: '' }) as ClaudeEvent

describe('isReviewerTruncated', () => {
  it('识别 reviewer AUQ 截断事件', () => {
    const e = ev('log_auto', { hook: 'pretool_hook_llm', truncated: true, action: 'block_with_feedback' })
    expect(isReviewerTruncated(e)).toBe(true)
  })

  it('非截断的 pretool_hook_llm 事件不触发', () => {
    const e = ev('log_auto', { hook: 'pretool_hook_llm', truncated: false, action: 'block_with_feedback' })
    expect(isReviewerTruncated(e)).toBe(false)
  })

  it('缺少 truncated 字段时不触发', () => {
    const e = ev('log_auto', { hook: 'pretool_hook_llm', action: 'block_with_feedback' })
    expect(isReviewerTruncated(e)).toBe(false)
  })

  it('stop_hook_llm 事件不触发（仅 AUQ 路径标记截断）', () => {
    const e = ev('log_auto', { hook: 'stop_hook_llm', truncated: true })
    expect(isReviewerTruncated(e)).toBe(false)
  })

  it('非 log_auto 事件不触发', () => {
    const e = ev('log_loop', { hook: 'pretool_hook_llm', truncated: true })
    expect(isReviewerTruncated(e)).toBe(false)
  })
})

describe('REVIEWER_TRUNCATED_WARNING', () => {
  it('提醒文案包含「最大输出 tokens」', () => {
    expect(REVIEWER_TRUNCATED_WARNING).toContain('最大输出 tokens')
  })
})
