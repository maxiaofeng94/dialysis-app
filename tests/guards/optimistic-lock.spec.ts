/**
 * 静态守卫：**每个写入方法都必须被显式归类**（要不要乐观锁）。
 *
 * 起因：给 `saveSession` 加了乐观锁之后，同一个模式在 `savePatient`（整行覆盖）
 * 与 `replaceAdverseReactions`（整表替换）上漏了两处 —— 是用户追问「是不是所有写入都有」
 * 才发现的。测试全绿、类型检查通过、CI 通过，没有任何一道自动防线会提醒。
 *
 * 这个守卫的作用就是：**以后新增一个写方法时，如果没想清楚要不要乐观锁，这里会红**。
 *
 * 判断口径（不是「所有写入都要」）：
 * - 整行覆盖 / 整表替换同一条既有数据 → **必须**带版本参数
 * - 按 id 追加或删除单条子记录 → 不需要：各写各的行，天然不冲突
 * - 按 id 删除 → 不需要：`assertDeleted` 复查行数已能发现「没删掉」
 * - 只改自己那行（`updateMyName`）→ 不需要
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const src = readFileSync(resolve(process.cwd(), 'src/repo/repository.ts'), 'utf8')

const read = (rel: string) =>
  // ⚠️ 必须把 CRLF 归一化成 LF 再切片：Windows 工作区 checkout 出来是 CRLF
  // （`core.autocrlf=true`），`indexOf('\n}\n')` 会恒为 -1 → slice(start, -1) 吞掉整个文件，
  // 断言变成「后面的函数满足了前面的条件」—— 守卫在本机是假绿（CI 是 LF 所以只在本地骗人）。
  readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n')

/** 取某函数体（到下一个顶层 `\n}\n` 为止）；切片失败必须显式报错，不能静默退化成整个文件 */
function bodyOf(clean: string, name: string): string {
  const start = clean.indexOf(`function ${name}(`)
  expect(start, `找不到函数 ${name}`).toBeGreaterThan(-1)
  const end = clean.indexOf('\n}\n', start)
  expect(end, `${name} 的函数体切片失败（换行符未归一化？）`).toBeGreaterThan(start)
  return clean.slice(start, end)
}

