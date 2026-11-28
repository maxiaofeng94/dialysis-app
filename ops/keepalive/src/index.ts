/**
 * Supabase 免费项目保活 Worker
 *
 * 背景：Supabase 免费计划会在「过去一周内数据库活动不足」时自动暂停项目，
 * 暂停后 App 的登录与云端读写全部失效（只能看本地缓存，新记录保存失败）。
 * 官方给出的阻止方式之一是「持续产生真实的 API 请求」——
 * 这个 Worker 由 Cloudflare Cron Trigger 驱动，每天对**生产库**发几次只读查询。
 *
 * 为什么不用 GitHub Actions 的 cron：公开仓库 60 天没有提交后，定时工作流会被
 * GitHub 静默禁用；而「项目没人用」和「仓库没人提交」高度重合，兜底会跟着一起失效。
 *
 * 安全边界（刻意收窄，评审时不要放宽）：
 * - 只用 anon key（公开密钥，本来就随前端产物发布），**只发 GET，不写任何数据**；
 * - key 不落仓库：部署时用 `wrangler secret put` 从 stdin 写入，见
 *   .github/workflows/keepalive-deploy.yml；
 * - 只针对生产库一个项目，不碰测试库。
 */

/** Worker 运行时可用的环境变量（部署时用 wrangler secret 注入） */
export interface KeepaliveEnv {
  SUPABASE_URL?: string
  SUPABASE_ANON_KEY?: string
}

export interface KeepaliveTarget {
  name: string
  path: string
  /**
   * 是否要求响应是 JSON 数组。
   *
   * 只看状态码会漏掉「200 + 维护页 HTML / 代理返回的错误页」这种假绿 ——
   * 那种响应根本没到 PostgREST。PostgREST 对 `select=id` 一定回 JSON 数组（受 RLS 过滤时是 `[]`）。
   */
  expectJsonArray: boolean
}

/**
 * 保活目标：**全部是 PostgREST 读查询**，每一条都会真的执行 SQL。
 *
 * ⚠️ 曾经把 `/auth/v1/health` 当第三个目标，评审实测那只是 GoTrue 的静态版本元数据
 * （`{"version":"v2.199.0",...}`），**不产生数据库活动**，库挂了它照样 200 —— 已移除。
 */
export const KEEPALIVE_TARGETS: ReadonlyArray<KeepaliveTarget> = [
  { name: 'patients', path: '/rest/v1/patients?select=id&limit=1', expectJsonArray: true },
  { name: 'sessions', path: '/rest/v1/sessions?select=id&limit=1', expectJsonArray: true },
  { name: 'users', path: '/rest/v1/users?select=id&limit=1', expectJsonArray: true },
]

export interface TargetResult {
  name: string
  ok: boolean
  /** 最后一次响应状态码；网络异常时为 null */
  status: number | null
  attempts: number
  error?: string
}

export interface KeepaliveResult {
  ok: boolean
  checkedAt: string
  targets: TargetResult[]
}

/** 每个目标最多尝试几次（含首次） */
export const ATTEMPTS = 3
/** 重试前的等待（毫秒）：只用于第 2、3 次尝试。429/5xx 这类失败「等一会儿」往往就好了 */
export const RETRY_DELAYS_MS = [500, 1500] as const
/**
 * 单次请求上限。
 * 不设的话，弱网下 3 个请求一起挂住时，这一轮会一直拖到 Cron 的 15 分钟上限：
 * 既不会重试、也来不及打下一轮，日志里还什么都看不到。
 */
