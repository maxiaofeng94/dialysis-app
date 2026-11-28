/**
 * Supabase 保活 Worker 的用例
 *
 * 为什么单独给 ops/ 写测试：它跑在 Cloudflare 边缘、不走应用构建链路，类型检查覆盖不到。
 * 一旦「重试 / 失败判定 / 内容校验」写错，表现是「日志说 OK、库其实没被打到」——
 * 而它唯一的用途就是真的打到库。所以这里钉死三件事：
 *   1. 请求形状（只读 GET、带 anon key 头、URL 正确、有超时）
 *   2. 失败语义（哪些重试、哪些立刻失败、退避间隔、ok 怎么算）
 *   3. 内容校验（2xx 但返回 HTML / 非数组 JSON 也算失败）
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import worker, {
  ATTEMPTS,
  KEEPALIVE_TARGETS,
  RETRY_DELAYS_MS,
  TIMEOUT_MS,
  runKeepalive,
} from '../../ops/keepalive/src/index'
import { parseCrons } from '../../ops/keepalive/scripts/crons.mjs'

const ENV = { SUPABASE_URL: 'https://demo.supabase.co', SUPABASE_ANON_KEY: 'anon-test-key' }

interface Call {
  url: string
  init: RequestInit
}

/** 假响应描述：状态码 / 异常 / 自定义 body 与 content-type */
type Reply = number | Error | { status: number; body?: string; contentType?: string }

function toResponse(reply: Reply | undefined): Response {
  if (reply === undefined) return jsonResponse('[]')
  if (reply instanceof Error) throw reply
  if (typeof reply === 'number') return jsonResponse('[]', reply)
  return jsonResponse(reply.body ?? '[]', reply.status, reply.contentType)
}

function jsonResponse(body: string, status = 200, contentType = 'application/json'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } })
}

/** 假 fetch：按 URL 决定返回什么，并记录每次调用 */
function makeFetch(handler: (url: string, index: number) => Reply) {
  const calls: Call[] = []
  const fetchImpl = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = String(input)
    calls.push({ url, init })
    return toResponse(handler(url, calls.length))
  }
  return { calls, fetchImpl }
}

/** 不真的等：既让用例快，也用来断言退避序列 */
function sleepRecorder() {
  const slept: number[] = []
  return { slept, sleep: async (ms: number) => void slept.push(ms) }
}

const noSleep = async (): Promise<void> => {}

const headersOf = (call: Call): Record<string, string> => call.init.headers as Record<string, string>
const pathOf = (call: Call): string => new URL(call.url).pathname