/** 去掉注释，避免注释里的示例代码 / 说明文字造成误判（与其它 guard 一致） */
function stripComments(input: string): string {
  return input.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** 必须带乐观锁版本参数的方法（整行覆盖 / 整表替换） */
const VERSIONED = ['savePatient', 'saveSession', 'replaceAdverseReactions']

/** 明确不需要版本参数的方法及理由 */
const NOT_VERSIONED: Record<string, string> = {
  saveDryWeight: '干体重只有新增（新 uuid）与删除，没有「编辑既有记录」入口',
  deleteDryWeight: '按 id 删除，命中 0 行由 assertDeleted 报错',
  deleteSession: '按 id 删除',
  saveBloodPressure: '按 id 追加/更新单条，不同 id 之间不会互相覆盖',
  deleteBloodPressure: '按 id 删除',
  saveBloodGlucose: '同血压',
  deleteBloodGlucose: '按 id 删除',
  saveBloodFlow: '同血压',
  deleteBloodFlow: '按 id 删除',
  addPatientChangeLog:
    '变更记录是**只追加**的日志表（数据库层不建 update/delete 策略）：每行一个新 uuid，' +
    '不同调用方各写各的行，天然不会互相覆盖；篡改风险由「没有写策略」杜绝，不需要版本比对',
  importAll: '整库导入，调用前已有「会覆盖本机云端数据」的二次确认',
}

/** 取接口里某个方法的完整签名（含多行参数） */
function signatureOf(name: string): string {
  const start = src.indexOf(`${name}(`)
  if (start < 0) throw new Error(`src/repo/repository.ts 里找不到方法 ${name}`)
  let depth = 0
  let i = start + name.length
  for (; i < src.length; i++) {
    if (src[i] === '(') depth++
    else if (src[i] === ')') {
      depth--
      if (depth === 0) break
    }
  }
  return src.slice(start, i + 1)
}

describe('乐观锁覆盖守卫', () => {
  it.each(VERSIONED)('%s 带乐观锁版本参数', (name) => {
    expect(signatureOf(name)).toMatch(/expected/)
  })

  it.each(Object.keys(NOT_VERSIONED))('%s 不带版本参数（理由见注释）', (name) => {
    expect(signatureOf(name)).not.toMatch(/expected/)
  })

  /**
   * 关键的一条：新增写方法时这里会红 —— 逼着人去想「这个要不要乐观锁」，
   * 而不是像上次那样漏掉。归类后把方法名加到上面两个清单之一即可。
   *
   * 前缀清单里 `add` 是新加的：`addPatientChangeLog` 这种「只追加」的写法同样是写操作，
   * 漏掉这个前缀等于给它开了后门（守卫根本看不见它）。
   */
  it('接口里的写方法都被显式归类（新增写方法必须想清楚要不要乐观锁）', () => {
    const declared = [...src.matchAll(/^ {2}(\w+)\(/gm)].map((m) => m[1])
    const writes = declared.filter((m) => /^(save|replace|delete|import|add|update|upsert|set)/.test(m))
    const classified = [...VERSIONED, ...Object.keys(NOT_VERSIONED)]

    expect(writes.filter((m) => !classified.includes(m))).toEqual([])
    // 反向：清单里不该留下已经删掉的方法
    expect(classified.filter((m) => !writes.includes(m))).toEqual([])
  })

  it('云端实现确实做了版本比对（不是只把参数写在接口上）', () => {
    const cloud = readFileSync(resolve(process.cwd(), 'src/lib/cloudRepository.ts'), 'utf8')
    // 三个方法都必须出现「.eq('updated_at', …)」或 id 集合比对
    expect(cloud).toMatch(/\.eq\('updated_at', expectedUpdatedAt\)/)
    expect(cloud).toMatch(/throw new ConflictError/)
  })

  it('缓存层把新版本号写回对象（否则下一次保存会自己跟自己冲突）', () => {
    const cached = readFileSync(resolve(process.cwd(), 'src/repo/cachedRepository.ts'), 'utf8')
    expect(cached).toMatch(/updatedAtIso = iso/)
  })

  it('冲突恢复路径走 fresh 读（缓存里正是冲突前那份数据）', () => {
    const session = readFileSync(resolve(process.cwd(), 'src/views/SessionView.vue'), 'utf8')
    expect(session).toMatch(/load\(\{ fresh: true \}\)/)
    expect(session).toMatch(/loadSub\(\{ fresh: true \}\)/)

    const settings = readFileSync(resolve(process.cwd(), 'src/views/SettingsView.vue'), 'utf8')
    expect(settings).toMatch(/load\(true, \{ fresh: true \}\)/)
  })

  /**
   * 读取时**必须原样保留**库里的 `updated_at` 字符串。
   *
   * 评审用真实 PostgREST 验过：`Z` 与 `+00:00` 等价、`.071` 与 `.071000` 等价，
   * 但**微秒一旦被截断**（`new Date(r.updated_at).toISOString()` 就是毫秒精度）就 0 命中 ——
   * 那会变成「每次保存都假冲突」，而且只在这种极端组合下才暴露。
   */
  it('读取时不得把 updated_at 转成毫秒（截断微秒 → 每次保存都假冲突）', () => {
    const cloud = readFileSync(resolve(process.cwd(), 'src/lib/cloudRepository.ts'), 'utf8')
    expect(cloud).toMatch(/updatedAtIso: r\.updated_at \?\? null/)
    expect(cloud).not.toMatch(/updatedAtIso: new Date/)
  })

  /**
   * 整行覆盖的每一处调用点都要带版本号（或明确是「新建」不需要）。
   * 曾经漏了 `confirmAbort` 的 `saveSession(s)` —— 它会把对方刚改的体重整段抹掉。
   *
   * 本轮收敛成**单一出口**：详情页有三个整行写入口（防抖保存 / 标记完成 / 中止），
   * 它们如果在 HTTP 层并发，会带同一个旧版本号 → 后到者被云端判成冲突（单人也会弹
   * 「已被其他人修改」）。所以只允许一个原始 `repository.saveSession(` 调用点，
   * 所有写路径都必须经过它（它包在 `enqueueSessionWrite` 串行队列里执行）。
   */
  it('SessionView 里所有整行写入都带版本号，且收敛到同一个串行队列出口', () => {
    const clean = stripComments(read('src/views/SessionView.vue'))

    // ① 只允许一个原始 saveSession 调用点，且必须带版本参数
    const calls = [...clean.matchAll(/repository\.saveSession\(([^)]*)\)/g)].map((m) => m[1])
    expect(calls.length).toBe(1)
    expect(calls[0], `saveSession(${calls[0]}) 没有带乐观锁版本号`).toMatch(/expected|knownUpdatedAtIso|override/)
    // 版本号必须来自「执行时的最新已知版本」（override 才允许不带条件）
    expect(clean).toMatch(/const expected\s*=\s*override\s*\?\s*null\s*:\s*knownUpdatedAtIso/)

    // ② 三个整行写入口必须各自把任务塞进同一个串行队列 —— 不能只写一行注释/定义糊弄过去；
    //    也不能在入口里直接 `await saveRow(...)`（那等于绕过了队列，两个请求会带同一旧版本号）
    for (const fn of ['persistSession', 'persistStatus', 'confirmAbort']) {
      const body = bodyOf(clean, fn)
      expect(body, `${fn} 没有走 enqueueSessionWrite（并发写会带同一个旧版本号）`).toMatch(/enqueueSessionWrite\(/)
      expect(body, `${fn} 直接调了 saveRow（绕过串行队列）`).not.toMatch(/await saveRow\(/)
      expect([...body.matchAll(/\bsaveRow\(/g)].length, `${fn} 的 saveRow 调用点不唯一`).toBe(1)
      expect(body, `${fn} 的 saveRow 不在队列任务里（缺少 return saveRow）`).toMatch(/return saveRow\(/)
    }

    // ③ 原始 saveSession 只允许出现在 saveRow 体内；其它写路径必须经 saveRow（否则会绕过队列）
    const saveRowBody = bodyOf(clean, 'saveRow')
    expect(saveRowBody).toContain('repository.saveSession(')
    const saveCallIdx = clean.indexOf('repository.saveSession(')
    const saveRowStart = clean.indexOf('async function saveRow(')
    expect(saveCallIdx).toBeGreaterThan(saveRowStart)
    expect(saveRowBody).toContain(clean.slice(saveCallIdx, saveCallIdx + 25))
    // saveRow 自身只被三个队列任务调用（定义 1 次 + 调用 3 次），新增写路径必须自己入队
    expect([...clean.matchAll(/\bsaveRow\(/g)].length).toBe(4)
  })

  /**
   * 失败自愈（请求超时但服务端其实已落库）必须比对「发送那一刻的内容快照」。
   * 如果比对可变的 `session.value`，用户在请求期间点了「标记完成 / 中止」，
   * 乐观 UI 会改掉 status → 把「自己写的」误判成「别人改的」，下次保存又变成假冲突。
   */
  it('失败自愈比对的是「发送时的内容快照」，不是可变的当前对象', () => {
    const clean = stripComments(read('src/views/SessionView.vue'))
    expect(clean).toMatch(/writtenContent\(latest\)\s*!==\s*sentContent/)
    expect(clean).toMatch(/adoptRemoteWriteIfMine\(expected,\s*sentSnapshot,\s*sentContent\)/)
  })

  /**
   * 状态 / 中止的整行写会顺带把表单字段写进云端（本轮为「不丢刚填的体重」而加），
   * 所以它们**必须**和表单保存一样过量程校验，否则越界值会静默入库。
   */
  it('状态 / 中止的整行写必须过量程校验（syncFormInto 之后不能绕过 M6）', () => {
    const clean = stripComments(read('src/views/SessionView.vue'))
    for (const fn of ['persistStatus', 'confirmAbort']) {
      const body = bodyOf(clean, fn)
      expect(body, `${fn} 合并表单前没有过量程校验`).toMatch(/formRangeTip\(\)/)
    }
  })

  /**
   * 「保存期间用户又输入」的场景：成功后只能把**发起请求时的那份表单**标成已保存。
   * 如果拿 await 之后的当前表单来标，新输入会被误认为已保存，下一次防抖保存直接短路 → 静默丢数据。
   */
  it('保存成功后只标记「本次真正写出去」的快照（不能拿当前表单顶替）', () => {
    const session = stripComments(read('src/views/SessionView.vue'))
    expect(session).toMatch(/knownSnapshot = sentSnapshot/)
  })
})
