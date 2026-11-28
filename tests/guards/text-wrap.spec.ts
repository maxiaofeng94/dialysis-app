// @vitest-environment node
/**
 * 静态守卫 · 长文本必须能换行完整显示
 *
 * 用户反馈：不良反应的「备注」内容过长时只显示一小段，必须点进去才能看全。
 * 根因是两个 `van-field` 没有 `type="textarea"`，Vant 默认渲染单行 `<input>` ——
 * 单行输入天然不换行，只能横向滚动。报告页 / 只读展示还需要 `pre-wrap` 保留换行、
 * `overflow-wrap` 防止连续长串溢出。
 *
 * 这些是**纯视觉保障**：jsdom 里 `scrollHeight` 恒为 0，组件测试量不出「换行是否生效」，
 * 只能靠这条静态守卫把关键声明钉住（删掉任何一段都会红），再由 Playwright 实测补视觉证据。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (rel: string) =>
  readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n')

const session = read('src/views/SessionView.vue')
const report = read('src/views/ReportView.vue')

describe('长文本换行守卫', () => {
  it('不良反应的「其他」描述与「备注」是多行 textarea + autosize（单行 input 不会换行）', () => {
    const fields = [...session.matchAll(/<van-field[\s\S]*?\/>/g)].map((m) => m[0])
    for (const label of ['label="其他"', 'label="备注"']) {
      const block = fields.find((f) => f.includes(label))
      expect(block, `找不到 ${label} 的 van-field`).toBeTruthy()
      expect(block, `${label} 还是单行 input：长内容不会换行，必须点进去才看得全`).toMatch(
        /type="textarea"/,
      )
      expect(block, `${label} 缺少 autosize：多行内容会被固定高度截断`).toMatch(/:autosize=/)
    }
  })

  it('只读「其他」展示保留换行，连续长串不溢出', () => {
    expect(session).toMatch(/\.readonly-other\s*\{[^}]*white-space:\s*pre-wrap/)
    expect(session).toMatch(/\.readonly-other\s*\{[^}]*overflow-wrap:\s*anywhere/)
  })

  it('报告页的备注与不良反应描述保留换行，连续长串不溢出', () => {
    expect(report).toMatch(/\.report-notes\s*\{[^}]*white-space:\s*pre-wrap/)
    expect(report).toMatch(/\.kv \.v\s*\{[^}]*white-space:\s*pre-wrap/)
    expect(report).toMatch(/\.kv \.v\s*\{[^}]*overflow-wrap:\s*anywhere/)
    expect(report).toMatch(/\.kv \.v\s*\{[^}]*min-width:\s*0/)
  })
})