describe('runKeepalive · 正常路径', () => {
  it('三个目标全部 2xx + JSON 数组 → ok；请求是带 anon key 的只读 GET', async () => {
    const { calls, fetchImpl } = makeFetch(() => 200)

    const result = await runKeepalive(ENV, {
      fetch: fetchImpl,
      sleep: noSleep,
      now: () => '2026-11-28T00:00:00.000Z',
    })

    expect(result.ok).toBe(true)
    expect(result.checkedAt).toBe('2026-11-28T00:00:00.000Z')
    // 硬编码期望：不要拿 KEEPALIVE_TARGETS 自己比自己（恒真的断言等于没有）
    expect(result.targets.map((t) => t.name)).toEqual(['patients', 'sessions', 'users'])
    expect(result.targets.every((t) => t.ok && t.attempts === 1)).toBe(true)

    expect(calls).toHaveLength(3)
    for (const call of calls) {
      expect(call.init.method).toBe('GET')
      expect(headersOf(call).apikey).toBe(ENV.SUPABASE_ANON_KEY)
      expect(headersOf(call).Authorization).toBe(`Bearer ${ENV.SUPABASE_ANON_KEY}`)
      // 单次请求必须有上限：否则弱网下这一轮会拖到 Cron 的 15 分钟上限，且不重试
      expect(call.init.signal).toBeDefined()
    }
    expect(calls.map(pathOf)).toEqual(['/rest/v1/patients', '/rest/v1/sessions', '/rest/v1/users'])
  })

  it('SUPABASE_URL 末尾带斜杠也不会拼出 //（否则 404，保活白跑）', async () => {
    const { calls, fetchImpl } = makeFetch(() => 200)

    await runKeepalive({ ...ENV, SUPABASE_URL: 'https://demo.supabase.co//' }, {
      fetch: fetchImpl,
      sleep: noSleep,
    })

    expect(calls).toHaveLength(3)
    for (const call of calls) expect(call.url).not.toMatch(/\.co\/\//)
  })
})

describe('runKeepalive · 失败与重试', () => {
  it('5xx 会重试：第二次成功 → 该目标 ok，attempts=2，且只重试失败的那个目标', async () => {
    let patientsCalls = 0
    const { calls, fetchImpl } = makeFetch((url) => {
      if (url.includes('/rest/v1/patients')) {
        patientsCalls += 1
        return patientsCalls === 1 ? 503 : 200
      }
      return 200
    })

    const result = await runKeepalive(ENV, { fetch: fetchImpl, sleep: noSleep })

    expect(result.ok).toBe(true)
    expect(result.targets.find((t) => t.name === 'patients')?.attempts).toBe(2)
    expect(calls.filter((c) => c.url.includes('/rest/v1/patients'))).toHaveLength(2)
    expect(calls).toHaveLength(4)
  })

  it('连续 3 次 5xx → ok=false，attempts=3，并记录最后一次状态码', async () => {
    const { fetchImpl } = makeFetch((url) => (url.includes('/rest/v1/patients') ? 502 : 200))

    const result = await runKeepalive(ENV, { fetch: fetchImpl, sleep: noSleep })

    const patients = result.targets.find((t) => t.name === 'patients')
    expect(result.ok).toBe(false)
    expect(patients).toMatchObject({ ok: false, status: 502, attempts: 3 })
    expect(patients?.error).toContain('502')
  })

  it('重试之间的退避是 500ms、1500ms（删掉退避实现必须会红）', async () => {
    const recorder = sleepRecorder()
    const { fetchImpl } = makeFetch((url) => (url.includes('/rest/v1/patients') ? 502 : 200))

    const result = await runKeepalive(ENV, { fetch: fetchImpl, sleep: recorder.sleep })

    expect(result.targets.find((t) => t.name === 'patients')?.attempts).toBe(3)
    expect(recorder.slept).toEqual([500, 1500])
  })

  it('4xx 不重试：key 错了重试没有意义，应当立刻暴露（attempts=1）', async () => {
    const { calls, fetchImpl } = makeFetch((url) => (url.includes('/rest/v1/patients') ? 401 : 200))

    const result = await runKeepalive(ENV, { fetch: fetchImpl, sleep: noSleep })

    expect(result.ok).toBe(false)
    expect(result.targets.find((t) => t.name === 'patients')?.attempts).toBe(1)
    expect(calls.filter((c) => c.url.includes('/rest/v1/patients'))).toHaveLength(1)
  })

  it('网络异常（DNS/连接失败）会重试，最终失败时 error 可读', async () => {
    const { fetchImpl } = makeFetch((url) =>
      url.includes('/rest/v1/sessions') ? new Error('ECONNRESET') : 200,
    )

    const result = await runKeepalive(ENV, { fetch: fetchImpl, sleep: noSleep })

    const sessions = result.targets.find((t) => t.name === 'sessions')
    expect(result.ok).toBe(false)
    expect(sessions).toMatchObject({ ok: false, status: null, attempts: 3 })
    expect(sessions?.error).toContain('ECONNRESET')
  })

  it('单次请求超时（TimeoutError）按可重试失败处理，最终 error 带上原因', async () => {
    const { fetchImpl } = makeFetch((url) => {
      if (!url.includes('/rest/v1/users')) return 200
      const err = new Error('The operation was aborted due to timeout')
      err.name = 'TimeoutError'
      return err
    })

    const result = await runKeepalive(ENV, { fetch: fetchImpl, sleep: noSleep })

    const users = result.targets.find((t) => t.name === 'users')
    expect(users).toMatchObject({ ok: false, attempts: 3 })
    expect(users?.error).toContain('TimeoutError')
  })

  it('2xx 但返回 HTML 维护页 → 判失败（只看状态码会假绿），且按可重试处理', async () => {
    const { fetchImpl } = makeFetch((url) =>
      url.includes('/rest/v1/patients')
        ? { status: 200, body: '<html>maintenance</html>', contentType: 'text/html' }
        : 200,
    )

    const result = await runKeepalive(ENV, { fetch: fetchImpl, sleep: noSleep })

    const patients = result.targets.find((t) => t.name === 'patients')
    expect(result.ok).toBe(false)
    expect(patients).toMatchObject({ ok: false, status: 200, attempts: 3 })
    expect(patients?.error).toContain('content-type')
  })

  it('2xx 但 JSON 不是数组 → 判失败（PostgREST 查询结果恒为数组）', async () => {
    const { fetchImpl } = makeFetch((url) =>
      url.includes('/rest/v1/sessions') ? { status: 200, body: '{"message":"proxy"}' } : 200,
    )

    const result = await runKeepalive(ENV, { fetch: fetchImpl, sleep: noSleep })

    const sessions = result.targets.find((t) => t.name === 'sessions')
    expect(result.ok).toBe(false)
    expect(sessions?.error).toContain('JSON 数组')
  })

  it('缺少 SUPABASE_URL / SUPABASE_ANON_KEY 时直接抛错（不要让 Worker 静默空跑）', async () => {
    await expect(runKeepalive({ SUPABASE_ANON_KEY: 'k' }, { sleep: noSleep })).rejects.toThrow(
      /SUPABASE_URL/,
    )
    await expect(runKeepalive({ SUPABASE_URL: 'https://x.supabase.co' }, { sleep: noSleep })).rejects
      .toThrow(/SUPABASE_ANON_KEY/)
  })
})

describe('运行参数 · 数值边界', () => {
  it('重试次数与退避序列不能被悄悄改小', () => {
    expect(ATTEMPTS).toBe(3)
    expect([...RETRY_DELAYS_MS]).toEqual([500, 1500])
  })

  it.each([429, 408])('%i 会重试（限流 / 超时属于「等一会儿就好」）', async (status) => {
    const { fetchImpl } = makeFetch((url) => (url.includes('/rest/v1/users') ? status : 200))

    const result = await runKeepalive(ENV, { fetch: fetchImpl, sleep: noSleep })

    expect(result.targets.find((t) => t.name === 'users')?.attempts).toBe(3)
    expect(result.ok).toBe(false)
  })

  it('单次请求超时在合理区间（太小会误杀正常请求，太大会拖住整轮）', () => {
    expect(TIMEOUT_MS).toBeGreaterThanOrEqual(5000)
    expect(TIMEOUT_MS).toBeLessThanOrEqual(30000)
  })

  it('每次请求都真的按 TIMEOUT_MS 设置超时（只锁常量不够：接线改坏也必须红）', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout')
    try {
      const { fetchImpl } = makeFetch(() => 200)

      await runKeepalive(ENV, { fetch: fetchImpl, sleep: noSleep })

      expect(spy).toHaveBeenCalledTimes(3)
      for (const call of spy.mock.calls) expect(call[0]).toBe(TIMEOUT_MS)
    } finally {
      spy.mockRestore()
    }
  })

  it('保活目标都是 PostgREST 读查询（不要再把 /auth/v1/health 当库活动）', () => {
    expect(KEEPALIVE_TARGETS.map((t) => t.path)).toEqual([
      '/rest/v1/patients?select=id&limit=1',
      '/rest/v1/sessions?select=id&limit=1',
      '/rest/v1/users?select=id&limit=1',
    ])
    for (const target of KEEPALIVE_TARGETS) {
      expect(target.path.startsWith('/rest/')).toBe(true)
      expect(target.expectJsonArray).toBe(true)
    }
  })
})