export const TIMEOUT_MS = 15000

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface KeepaliveDeps {
  /** 注入点：测试用；运行时不传，走全局 fetch */
  fetch?: FetchLike
  /** 注入点：测试里改成立即返回，避免用例真的等 2 秒（也用来断言退避序列） */
  sleep?: (ms: number) => Promise<void>
  now?: () => string
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 只有「可能自己会好」的失败才值得重试：
 * 网络异常、5xx、429（限流）、408（超时）。
 * 4xx 是明确结果（key 错、表被收回权限），重试一万次也一样，应当立刻暴露。
 */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

function describeError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`
  return String(err)
}

/**
 * 2xx 但内容不对 = 也算失败（可重试）。
 * 返回 null 表示没问题，否则返回人话原因。
 */
async function inspectBody(res: Response, target: KeepaliveTarget): Promise<string | null> {
  if (!target.expectJsonArray) return null
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('application/json')) {
    return `content-type 不是 JSON（${contentType || '缺失'}），可能是维护页/代理页`
  }
  let body: unknown
  try {
    body = await res.json()
  } catch {
    return '响应不是合法 JSON'
  }
  if (!Array.isArray(body)) return '响应不是 JSON 数组（PostgREST 查询结果应恒为数组）'
  return null
}

async function probe(
  target: KeepaliveTarget,
  url: string,
  anonKey: string,
  deps: KeepaliveDeps,
): Promise<TargetResult> {
  const doFetch: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init))
  const sleep = deps.sleep ?? defaultSleep

  let lastStatus: number | null = null
  let lastError: string | undefined

  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    if (attempt > 1) await sleep(RETRY_DELAYS_MS[attempt - 2] ?? 0)

    try {
      const res = await doFetch(url, {
        method: 'GET',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${anonKey}`,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      lastStatus = res.status
      lastError = `HTTP ${res.status}`

      if (!res.ok) {
        if (!isRetryableStatus(res.status)) {
          return { name: target.name, ok: false, status: res.status, attempts: attempt, error: lastError }
        }
        continue
      }

      const bodyProblem = await inspectBody(res, target)
      if (bodyProblem) {
        lastError = bodyProblem
        continue
      }

      return { name: target.name, ok: true, status: res.status, attempts: attempt }
    } catch (err) {
      lastStatus = null
      lastError = describeError(err)
    }
  }

  return {
    name: target.name,
    ok: false,
    status: lastStatus,
    attempts: ATTEMPTS,
    error: lastError ?? `HTTP ${lastStatus ?? 'unknown'}`,
  }
}

/**
 * 跑一轮保活：并发请求所有目标，任一失败即视为本轮失败。
 * 失败不影响下一轮 —— cron 到点会再跑一次。
 */
export async function runKeepalive(
  env: KeepaliveEnv,
  deps: KeepaliveDeps = {},
): Promise<KeepaliveResult> {
  const base = String(env.SUPABASE_URL ?? '').replace(/\/+$/, '')
  const anonKey = String(env.SUPABASE_ANON_KEY ?? '')
  if (!base) throw new Error('缺少环境变量 SUPABASE_URL')
  if (!anonKey) throw new Error('缺少环境变量 SUPABASE_ANON_KEY')

  const targets = await Promise.all(
    KEEPALIVE_TARGETS.map((t) => probe(t, `${base}${t.path}`, anonKey, deps)),
  )

  const now = deps.now ?? (() => new Date().toISOString())
  return { ok: targets.every((t) => t.ok), checkedAt: now(), targets }
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** 把一轮结果写进 Workers 日志（Cloudflare 面板的 Cron Events / wrangler tail 可见） */
function logResult(result: KeepaliveResult): void {
  const line = JSON.stringify({
    ok: result.ok,
    checkedAt: result.checkedAt,
    targets: result.targets.map((t) => `${t.name}:${t.status ?? 'ERR'}x${t.attempts}`),
  })
  if (result.ok) console.log(`[keepalive] ${line}`)
  else console.error(`[keepalive] 本轮失败 ${line}`)
}

export default {
  /** Cron Trigger 入口：不能在 handler 里抛错，否则日志里只剩一条未处理异常 */
  async scheduled(
    event: { cron?: string },
    env: KeepaliveEnv,
    ctx: ExecutionContextLike,
  ): Promise<void> {
    const run = runKeepalive(env)
      .then((result) => {
        console.log(`[keepalive] cron=${event?.cron ?? '-'}`)
        logResult(result)
      })
      .catch((err: unknown) => {
        console.error(`[keepalive] 运行异常：${describeError(err)}`)
      })
    ctx.waitUntil(run)
  },

  /**
   * HTTP 入口：`GET /ping` 手动/外部体检时触发同一轮。
   *
   * 公开可访问没有额外风险 —— anon key 本来就公开，任何人都能直接打 PostgREST；
   * 这里只是多一个「只读查两行、返回状态」的封装。唯一代价是它会被当成放大器
   * （1 个匿名请求 → 3 个只读查询），已记录为已知取舍；不写入任何数据。
   */
  async fetch(request: { url: string; method?: string }, env: KeepaliveEnv): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname !== '/ping') {
      return new Response('dialysis keepalive worker: GET /ping\n', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    }
    if (request.method && request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ ok: false, error: 'method not allowed' }, 405)
    }

    try {
      const result = await runKeepalive(env)
      logResult(result)
      return jsonResponse(result, result.ok ? 200 : 503)
    } catch (err) {
      return jsonResponse({ ok: false, error: describeError(err) }, 500)
    }
  },
}