describe('cron 配置解析（CI 自检用）', () => {
  it('单行数组', () => {
    expect(parseCrons('crons = ["7 1,9,17 * * *"]\n')).toEqual(['7 1,9,17 * * *'])
  })

  it('多个时间点 / 多余空格 / 行尾注释都能解析（只认单一形态的单行 sed 会假红）', () => {
    const toml = '[triggers]\ncrons = [ "7 1,9,17 * * *" , "0 4 * * *" ]   # 两条\n'
    expect(parseCrons(toml)).toEqual(['7 1,9,17 * * *', '0 4 * * *'])
  })

  it('文件带 BOM 也能解析（Windows 编辑器/Set-Content 常见）', () => {
    expect(parseCrons('\uFEFFcrons = ["0 4 * * *"]\n')).toEqual(['0 4 * * *'])
  })

  it('空数组 = 停用，返回空列表（不是报错）', () => {
    expect(parseCrons('crons = []\n')).toEqual([])
  })

  it('找不到 crons / 空字符串时报错（不能静默当成「已停用」）', () => {
    expect(() => parseCrons('[triggers]\n# 没有 crons\n')).toThrow(/找不到 crons/)
    expect(() => parseCrons('crons = [""]\n')).toThrow(/空白字符串/)
  })

  it('单引号数组也能解析（TOML 合法写法）', () => {
    expect(parseCrons("crons = ['0 4 * * *']\n")).toEqual(['0 4 * * *'])
  })

  it('数组里夹注释不会截断（注释里的 ] 不算数组结束）', () => {
    expect(parseCrons('crons = [ # 每天四点 ]\n "0 4 * * *" ]\n')).toEqual(['0 4 * * *'])
  })

  it('有解析不了的形态时报错，不能静默当成「空数组 = 已停用」', () => {
    expect(() => parseCrons('crons = [ "0 4 * * *", foo ]\n')).toThrow(/无法解析/)
  })

  it('点号键 triggers.crons 也认（合法 TOML）', () => {
    expect(parseCrons('triggers.crons = ["0 4 * * *"]\n')).toEqual(['0 4 * * *'])
  })

  it('仓库里的 wrangler.toml 要么每天 3 次，要么显式停用（空数组）', () => {
    const toml = readFileSync(resolve(process.cwd(), 'ops/keepalive/wrangler.toml'), 'utf8')
    const crons = parseCrons(toml)
    // 允许 crons = []（停用，见 README「运维」）；但只要写了内容，就必须是约定的那一条 ——
    // 时间点写错会在这里红，而不是等用户发现项目被暂停
    expect(crons.length === 0 || (crons.length === 1 && crons[0] === '7 1,9,17 * * *')).toBe(true)
  })
})

describe('cron 解析的命令行入口（CI 的唯一入口）', () => {
  const script = resolve(process.cwd(), 'ops/keepalive/scripts/crons.mjs')
  const toml = resolve(process.cwd(), 'ops/keepalive/wrangler.toml')

  it('直接运行时输出 cron 行（入口探测失效必须会红）', () => {
    const out = execFileSync(process.execPath, [script, toml], { encoding: 'utf8' })
    expect(out.trim()).toBe('7 1,9,17 * * *')
  })

  it('脚本路径含空格时入口探测仍然有效（自托管 runner / 本地都可能踩）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ka space test '))
    try {
      const copied = join(dir, 'crons.mjs')
      copyFileSync(script, copied)
      const out = execFileSync(process.execPath, [copied, toml], { encoding: 'utf8' })
      expect(out.trim()).toBe('7 1,9,17 * * *')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('crons = [] 时输出为空且退出码 0（停用语义）', () => {
    const file = join(tmpdir(), `crons-empty-${process.pid}-${Date.now()}.toml`)
    try {
      writeFileSync(file, 'crons = []\n', 'utf8')
      const out = execFileSync(process.execPath, [script, file], { encoding: 'utf8' })
      expect(out).toBe('')
    } finally {
      rmSync(file, { force: true })
    }
  })
})

describe('Worker HTTP 入口', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** 通过全局 fetch 注入：handler 内部不接收 deps，只能从这里替换 */
  function stubGlobalFetch(replies: Reply[]): void {
    const queue = [...replies]
    vi.stubGlobal('fetch', async () => toResponse(queue.shift()))
  }

  const request = (path: string, method = 'GET') => ({ url: `https://worker.example${path}`, method })

  it('GET /ping 全绿 → 200 + ok:true + no-store，并带上每个目标的状态', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    stubGlobalFetch([200, 200, 200])

    const res = await worker.fetch(request('/ping'), ENV)
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(body.ok).toBe(true)
    expect(body.targets.map((t: { name: string }) => t.name)).toEqual([
      'patients',
      'sessions',
      'users',
    ])
  })

  it('GET /ping 有目标失败 → 503（外部监控才能发现），但请求本身不抛', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    stubGlobalFetch([400, 200, 200])

    const res = await worker.fetch(request('/ping'), ENV)
    const body = await res.json()

    expect(res.status).toBe(503)
    expect(body.ok).toBe(false)
  })

  it('缺环境变量 → 500 + 可读错误（而不是 200 假绿）', async () => {
    const res = await worker.fetch(request('/ping'), {})

    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('SUPABASE_URL')
  })

  it('其它路径 404；非 GET 405', async () => {
    stubGlobalFetch([200, 200, 200])

    expect((await worker.fetch(request('/'), ENV)).status).toBe(404)
    expect((await worker.fetch(request('/ping', 'POST'), ENV)).status).toBe(405)
  })

  it('scheduled 通过 waitUntil 执行，失败时只记日志、不产生未处理的 rejection', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    stubGlobalFetch([400, 400, 400])

    let pending: Promise<unknown> | undefined
    await worker.scheduled({ cron: '7 1,9,17 * * *' }, ENV, {
      waitUntil: (p: Promise<unknown>) => {
        pending = p
      },
    })

    expect(pending).toBeInstanceOf(Promise)
    await expect(pending).resolves.toBeUndefined()
    expect(errors).toHaveBeenCalled()
  })
})
