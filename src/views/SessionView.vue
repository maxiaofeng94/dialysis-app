<script setup lang="ts">
import { ref, reactive, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { useRoute, useRouter, onBeforeRouteLeave } from 'vue-router'
import { showToast, showConfirmDialog } from 'vant'
import { repository } from '../repo'
import { REACTION_TYPES, ABORT_REASONS, SESSION_STATUS_LABEL, abortText } from '../constants'
import { currentPatientId, isReadOnly, refreshCurrentRole } from '../stores/patient'
import { isLoggedIn } from '../stores/auth'
import { cacheVersion } from '../lib/cloudCache'
import { useSessionExpiryRedirect } from '../lib/sessionExpiry'
import { isConflictError, isNotFoundError, isPermissionError } from '../lib/errors'
import { todayStr, parseNum, fmt, formatTime, combineDateTime, dateStr, formatDateTimeCN, formatDateCN } from '../utils/format'
import { getEffectiveDryWeight, calcWeights, resolveEffectiveConfig, snapshotConfigInto } from '../utils/calc'
import { assessBp, assessGlucose } from '../utils/assess'
import { uuid } from '../utils/id'
import { withTimeout } from '../utils/timeout'
import type { DialysisSession, Patient, DryWeight, BloodPressure, BloodGlucose, BloodFlow, AdverseReaction } from '../types'

/**
 * 数字量程（M6）。Vant 的 number 输入允许粘贴前导负号，家属也可能把 5.5 打成 55，
 * 这些数一旦入库，趋势图、报告会一起错，而且用户完全看不出来。
 * 阈值取「明显不可能」的边界（成人透析常规范围），不做更严的业务校验。
 * 注意：HomeView 里有一份同样的体重阈值，改这里要同步改那边。
 */
const WEIGHT_MIN = 20 // kg，上机前 / 下机后体重（含轮椅及衣物）
const WEIGHT_MAX = 200
/**
 * 医生设定脱水量（ml）。没有量程时填 999999 也能入库，
 * 报告页会显示「医生设定脱水量 1000.0 L」这种荒谬数值 —— 家属会当真。
 */
const DOCTOR_UF_MIN = 0
const DOCTOR_UF_MAX = 10000
const BP_SYSTOLIC_MIN = 40 // mmHg
const BP_SYSTOLIC_MAX = 300
const BP_DIASTOLIC_MIN = 20 // mmHg
const BP_DIASTOLIC_MAX = 200
/**
 * 心率（bpm）量程。选填，但填了就要在合理范围内：
 * 透析患者的静息心率常见 50~120，30 以下或 250 以上几乎肯定是填错了
 * （或者把高压的百位数手滑填进来），这种数进库后趋势图会彻底变形。
 */
const PULSE_MIN = 30
const PULSE_MAX = 250
const GLUCOSE_MIN = 0.5 // mmol/L
const GLUCOSE_MAX = 50
const FLOW_MIN = 0 // ml/min
const FLOW_MAX = 600

/** 量程校验（M6）：不在 min~max 之间返回 false，由调用方负责提示且不写库 */
function checkRange(value: number, min: number, max: number): boolean {
  return value >= min && value <= max
}

const route = useRoute()
const router = useRouter()
const sessionId = route.params.id as string

const session = ref<DialysisSession | null>(null)
const patient = ref<Patient | null>(null)
const dryWeights = ref<DryWeight[]>([])
const bps = ref<BloodPressure[]>([])
const glucoses = ref<BloodGlucose[]>([])
const flows = ref<BloodFlow[]>([])
const reactions = ref<AdverseReaction[]>([])

const form = reactive({
  date: '',
  operator: '',
  notes: '',
  preWeight: '',
  postWeight: '',
  doctorUf: '',
})

const showBp = ref(false)
const bpForm = reactive({ time: '', systolic: '', diastolic: '', pulse: '' })
const editingBpId = ref<string | null>(null)
const showGlu = ref(false)
const gluForm = reactive({ time: '', value: '' })
const editingGluId = ref<string | null>(null)
const showFlow = ref(false)
const flowForm = reactive({ time: '', value: '' })
const editingFlowId = ref<string | null>(null)
const selectedReactions = ref<string[]>([])
const otherDetail = ref('')

/** 子记录弹窗保存中（M1）：连点两次会写出两条重复的血压/血糖/血流量 */
const saving = ref(false)
/** 状态切换进行中（M2）：连点会把状态又翻回去，也用来防「确认中止」被点两次 */
const statusBusy = ref(false)
/** 删除整条记录在途（连点会弹两个确认框，第二次命中 0 行 → 误报「删除失败」，其实已经删掉了） */
const deleting = ref(false)

// 中止透析
const showAbort = ref(false)
const abortForm = reactive({ date: '', time: '', tags: [] as string[], reason: '' })

let loaded = false
let timer: ReturnType<typeof setTimeout> | null = null
/** 上一次已提示过的量程越界文案：同一个提示不重复弹，避免每次防抖保存都骚扰用户 */
let lastRangeTip: string | null = null
/** 不良反应整表替换在途（见 persistReactions：并发会互相覆盖，界面还会显示成已保存） */
let savingReactions = false

/**
 * 页面已卸载：队列里还没执行的任务不得再写库。
 * 离开详情页后，若一个更早的保存请求才返回，它不该再改页面状态、也不该排下一次保存。
 */
let unmounted = false
/**
 * 整行写**串行队列**（本轮修复「单人也被判成多人冲突」的核心，见 enqueueSessionWrite）。
 *
 * 详情页有三个整行写入口：400ms 防抖的 `persistSession`、标记完成/改为进行中的
 * `persistStatus`、中止的 `confirmAbort`。乐观锁版本号 `knownUpdatedAtIso` 只在写成功后
 * 才推进，所以两个请求同时在飞时带的是**同一个旧版本号**：后到数据库的那个必然命中 0 行，
 * 被云端判成 `ConflictError` —— 只有自己一个人用也会弹「这条记录已被其他人修改」。
 * 排队后每个任务轮到执行时才读版本号，天然用上前一次返回的新版本。
 */
let sessionWriteTail: Promise<unknown> = Promise.resolve()
/**
 * 写队列代次：每次 `load()`（含冲突后的「重新加载」）与卸载时 +1。
 * 排队中的旧任务随即作废 —— 用户已经选择放弃本页改动（或已离开页面），
 * 不能让它们过一会儿再把旧内容写回云端。
 */
let sessionWriteEpoch = 0
/** 正在展示「重新加载 / 覆盖保存」的冲突框：并发的普通保存先等它处理完，避免弹多个框 */
let conflictResolution: Promise<void> | null = null

/** 一次整行写失败的原因（决定弹什么提示、要不要让用户选） */
type SaveFailure = 'conflict' | 'notfound' | 'permission' | 'failed' | 'invalid'
/**
 * 整行写结果。
 *
 * `stale: true` = 任务轮到执行时，页面已经重新加载过或已卸载：**什么都没写**，
 * 调用方不得提示「已保存/已完成」（否则用户会以为数据已落库）。它不能算失败，
 * 因为那是用户主动放弃本页修改后的预期行为。
 */
type SaveResult = { ok: true; stale?: boolean } | { ok: false; failure: SaveFailure }

/** 首次加载（本机还没有缓存）时的骨架占位 */
const loading = ref(true)
/** 加载失败（不处理的话会永远停在骨架上，用户干等） */
const loadFailed = ref(false)

// 被踢下线 / 令牌失效：仓储会切回本地仓储 —— 此时写操作会静默落到本机 IndexedDB
// （重新登录后看不到），读也变成空。必须提示并回登录页
useSessionExpiryRedirect()

onMounted(async () => {
  // 只读角色（医生 / 只读成员）的写操作会被 RLS 静默拒绝，界面必须提前隐藏写入口（H4）。
  // 本地模式或未登录时 refreshCurrentRole 自己会 return，不会多发请求。
  void refreshCurrentRole()
  await load()
})

async function load(opts: { fresh?: boolean } = {}) {
  // 重新加载会整体替换页面状态（含冲突后用户选「重新加载」）：作废排队中的旧写入，
  // 避免它们过一会儿又把用户已经放弃的内容写回云端。
  sessionWriteEpoch += 1
  try {
    const pid = currentPatientId.value
    // 并行拉取，避免 7 次网络往返串行叠加
    const [s, p, dw] = await Promise.all([
      repository.getSession(sessionId, opts),
      repository.getPatient(pid),
      repository.listDryWeights(pid),
    ])
    session.value = s ?? null
    if (!session.value) {
      router.replace('/')
      return
    }
    // 记录不属于「当前病人」＝ 用户切了病人后又用返回键回到了旧记录（历史栈不改）。
    // 此时若继续渲染，进行中的记录会按**另一个病人**的轮椅重量计算（评审实测过：
    // 记录属于 A、档案是 B，上机前实际算成 55 而不是 66.6）；更糟的是用户点「标记完成」
    // 会把 B 的重量写进 A 这条记录的冻结快照 —— 展示层的错变成库里的错。
    // 回首页是唯一安全的选择：那里永远按 currentPatientId 展示，不会错配。
    if (session.value.patientId && pid && session.value.patientId !== pid) {
      console.warn('[session] 记录不属于当前病人，已返回首页', {
        sessionPatientId: session.value.patientId,
        currentPatientId: pid,
      })
      showToast('这条记录属于其他病人，已返回首页')
      router.replace('/')
      return
    }
    patient.value = p ?? null
    dryWeights.value = dw
    await loadSub(opts)
    applySessionToForm(session.value)
    selectedReactions.value = reactions.value.map((r) => r.type)
    otherDetail.value = reactions.value.find((r) => r.type === 'other')?.detail ?? ''
    loaded = true
    markStateKnown()
  } catch (err) {
    console.error(err)
    loadFailed.value = true
  } finally {
    loading.value = false
  }
}

/** 重试加载：回到骨架态再拉一次 */
async function retryLoad() {
  loading.value = true
  loadFailed.value = false
  await load()
}

/** 把一条记录写进表单（首次打开与后台合并远端新值时共用） */
function applySessionToForm(s: DialysisSession) {
  form.date = s.date
  form.operator = s.operator ?? ''
  form.notes = s.notes ?? ''
  form.preWeight = s.preWeightMeasured != null ? String(s.preWeightMeasured) : ''
  form.postWeight = s.postWeightMeasured != null ? String(s.postWeightMeasured) : ''
  form.doctorUf = s.doctorUf != null ? String(s.doctorUf) : ''
}

/**
 * 「页面已知状态」快照（H2）
 *
 * 打开页面时记一份，之后只要用户没改动过表单与状态，就绝不回写：
 * 缓存可能是旧的（另一端 5 分钟前刚改了「下机后体重」并标记完成，本机渲染的仍是旧值），
 * 400ms 防抖一到就把 session 整行 upsert 回云端 → 把对方刚存的数据抹掉；
 * 记录若已被对方删除，这里还会顺手把它「复活」。
 */
function stateSnapshot(): string {
  const s = session.value
  return JSON.stringify([
    form,
    s ? { status: s.status, abortedAt: s.abortedAt, abortTags: s.abortTags, abortReason: s.abortReason } : null,
  ])
}
let knownSnapshot = ''
/** 已知状态的 updatedAt：只有真正更新的远端数据才允许合并进来，防止旧的后台刷新把刚保存的值顶回去 */
let knownUpdatedAt = 0
/**
 * **乐观锁版本号**：本页面读到的云端 `updated_at`（原始 ISO 字符串）。
 *
 * 多人可能同时编辑同一个病人的同一条记录。整行覆盖的写法下，「后点保存的人」会把
 * 「先保存的人」填的内容整段抹掉，而且双方都毫无察觉 —— 对透析记录来说这等于数据丢失。
 * 每次保存都把版本带上，云端只在它没变时才写入；变了就抛 ConflictError，由页面问用户
 * 是「重新加载」还是「覆盖保存」。
 */
let knownUpdatedAtIso: string | null = null

function markStateKnown() {
  knownSnapshot = stateSnapshot()
  knownUpdatedAt = session.value?.updatedAt ?? 0
  knownUpdatedAtIso = session.value?.updatedAtIso ?? null
}

async function loadSub(opts: { fresh?: boolean } = {}) {
  // 四个子表并行拉取
  const [bp, bg, bf, ar] = await Promise.all([
    repository.listBloodPressures(sessionId),
    repository.listBloodGlucoses(sessionId),
    repository.listBloodFlows(sessionId),
    repository.listAdverseReactions(sessionId, opts),
  ])
  bps.value = bp
  glucoses.value = bg
  flows.value = bf
  reactions.value = ar
  // 不良反应的**乐观锁**快照：整表替换的语义是「列表之外的全删」，
  // 保存前要拿这份 id 集合跟库里比对，否则会把另一位家属同时勾的那项删掉
  knownReactionIds = ar.map((r) => r.id)
}

/** 我读到的不良反应 id 集合（乐观锁用，见 persistReactions） */
let knownReactionIds: string[] = []

const effectiveDry = computed(() => getEffectiveDryWeight(dryWeights.value, form.date || todayStr()))

/**
 * 本次计算实际使用的轮椅及衣物重量 / 回水量。
 *
 * 进行中的记录**实时跟随**当前病人档案（用户改完档案立即生效，不用删记录重录）；
 * 已完成 / 已中止用记录里的快照（historical 不可变）。
 * 解析规则统一在 `utils/calc.ts` 的 `resolveEffectiveConfig`，首页 / 报告 / 趋势共用同一份实现。
 */
const effectiveConfig = computed(() => {
  if (!session.value) return null
  return resolveEffectiveConfig(session.value, patient.value)
})

const comp = computed(() => {
  if (!session.value) return null
  const cfg = effectiveConfig.value!
  return calcWeights(
    parseNum(form.preWeight),
    parseNum(form.postWeight),
    cfg.wheelchairWeight,
    cfg.rinseMl,
    effectiveDry.value,
  )
})

function sanitizeDecimal(raw: string): string {
  // 半角与全角（中文输入法）逗号都当小数点：只认半角时「70，5」会被剔成 705（10 倍误差）
  let v = raw.replace(/[,，]/g, '.').replace(/[^\d.]/g, '')
  const dot = v.indexOf('.')
  if (dot !== -1) v = v.slice(0, dot + 1) + v.slice(dot + 1).replace(/\./g, '')
  if (v.length > 8) v = v.slice(0, 8)
  return v
}
function onPreWeightInput(e: Event) {
  const el = e.target as HTMLInputElement
  const v = sanitizeDecimal(el.value)
  form.preWeight = v
  el.value = v
}
function onPostWeightInput(e: Event) {
  const el = e.target as HTMLInputElement
  const v = sanitizeDecimal(el.value)
  form.postWeight = v
  el.value = v
}
function onDoctorUfInput(e: Event) {
  const el = e.target as HTMLInputElement
  const v = sanitizeDecimal(el.value)
  form.doctorUf = v
  el.value = v
}

/**
 * 所有写操作的统一出口（H1）
 * 断网 / 401 / RLS 拦截时不能再静默丢数据 —— 用户以为存上了，其实什么都没写进去。
 * 返回 false 表示失败（已经 toast 过），调用方据此决定「弹窗不关」「不跳转」。
 */
async function tryWrite(fn: () => Promise<unknown>, tip = '保存失败，请检查网络后重试'): Promise<boolean> {
  try {
    await fn()
    return true
  } catch (err) {
    console.error(err)
    showToast(tip)
    return false
  }
}

/** 表单里数字的量程检查（M6）：返回第一条越界文案，全部合法返回 null */
function formRangeTip(): string | null {
  const pre = parseNum(form.preWeight)
  if (pre != null && !checkRange(pre, WEIGHT_MIN, WEIGHT_MAX)) return `上机前体重需在 ${WEIGHT_MIN}~${WEIGHT_MAX}kg 之间`
  const post = parseNum(form.postWeight)
  if (post != null && !checkRange(post, WEIGHT_MIN, WEIGHT_MAX)) return `下机后体重需在 ${WEIGHT_MIN}~${WEIGHT_MAX}kg 之间`
  // 医生设定脱水量同样要拦：它不参与自动计算，所以错了也不会被别的校验发现，
  // 却会原样出现在报告页给医生看
  const uf = parseNum(form.doctorUf)
  if (uf != null && !checkRange(uf, DOCTOR_UF_MIN, DOCTOR_UF_MAX))
    return `医生设定脱水量需在 ${DOCTOR_UF_MIN}~${DOCTOR_UF_MAX}ml 之间`
  return null
}

/** 表单里的字段同步进记录对象（乐观锁是整行覆盖：漏同步就会丢字段） */
function syncFormInto(s: DialysisSession) {
  s.date = form.date || todayStr()
  s.operator = form.operator.trim() || null
  s.notes = form.notes.trim() || null
  s.preWeightMeasured = parseNum(form.preWeight)
  s.postWeightMeasured = parseNum(form.postWeight)
  s.doctorUf = parseNum(form.doctorUf)
}

/** 记录里「会写给云端」的字段快照：用来识别「请求超时但服务端其实已经落库」 */
function writtenContent(s: DialysisSession): string {
  return JSON.stringify([
    s.date,
    s.preWeightMeasured,
    s.postWeightMeasured,
    s.doctorUf,
    s.notes,
    s.status,
    s.abortedAt,
    s.abortTags,
    s.abortReason,
    s.wheelchairWeightUsed,
    s.rinseBackVolumeUsed,
  ])
}

/** 排一次自动保存（连续改动会合并；页面卸载/未加载完不排） */
function schedulePersist(delay = 400) {
  if (unmounted || !loaded) return
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    void persistSession()
  }, delay)
}

/**
 * 详情页所有整行写的**唯一入口**：严格按入队顺序串行执行。
 * 前一个任务失败不影响后续任务（`then(task, task)`）。
 */
function enqueueSessionWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = sessionWriteTail.then(task, task)
  sessionWriteTail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/**
 * 网络类失败的**结果确认**：15 秒超时 / 连接中断时，请求可能已经到达服务端并落库
 * （PATCH 不重试，客户端只看得到「失败」）。此时本地版本号还停在旧值，下一次保存会带着
 * 过期版本号撞 0 行 —— 变成「莫名其妙被其他人修改」。
 *
 * 只有同时满足两个条件才敢认定为「上次写其实成功了」：
 * ① 云端版本确实前进（排除请求根本没到）；
 * ② 云端内容与**本次发送出去的内容**完全一致（排除别人改成了别的内容）。
 *
 * ⚠️ 必须比对 `sentContent`（发请求那一刻的快照），不能比对 `session.value`：
 * 保存期间用户可能点了「标记完成 / 中止」，乐观 UI 会立刻改掉当前对象的 status，
 * 拿它去比会把「我们自己的写入」误判成「别人改的」，下次保存又变成假冲突。
 */
async function adoptRemoteWriteIfMine(
  expected: string | null,
  sentSnapshot: string,
  sentContent: string,
): Promise<boolean> {
  if (!expected) return false
  let latest: DialysisSession | undefined
  try {
    // 封顶 3 秒：确认本身不该把「保存失败」的等待再拖长一个完整超时
    latest = await withTimeout(repository.getSession(sessionId, { fresh: true }), 3000, undefined)
  } catch (err) {
    console.error(err)
    return false
  }
  const s = session.value
  if (!latest || !s) return false
  if (!latest.updatedAtIso || latest.updatedAtIso === expected) return false
  if (writtenContent(latest) !== sentContent) return false
  // 云端就是本页上一次请求写进去的内容 → 采纳它的版本，不再让用户看到「已被其他人修改」
  s.updatedAtIso = latest.updatedAtIso
  s.updatedAt = latest.updatedAt
  knownUpdatedAtIso = latest.updatedAtIso
  knownUpdatedAt = latest.updatedAt
  knownSnapshot = sentSnapshot
  return true
}

/**
 * 所有整行写的统一收口：带版本 → 成功回写版本/快照 → 失败分类（含结果未知的自愈）。
 *
 * @param sentSnapshot 发请求那一刻的「表单 + 状态」快照（用于成功后精确标记已保存）
 * @param sentContent  发请求那一刻真正写给云端的业务字段（用于失败自愈时比对云端内容）
 */
async function saveRow(override: boolean, sentSnapshot: string, sentContent: string): Promise<SaveResult> {
  const s = session.value
  if (!s) return { ok: true, stale: true }
  const expected = override ? null : knownUpdatedAtIso
  s.updatedAt = Date.now()
  try {
    const iso = await repository.saveSession(s, expected)
    if (iso) s.updatedAtIso = iso
    knownUpdatedAtIso = iso ?? knownUpdatedAtIso
    knownUpdatedAt = s.updatedAt
    // ⚠️ 只把「这次真正写出去的那份表单」标成已保存（sentSnapshot），
    // 不能拿 await 之后的当前表单来标：否则保存期间用户又输入的内容会被误认为已保存，
    // 下一次防抖保存直接短路 —— 静默丢数据。
    knownSnapshot = sentSnapshot
    return { ok: true }
  } catch (err) {
    console.error(err)
    if (isConflictError(err)) return { ok: false, failure: 'conflict' }
    if (isNotFoundError(err)) return { ok: false, failure: 'notfound' }
    if (isPermissionError(err)) return { ok: false, failure: 'permission' }
    // 网络类失败：先读回确认是不是「其实已经写进去了」
    if (await adoptRemoteWriteIfMine(expected, sentSnapshot, sentContent)) return { ok: true }
    return { ok: false, failure: 'failed' }
  }
}

watch(form, () => {
  if (!loaded) return
  schedulePersist()
})

// 后台缓存刷新写回新数据后会自增 cacheVersion，未改动过页面时把远端新值合并进来（H2 的加强部分）
watch(cacheVersion, () => {
  void mergeRemoteIfUntouched()
})

/**
 * 后台刷新后合并远端新值（H2）
 *
 * 只在「用户完全没改动过」时合并；一旦用户动过表单或状态就整体跳过，
 * 绝不覆盖正在输入的内容（AGENTS.md 约定）。
 * 代价：用户正在输入时不会自动看到另一端的修改 —— 这是刻意的取舍。
 */
async function mergeRemoteIfUntouched() {
  if (!loaded || !session.value) return
  if (stateSnapshot() !== knownSnapshot) return
  try {
    // 需求①：进行中的记录按「当前档案」计算，所以另一端改了轮椅及衣物重量 / 回水量时，
    // 本页也必须跟着更新 —— 否则 A 手机改完、B 手机开着详情页看到的还是旧的实际体重。
    // ⚠️ 只更新 `patient` 这个 ref，绝不碰表单：用户可能正在输入（AGENTS.md 明确禁止覆盖输入）。
    //
    // 已完成 / 已中止的记录用快照计算，档案怎么变都不影响 → **不必**多发这次请求
    // （详情页会被 cacheVersion 反复唤醒，白打一趟网络往返在弱网下是实打实的负担）。
    const needPatient = session.value.status === 'ongoing'
    const [s, p] = await Promise.all([
      repository.getSession(sessionId), // 命中后台刚写回的新缓存，不用再等一次网络
      needPatient ? repository.getPatient(currentPatientId.value) : Promise.resolve(undefined),
    ])
    if (!s) return // 另一端删掉了这条：这里不复活它，也不打断用户
    if (stateSnapshot() !== knownSnapshot) return
    // ⚠️ 上面那次「用户动过没有」的检查是在 await **之前**做的 —— 等网络这段时间用户完全可能
    // 已经开始输入，回来后无条件回填就会把他刚敲的数字顶掉（AGENTS 明确禁止）。
    // 所以合并前再确认一次。
    //
    // ⚠️ `patient.value = p` 也放在这次复查**之后**：它虽然不碰表单，但会改变页面上
    // 「上机前实际 / 计划脱水」等派生数字 —— 用户正在输入时数字突然跳变同样是惊吓。
    if (stateSnapshot() !== knownSnapshot) return
    // 档案更新与「记录版本号」是**两件独立的事**（中级-2，第三轮独立评审）：
    // 另一端只改了轮椅及衣物重量、没动这条记录时，`s.updatedAt` 不变 ——
    // 若把 `patient.value = p` 塞在版本号检查之后，本页就永远看不到新档案，
    // 需求①的「实时跟随」在这条最常见路径上直接失效。
    // 所以：用户没动过就先更新档案，记录本身再按版本号决定是否回填。
    if (p) patient.value = p
    if (s.updatedAt <= knownUpdatedAt) return // 旧的后台刷新结果，不允许把刚保存的值顶回去
    session.value = s
    applySessionToForm(s)
    markStateKnown()
  } catch (err) {
    // 后台合并失败不打扰用户：页面上显示的是他自己刚确认过的数据
    console.error(err)
  }
}

/**
 * 保存表单到当前记录
 * - 被 setTimeout 裸调用，内部必须自己兜住异常（H1），否则失败 = unhandled rejection + 静默丢数据；
 * - 用户没改动过就直接返回（H2），不做无谓的整行回写；
 * - 带**乐观锁版本号**：多人同时编辑时不会静默覆盖对方的改动；
 * - **串行执行**：与标记完成 / 中止共用 `enqueueSessionWrite`，版本号在任务真正执行时才读，
 *   不会出现「两个请求带同一个旧版本号、后到的被云端判成冲突」。
 *
 * `force` = true 时忽略「没改动过」的短路（用户已经选了「覆盖保存」，要用最新版本重试一次）。
 * `override` = true 时不带版本条件写入 —— 用户已明确选择「用我的内容盖掉对方的」。
 * `forLeave` = true 表示正在离开页面：**冲突时不弹选择框**（那时组件即将卸载，
 *   弹出来用户选什么都无效），改为返回 false 让路由钩子拦住这次离开。
 *
 * @returns 是否已经处理妥当（保存成功 / 无需保存 / 冲突已由用户处理完）。
 *   `false` 只会在 `forLeave` 且发生冲突时出现，或保存失败时出现。
 */
async function persistSession(opts: { force?: boolean; override?: boolean; forLeave?: boolean } = {}): Promise<boolean> {
  if (!session.value || !loaded) return true
  if (!opts.force && stateSnapshot() === knownSnapshot) return true
  // 用户正在「重新加载 / 覆盖保存」的冲突框里：普通保存先等它处理完再继续。
  // 覆盖保存自己走 override，不能等它（否则会等自己 → 死锁）。
  if (!opts.override && conflictResolution) {
    await conflictResolution
    if (!session.value) return true
    if (!opts.force && stateSnapshot() === knownSnapshot) return true
  }
  const epoch = sessionWriteEpoch
  const result = await enqueueSessionWrite(async (): Promise<SaveResult> => {
    if (epoch !== sessionWriteEpoch || unmounted || !loaded) return { ok: true, stale: true }
    // 排队期间前一个保存可能已经把当前内容写完了：别再发一次
    if (!opts.force && stateSnapshot() === knownSnapshot) return { ok: true }
    const rangeTip = formRangeTip()
    if (rangeTip) {
      // 越界不写库；同一句提示只弹一次，别让每次防抖保存都骚扰用户。
      // ⚠️ 但「离开页面」时**必须每次都提示**：否则第二次点返回会被直接拦下、一个提示都没有，
      // 用户只会觉得 App 卡死了（数据确实没保存，但"点了没反应"本身是缺陷）。
      if (opts.forLeave || rangeTip !== lastRangeTip) {
        lastRangeTip = rangeTip
        showToast(`${rangeTip}（未保存）`)
      }
      return { ok: false, failure: 'invalid' }
    }
    lastRangeTip = null
    const s = session.value
    if (!s) return { ok: true, stale: true }
    // 执行时才把最新表单同步进记录：排队等待期间用户完全可能又改了输入
    syncFormInto(s)
    const sentSnapshot = stateSnapshot()
    const sentContent = writtenContent(s)
    // override：用户已经明确选了「覆盖保存」，这次就**不带版本条件**写入。
    // ⚠️ 别想着「先取回最新版本号再带条件写」——`getSession` 是缓存优先的，
    // 拿回来的往往还是旧版本，于是又冲突一次、再弹一次窗，用户点了覆盖却什么也没写进去
    // （实测踩到：界面显示 62.5，库里还是 62）。
    return saveRow(opts.override === true, sentSnapshot, sentContent)
  })
  if (result.ok) return true
  // 任务轮到执行时页面已重新加载（用户选了「重新加载」）或已卸载：这次结果已经没有意义，
  // 不弹冲突框、不弹「保存失败」，避免用户刚点完重新加载又被告知冲突。
  const stale = unmounted || epoch !== sessionWriteEpoch
  if (result.failure === 'invalid') return false
  if (result.failure === 'conflict') {
    // 正在离开页面：不能弹选择框（组件马上卸载，用户选什么都无效），让路由钩子拦住离开
    if (opts.forLeave) return false
    if (stale) return true
    await resolveSaveConflict()
    return true
  }
  if (stale) return true
  if (result.failure === 'notfound') {
    showToast('这条记录已被删除')
    router.replace('/')
    return true
  }
  // 没有写权限（被 RLS 拦）：与「冲突」必须区分开 —— 弹「覆盖保存」也没用，
  // 点了照样被拒，只会让用户以为自己填的东西「快存上了」而白填一遍。
  // ⚠️ 这里返回 **true（允许离开）**：权限问题是**永久性**的，重试多少次都不会成功，
  // 拦住离开只会把用户**卡死在详情页**（每次点返回都被弹回来）。提示一句就放行。
  if (result.failure === 'permission') {
    showToast('你没有修改这条记录的权限，请联系创建者')
    return true
  }
  showToast('保存失败，请检查网络后重试')
  return false
}

/**
 * 版本冲突：这条记录在云端已经有更新的版本。
 *
 * 修复「页内并发写」之后，剩下的冲突只可能来自**另一台设备 / 另一个页面 / 另一位家属**，
 * 或「上一次请求超时但服务端其实已落库、且读回确认也失败」的极少数情况。
 * 这里**不能**自作主张选一个 —— 两种做法都会让人丢数据：
 * 直接覆盖会抹掉对方刚填的内容，直接丢弃又会让本机用户白填一场。
 * 所以交给用户选，并把两个选项的后果与云端最后修改时间写清楚（便于判断是不是自己另一台设备）。
 */
async function resolveSaveConflict(): Promise<void> {
  // 同一时刻只允许一个冲突框：并发的保存先等这次处理完，避免叠两个框、用户的选择作用到哪次不可预期
  if (conflictResolution) return conflictResolution
  const run = (async () => {
    // 冲突时读一次云端（封顶 3 秒）：既用于提示里的「最后修改时间」，也让用户知道这不是本机缓存。
    // ⚠️ 不能用缓存：缓存里正是冲突前那份旧数据。读失败不影响弹框（只是少了这行提示）。
    let latest: DialysisSession | undefined
    try {
      latest = await withTimeout(repository.getSession(sessionId, { fresh: true }), 3000, undefined)
    } catch (err) {
      console.error(err)
    }
    const latestHint = latest
      ? `\n\n云端最后修改：${formatDateTimeCN(latest.updatedAt)}${latest.operator ? `（最后修改人：${latest.operator}）` : ''}`
      : ''
    try {
      await showConfirmDialog({
        title: '这条记录已被更新',
        message:
          '你编辑期间，这条记录在云端已经有了新的版本（可能是另一台设备、另一个页面、另一位家属保存的，' +
          '也可能是你本机上一次保存超时后其实已经写入）。' +
          `${latestHint}\n\n「重新加载」：放弃你刚才的修改，看最新保存的内容。\n「覆盖保存」：用你屏幕上的内容盖掉对方的。`,
        confirmButtonText: '重新加载',
        cancelButtonText: '覆盖保存',
        messageAlign: 'left',
      })
      // fresh：缓存里是冲突前那份数据，重新加载必须绕过它，否则用户以为对方没改过
      await load({ fresh: true })
    } catch {
      // 覆盖保存：用户已明确要用屏幕上的内容盖掉对方的 → 这次不带版本条件写
      await persistSession({ force: true, override: true })
    }
  })()
  conflictResolution = run
  try {
    await run
  } finally {
    conflictResolution = null
  }
}

onBeforeUnmount(() => {
  // 页面已卸载：作废排队中的旧任务，别再写库、也别再排下一次保存
  unmounted = true
  sessionWriteEpoch += 1
  if (timer) clearTimeout(timer)
})

// 离开详情页前先等待保存完成，避免列表读到旧状态。
// ⚠️ 必须能**拦住**这次离开：改动保存失败或版本冲突时，如果放任导航继续，
//   详情页组件会被卸载，而此时弹出来的「重新加载 / 覆盖保存」就没有任何意义了 ——
//   用户选什么都作用不到已卸载的组件上，这次填写直接丢失。
//   `forLeave: true` 让 persistSession 在冲突时不弹框、只返回 false，由这里拦住并提示。
onBeforeRouteLeave(async () => {
  let ok = false
  try {
    ok = await persistSession({ forLeave: true })
  } catch (err) {
    // persistSession 自己已经兜了一层，这里是保险：漏出来的异常也必须让用户看见，
    // 否则「填了下机后体重 → 点返回」会静默丢数据
    console.error(err)
    showToast('保存失败，请检查网络后重试')
    return false
  }
  if (ok) return true

  // 没能保存：**不能一律拦住**。网络一直不通、或冲突后用户就是想放弃修改离开时，
  // 一味 `return false` 会把人**永久卡在详情页**（每次点返回都被弹回来，除了杀 App 没别的出路）。
  // 也不能静默放行 —— 那会丢掉用户刚填的数据。
  // 所以交给用户决定，并把「会丢什么」写清楚。
  try {
    await showConfirmDialog({
      title: '还有修改没保存',
      message:
        '这次修改没能保存（可能网络不通，或这条记录已被其他人改过）。\n\n现在离开会**丢失本次修改**。',
      confirmButtonText: '仍要离开',
      cancelButtonText: '留下重试',
      messageAlign: 'left',
    })
    return true // 用户明确选择放弃本次修改
  } catch {
    return false // 留着，可以重试
  }
})

const abortSummary = computed(() => abortText(session.value?.abortTags, session.value?.abortReason))

/**
 * 状态字段快照：写失败时回滚，页面不能显示云端并不存在的状态。
 *
 * ⚠️ 必须连**快照字段**（wheelchairWeightUsed / rinseBackVolumeUsed）一起回滚：
 * 标记完成 / 中止时会把当前档案的轮椅及衣物重量 / 回水量固化进去（见 persistStatus），
 * 若那次写库失败却不回滚，页面就会显示「按新重量算出来的体重 + 状态还是进行中」，
 * 而库里两样都没变 —— 用户下次再点「标记完成」，就会拿这个错误的快照覆盖掉正确的。
 */
function statusSnapshot(s: DialysisSession) {
  return {
    status: s.status,
    updatedAt: s.updatedAt,
    abortedAt: s.abortedAt,
    abortTags: s.abortTags,
    abortReason: s.abortReason,
    wheelchairWeightUsed: s.wheelchairWeightUsed,
    rinseBackVolumeUsed: s.rinseBackVolumeUsed,
  }
}

/**
 * 把一次状态变更的意图应用到记录上（在队列任务里要重新应用一次：
 * 排队期间 `session.value` 可能被后台合并 / 重新加载替换成另一个对象）。
 */
function applyStatusIntent(s: DialysisSession, status: DialysisSession['status'], fromStatus: DialysisSession['status']) {
  // M5：切回「进行中」时一并清空中止信息。否则脏数据留在库里，
  // 下次真中止时 openAbort 会无条件回填上一次的中止时间。
  if (status === 'ongoing') {
    s.abortedAt = null
    s.abortTags = []
    s.abortReason = null
  } else if (fromStatus === 'ongoing') {
    // 需求①：进行中的记录一直是「实时跟随当前档案」的，**首次**退出进行中（完成 / 中止）
    // 的这一刻要把当前档案值固化进快照 —— 那之后 resolveEffectiveConfig 就改走快照，
    // 历史数字从此固定（给医生看过的报告不会再变）。
    //
    // ⚠️ 只有「原本就是进行中」才固化：给已完成的记录补录信息时再固化一次，
    // 就会用今天的档案值改写 2 个月前那次透析的历史数字（违反「历史报告数字不可变」）。
    snapshotConfigInto(s, patient.value)
  }
  s.status = status
}

/** 状态类写入失败时回滚状态字段（**不动表单**：用户输入的内容要保留，可以重试） */
function rollbackStatusFields(target: DialysisSession, prev: ReturnType<typeof statusSnapshot>) {
  target.status = prev.status
  target.abortedAt = prev.abortedAt
  target.abortTags = [...prev.abortTags]
  target.abortReason = prev.abortReason
  target.wheelchairWeightUsed = prev.wheelchairWeightUsed
  target.rinseBackVolumeUsed = prev.rinseBackVolumeUsed
  target.updatedAt = prev.updatedAt
}

async function persistStatus(status: DialysisSession['status'], tip: string) {
  if (!session.value) return
  if (statusBusy.value) return // M2：连点两次会把状态又翻回去
  const s = session.value
  const prev = statusSnapshot(s)
  statusBusy.value = true
  // 乐观 UI：先把状态改掉（按钮 loading 挡住重复点击）；真正写库在串行队列里执行
  applyStatusIntent(s, status, prev.status)
  const epoch = sessionWriteEpoch
  let result: SaveResult
  try {
    result = await enqueueSessionWrite(async (): Promise<SaveResult> => {
      if (epoch !== sessionWriteEpoch || unmounted || !loaded) return { ok: true, stale: true }
      const cur = session.value
      if (!cur) return { ok: true, stale: true }
      // 排队期间 session 可能被后台合并 / 重新加载替换：重新应用本次意图。
      // fromStatus 取「用户点击时的状态」：这样「进行中 → 完成」才会固化当时的档案快照，
      // 对已完成记录补录信息则不会重写冻结快照。
      applyStatusIntent(cur, status, prev.status)
      // ⚠️ 整行覆盖会带上最新表单，但**不能绕过 M6 量程校验**：
      // 否则「上机前体重填成 999 后立刻点标记完成」会把越界值静默写进云端
      // （旧实现状态写不带表单，这条通道不存在；本轮加了 syncFormInto 就必须一起补上校验）。
      const rangeTip = formRangeTip()
      if (rangeTip) {
        // ⚠️ 显式操作（点按钮）每次都提示原因：`lastRangeTip` 去重只用于防抖自动保存，
        // 否则用户第一次看到提示、第二次点「标记完成」就毫无反馈（像 App 卡死）。
        lastRangeTip = rangeTip
        showToast(`${rangeTip}（未保存）`)
        return { ok: false, failure: 'invalid' }
      }
      lastRangeTip = null
      // **关键**：把最新表单一起写进去。否则「填完下机后体重立刻点完成」会用记录里的旧体重
      // 整行覆盖，而成功后又会把当前表单标成已保存 —— 刚填的下机后体重静默丢失。
      syncFormInto(cur)
      // 前一个排队任务可能已经把同样的状态 + 表单写进去了：跳过重复请求
      if (stateSnapshot() === knownSnapshot) return { ok: true }
      const sentSnapshot = stateSnapshot()
      return saveRow(false, sentSnapshot, writtenContent(cur))
    })
  } catch (err) {
    console.error(err)
    result = { ok: false, failure: 'failed' }
  } finally {
    // 按钮 loading 绝不能永久卡住（saveRow 已捕获仓库异常，这里只是兜底）
    statusBusy.value = false
  }
  if (result.ok) {
    // stale：页面已重新加载/卸载，这次状态根本没写进去，不能谎报「已标记完成」
    if (!result.stale) {
      showToast(tip)
      return
    }
    // 任务作废（页面已重新加载/卸载）：没写库。若那次「重新加载」自己失败了
    // （session.value 仍是同一对象），必须回滚乐观 UI，页面不能停在云端并不存在的状态。
    if (session.value === s) rollbackStatusFields(s, prev)
    return
  }
  // 写失败：先回滚乐观 UI（含「任务作废后被作废」的兜底，见上）
  if (session.value === s) rollbackStatusFields(s, prev)
  if (unmounted) return
  // 任务执行时页面已被重新加载（用户选了「重新加载」）：以加载到的内容为准，不再打扰
  if (epoch !== sessionWriteEpoch) return
  if (result.failure === 'invalid') return // 量程提示已弹过，弹窗/按钮保持可重试
  if (result.failure === 'notfound') {
    showToast('这条记录已被删除')
    router.replace('/')
    return
  }
  if (result.failure === 'conflict') {
    // ⚠️ 这里**不能**走 resolveSaveConflict：它的「覆盖保存」最终调用 persistSession，
    // 而 persistSession 只写表单字段（日期/体重/备注…），**不含 status / 中止信息** ——
    // 用户点了「覆盖保存」会看到「已保存」，可这次的状态改动其实被丢掉了。
    // 状态类写入冲突后只能让用户重新加载、重新操作。
    showToast('这条记录已被修改，已为你重新加载，请重新操作')
    await load({ fresh: true })
    return
  }
  showToast('状态保存失败，请检查网络后重试')
}

async function toggleStatus() {
  if (!session.value) return
  if (session.value.status === 'completed') {
    await persistStatus('ongoing', '已改为进行中')
    return
  }
  const post = parseNum(form.postWeight)
  if (post == null) {
    await showConfirmDialog({
      title: '提示',
      message: '请先填写下机后体重，才能标记完成；若本次未完成，请用「中止透析」',
      showCancelButton: false,
      confirmButtonText: '知道了',
      confirmButtonColor: '#07c160',
      messageAlign: 'center',
    })
    return
  }
  // 量程越界的体重不会被保存，这时标记完成会让界面上的数与库里的数对不上
  if (!checkRange(post, WEIGHT_MIN, WEIGHT_MAX)) {
    showToast(`下机后体重需在 ${WEIGHT_MIN}~${WEIGHT_MAX}kg 之间，请先修正`)
    return
  }
  await persistStatus('completed', '已标记完成')
}

/**
 * 改为进行中。
 *
 * ⚠️ 已中止的记录这样做会**永久清空**中止时间与原因（`persistStatus` 里
 * `status === 'ongoing'` 就清空那几个字段并写库）。家属特意补录的中止原因
 * 一旦被误触清掉就找不回来了，所以这种情况下必须先确认。
 */
async function resumeSession() {
  const s = session.value
  if (s && s.status === 'aborted' && (s.abortedAt || s.abortReason || (s.abortTags?.length ?? 0) > 0)) {
    try {
      await showConfirmDialog({
        title: '改为进行中',
        message: '这条记录已标记中止。改为「进行中」会清空已记录的中止时间与原因，且无法恢复。确认继续？',
        confirmButtonText: '清空并继续',
      })
    } catch {
      return // 用户取消：保持中止状态不动
    }
  }
  await persistStatus('ongoing', '已改为进行中')
}

/** 打开中止弹窗：已有中止记录时回填；历史记录默认取该次透析日期的当前时刻，便于补录 */
function openAbort() {
  if (!session.value) return
  const now = Date.now()
  const fallback =
    session.value.date && session.value.date !== todayStr() ? combineDateTime(session.value.date, formatTime(now)) : now
  const ts = session.value.abortedAt ?? fallback
  abortForm.date = dateStr(ts)
  abortForm.time = formatTime(ts)
  abortForm.tags = [...(session.value.abortTags ?? [])]
  abortForm.reason = session.value.abortReason ?? ''
  showAbort.value = true
}

function toggleAbortTag(key: string) {
  const i = abortForm.tags.indexOf(key)
  if (i >= 0) abortForm.tags.splice(i, 1)
  else abortForm.tags.push(key)
}

/** 一次「中止」的意图：中止时间/原因/标签，以及是否属于「进行中 → 中止」的状态转换 */
interface AbortIntent {
  abortedAt: number
  abortTags: string[]
  abortReason: string | null
  fromStatus: DialysisSession['status']
}

/** 把中止意图应用到记录上（排队任务里要重新应用：session 可能已被替换） */
function applyAbortIntent(s: DialysisSession, intent: AbortIntent) {
  s.abortedAt = intent.abortedAt
  s.abortTags = [...intent.abortTags]
  s.abortReason = intent.abortReason
  // ⚠️ 只在「原本是进行中」时固化快照（同 persistStatus 的理由）：
  // 已中止的记录有「补充中止原因 / 修改中止信息」入口，那条路径是**编辑**不是状态转换，
  // 再固化一次就会用今天的档案值改写 2 个月前那次透析的历史数字。
  if (intent.fromStatus === 'ongoing') snapshotConfigInto(s, patient.value)
  s.status = 'aborted'
}

async function confirmAbort() {
  if (!session.value || statusBusy.value) return
  const s = session.value
  const prev = statusSnapshot(s)
  const intent: AbortIntent = {
    abortedAt: combineDateTime(abortForm.date, abortForm.time),
    abortTags: [...abortForm.tags],
    abortReason: abortForm.reason.trim() || null,
    fromStatus: prev.status,
  }
  statusBusy.value = true
  // 乐观 UI：先把中止信息反映到页面（按钮 loading 挡住重复点击）；真正写库在串行队列里执行
  applyAbortIntent(s, intent)
  const epoch = sessionWriteEpoch
  let result: SaveResult
  try {
    result = await enqueueSessionWrite(async (): Promise<SaveResult> => {
      if (epoch !== sessionWriteEpoch || unmounted || !loaded) return { ok: true, stale: true }
      const cur = session.value
      if (!cur) return { ok: true, stale: true }
      applyAbortIntent(cur, intent)
      // 同 persistStatus：中止也是一次整行覆盖、也要带表单，所以同样要过量程校验
      const rangeTip = formRangeTip()
      if (rangeTip) {
        lastRangeTip = rangeTip
        showToast(`${rangeTip}（未保存）`)
        return { ok: false, failure: 'invalid' }
      }
      lastRangeTip = null
      // 同 persistStatus：中止也是一次整行覆盖，必须把刚填的表单字段一起写进去
      syncFormInto(cur)
      if (stateSnapshot() === knownSnapshot) return { ok: true }
      const sentSnapshot = stateSnapshot()
      // ⚠️ 这也是一次**整行覆盖**（状态 + 中止信息），必须带乐观锁版本号：
      // 不带的话，另一位家属刚改的体重会被这次保存整段抹掉。
      // 也不能用 tryWrite —— 它会把 ConflictError 一起吞成 false，分不出冲突与网络失败。
      return saveRow(false, sentSnapshot, writtenContent(cur))
    })
  } catch (err) {
    console.error(err)
    result = { ok: false, failure: 'failed' }
  } finally {
    statusBusy.value = false
  }
  if (result.ok) {
    // stale：页面已重新加载/卸载，这次中止根本没写进去，不能谎报「已标记中止」
    if (!result.stale) {
      showAbort.value = false
      showToast('已标记中止')
      return
    }
    // 任务作废：若「重新加载」自己失败（仍是同一对象）→ 回滚并保留弹窗；
    // 若已加载到新数据 → 关掉弹窗（旧的中止表单叠在新数据上没有意义）
    if (session.value === s) rollbackStatusFields(s, prev)
    else showAbort.value = false
    return
  }
  if (unmounted) return
  // 任务执行时页面已被重新加载（用户选了「重新加载」）：
  // 加载成功时 `session.value` 已换新，弹窗应关掉（旧的中止表单叠在新数据上没有意义）；
  // 若那次「重新加载」自己失败了（仍是同一个对象），回滚乐观 UI、弹窗保持打开可重试。
  if (epoch !== sessionWriteEpoch) {
    if (session.value === s) rollbackStatusFields(s, prev)
    else showAbort.value = false
    return
  }
  // 弹窗不关：用户填的内容还在，可以重试
  if (session.value === s) rollbackStatusFields(s, prev)
  if (result.failure === 'invalid') return // 量程提示已弹过，弹窗保持打开可重试
  if (result.failure === 'notfound') {
    showToast('这条记录已被删除')
    router.replace('/')
    return
  }
  // 不做「覆盖保存」：覆盖走的是 persistSession，它只写表单字段，
  // 会把这次的状态改动丢掉却提示成功 —— 那是在骗用户
  showToast(result.failure === 'conflict' ? '这条记录已被修改，请重新打开后再试' : '保存失败，请检查网络后重试')
}

function openBp() {
  editingBpId.value = null
  bpForm.time = formatTime(Date.now())
  bpForm.systolic = ''
  bpForm.diastolic = ''
  bpForm.pulse = ''
  showBp.value = true
}
function editBp(bp: BloodPressure) {
  editingBpId.value = bp.id
  bpForm.time = formatTime(bp.measuredAt)
  bpForm.systolic = String(bp.systolic)
  bpForm.diastolic = String(bp.diastolic)
  // 老记录没有心率：回填空串（而不是 'null' / 'undefined'）
  bpForm.pulse = bp.pulse != null ? String(bp.pulse) : ''
  showBp.value = true
}
async function saveBp() {
  if (saving.value) return // M1：连点两次会写出两条重复记录
  const s = parseNum(bpForm.systolic)
  const d = parseNum(bpForm.diastolic)
  if (s == null || d == null) {
    showToast('请填写高压和低压')
    return
  }
  const sys = Math.round(s)
  const dia = Math.round(d)
  // M6：量程越界不写库
  if (!checkRange(sys, BP_SYSTOLIC_MIN, BP_SYSTOLIC_MAX) || !checkRange(dia, BP_DIASTOLIC_MIN, BP_DIASTOLIC_MAX)) {
    showToast(
      `血压应在 ${BP_SYSTOLIC_MIN}~${BP_SYSTOLIC_MAX}/${BP_DIASTOLIC_MIN}~${BP_DIASTOLIC_MAX} mmHg 之间，请检查输入`,
    )
    return
  }
  // 心率选填：不填就是 null（不是 0）。填了才校验量程 ——
  // 空串解析成 null，解析不出数字也当「没填」，不会因为手滑多打一个字就整条血压存不进去。
  const pulseRaw = parseNum(bpForm.pulse)
  const pulse = pulseRaw != null ? Math.round(pulseRaw) : null
  if (pulse != null && !checkRange(pulse, PULSE_MIN, PULSE_MAX)) {
    showToast(`心率应在 ${PULSE_MIN}~${PULSE_MAX} bpm 之间，请检查输入`)
    return
  }
  // id 在 await 之前定下来：即使守卫失效也不会生成第二个 id
  const id = editingBpId.value ?? uuid()
  saving.value = true
  try {
    const ok = await tryWrite(() =>
      repository.saveBloodPressure({
        id,
        sessionId,
        measuredAt: combineDateTime(form.date, bpForm.time),
        systolic: sys,
        diastolic: dia,
        pulse,
        note: null,
      }),
    )
    if (!ok) return // 失败时弹窗不关，用户可以直接重试
    showBp.value = false
    editingBpId.value = null
    await loadSub()
    showToast(`已保存：血压 ${sys}/${dia}${pulse != null ? `，心率 ${pulse}` : ''} ${assessBp(sys, dia).text}`)
  } finally {
    saving.value = false
  }
}
async function removeBp(bp: BloodPressure) {
  try {
    await showConfirmDialog({
      title: '删除',
      // M8：说清删的是哪一条，避免同一次透析里的几条记录看起来一模一样
      message: `删除 ${formatTime(bp.measuredAt)} 的血压（${bp.systolic}/${bp.diastolic}）？`,
    })
  } catch {
    return
  }
  if (!(await tryWrite(() => repository.deleteBloodPressure(bp.id), '删除失败，请检查网络后重试'))) return
  await loadSub()
  showToast('已删除')
}

function openGlu() {
  editingGluId.value = null
  gluForm.time = formatTime(Date.now())
  gluForm.value = ''
  showGlu.value = true
}
function editGlu(g: BloodGlucose) {
  editingGluId.value = g.id
  gluForm.time = formatTime(g.measuredAt)
  gluForm.value = String(g.value)
  showGlu.value = true
}
async function saveGlu() {
  if (saving.value) return // M1
  const v = parseNum(gluForm.value)
  if (v == null) {
    showToast('请填写血糖值')
    return
  }
  if (!checkRange(v, GLUCOSE_MIN, GLUCOSE_MAX)) {
    showToast(`血糖应在 ${GLUCOSE_MIN}~${GLUCOSE_MAX} mmol/L 之间，请检查输入`)
    return
  }
  const id = editingGluId.value ?? uuid()
  saving.value = true
  try {
    const ok = await tryWrite(() =>
      repository.saveBloodGlucose({
        id,
        sessionId,
        measuredAt: combineDateTime(form.date, gluForm.time),
        value: v,
        note: null,
      }),
    )
    if (!ok) return
    showGlu.value = false
    editingGluId.value = null
    await loadSub()
    showToast(`已保存：血糖 ${fmt(v)} mmol/L ${assessGlucose(v).text}`)
  } finally {
    saving.value = false
  }
}
async function removeGlu(g: BloodGlucose) {
  try {
    await showConfirmDialog({
      title: '删除',
      message: `删除 ${formatTime(g.measuredAt)} 的血糖（${fmt(g.value)} mmol/L）？`,
    })
  } catch {
    return
  }
  if (!(await tryWrite(() => repository.deleteBloodGlucose(g.id), '删除失败，请检查网络后重试'))) return
  await loadSub()
  showToast('已删除')
}

function openFlow() {
  editingFlowId.value = null
  flowForm.time = formatTime(Date.now())
  flowForm.value = ''
  showFlow.value = true
}
function editFlow(f: BloodFlow) {
  editingFlowId.value = f.id
  flowForm.time = formatTime(f.measuredAt)
  flowForm.value = String(f.value)
  showFlow.value = true
}
async function saveFlow() {
  if (saving.value) return // M1
  const v = parseNum(flowForm.value)
  if (v == null) {
    showToast('请填写血流量')
    return
  }
  const val = Math.round(v)
  if (!checkRange(val, FLOW_MIN, FLOW_MAX)) {
    showToast(`血流量应在 ${FLOW_MIN}~${FLOW_MAX} ml/min 之间，请检查输入`)
    return
  }
  const id = editingFlowId.value ?? uuid()
  saving.value = true
  try {
    const ok = await tryWrite(() =>
      repository.saveBloodFlow({
        id,
        sessionId,
        measuredAt: combineDateTime(form.date, flowForm.time),
        value: val,
        note: null,
      }),
    )
    if (!ok) return
    showFlow.value = false
    editingFlowId.value = null
    await loadSub()
    showToast(`已保存：血流量 ${val} ml/min`)
  } finally {
    saving.value = false
  }
}
async function removeFlow(f: BloodFlow) {
  try {
    await showConfirmDialog({
      title: '删除',
      message: `删除 ${formatTime(f.measuredAt)} 的血流量（${f.value} ml/min）？`,
    })
  } catch {
    return
  }
  if (!(await tryWrite(() => repository.deleteBloodFlow(f.id), '删除失败，请检查网络后重试'))) return
  await loadSub()
  showToast('已删除')
}
async function toggleReaction(key: string) {
  if (isReadOnly.value) return // H4：只读成员看得到已有不良反应，但不能改
  if (savingReactions) return // 上一次整表替换还没落库：再点会并发两次「列表外全删」
  const before = [...selectedReactions.value]
  const i = selectedReactions.value.indexOf(key)
  if (i >= 0) selectedReactions.value.splice(i, 1)
  else selectedReactions.value.push(key)
  const ok = await persistReactions()
  // 写失败要把勾选还原：界面显示已勾选、云端却没有，家属会以为记上了
  if (!ok) selectedReactions.value = before
}

/**
 * 不良反应整表替换（H1）：必须 await + catch，原来连 await 都没有，失败完全无处可见。
 *
 * 用 `savingReactions` 串行化：`replaceAdverseReactions` 的语义是「列表之外的全删」，
 * 两次并发时后到的那次会按自己那份（可能少一个标签的）列表去删 ——
 * 结果是库里少一项、界面上却显示勾着。
 * 返回是否写入成功，供调用方回滚界面状态。
 */
async function persistReactions(): Promise<boolean> {
  if (!session.value) return true
  if (savingReactions) return false
  const list: AdverseReaction[] = selectedReactions.value
    .filter((k) => k !== 'other' || otherDetail.value.trim() !== '')
    .map((k) => ({
      id: uuid(),
      sessionId,
      type: k,
      detail: k === 'other' ? otherDetail.value.trim() : null,
      severity: null,
      recordedAt: Date.now(),
    }))
  savingReactions = true
  try {
    // 不用 tryWrite：它会把 ConflictError 一起吞成 false，这里需要分辨冲突与普通失败
    await repository.replaceAdverseReactions(sessionId, list, knownReactionIds)
    knownReactionIds = list.map((r) => r.id)
    return true
  } catch (err) {
    console.error(err)
    // 「列表之外全删」的整表替换遇到并发：另一位家属也动过这份列表。
    // 这里**不提供**「覆盖」—— 覆盖会把他勾的那项当「已取消」删掉，
    // 直接重新加载、以合并后的库内容为准更安全。
    if (isConflictError(err)) {
      showToast('不良反应已被其他人修改，已为你重新加载')
      // 必须 fresh：缓存里存的正是冲突前那份列表，照常读缓存等于什么都没刷新
      await loadSub({ fresh: true })
      selectedReactions.value = reactions.value.map((r) => r.type)
      otherDetail.value = reactions.value.find((r) => r.type === 'other')?.detail ?? ''
      return false
    }
    showToast('不良反应保存失败，请检查网络后重试')
    return false
  } finally {
    savingReactions = false
  }
}

async function onOtherBlur() {
  if (isReadOnly.value) return
  await persistReactions()
}

async function removeSession() {
  if (deleting.value) return // 连点会弹两个确认框；第二次必然命中 0 行 → 误报「删除失败」
  try {
    await showConfirmDialog({
      title: '删除',
      // M8：写清是「哪一天」的整条记录，并补齐原先漏掉的「血流量」
      message: `删除 ${formatDateCN(session.value?.date ?? '') || '这条'} 的整条透析记录（含血压/血糖/血流量/不良反应）？`,
    })
  } catch {
    return
  }
  deleting.value = true
  try {
    if (!(await tryWrite(() => repository.deleteSession(sessionId), '删除失败，请检查网络后重试'))) return
    session.value = null
    router.replace('/')
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <div class="page">
    <van-nav-bar class="sticky-nav" title="透析记录" left-text="返回" left-arrow @click-left="router.back()">
      <template #right>
        <!-- 删除入口已移到页面底部危险区（L3）：与「报告」图标挨着只有 16px，单手操作时太容易误触 -->
        <van-icon name="description" size="20" color="#07c160" style="cursor: pointer" @click="router.push(`/report/${sessionId}`)" />
      </template>
    </van-nav-bar>

    <!-- 只读角色提示（H4）：写操作会被服务端静默拒绝（删 0 行也返回成功），必须提前说清楚 -->
    <div v-if="isReadOnly" class="readonly-banner">你是只读成员，仅可查看</div>

    <!-- 首次加载（本机还没有缓存）时显示骨架，避免白屏干等 -->
    <div v-if="loading" class="card" style="margin-top: 12px">
      <van-skeleton title :row="6" />
    </div>

    <!-- 加载失败：给出错误态与「重试」，不要永远停在骨架或空白页 -->
    <div v-else-if="loadFailed" class="card load-error">
      <div class="load-error-text">加载失败，请检查网络后重试</div>
      <van-button type="primary" round size="small" @click="retryLoad">重试</van-button>
    </div>

    <template v-if="session">
      <!-- 基本信息 -->
      <div class="card">
        <div class="status-row">
          <div class="status-badge" :class="session.status">
            <span class="dot"></span>
            {{ SESSION_STATUS_LABEL[session.status] }}
          </div>
          <div v-if="!isReadOnly" class="status-actions">
            <template v-if="session.status === 'ongoing'">
              <van-button size="small" round type="success" icon="checked" :loading="statusBusy" @click="toggleStatus">
                标记完成
              </van-button>
              <van-button size="small" round type="danger" plain icon="close" :disabled="statusBusy" @click="openAbort">
                中止透析
              </van-button>
            </template>
            <template v-else-if="session.status === 'completed'">
              <van-button size="small" round type="default" icon="replay" :loading="statusBusy" @click="resumeSession">
                改为进行中
              </van-button>
              <van-button size="small" round type="danger" plain icon="close" :disabled="statusBusy" @click="openAbort">
                标记中止
              </van-button>
            </template>
            <van-button v-else size="small" round type="default" icon="replay" :loading="statusBusy" @click="resumeSession">
              改为进行中
            </van-button>
          </div>
        </div>

        <div v-if="session.status === 'aborted'" class="abort-box">
          <div class="row">
            <div class="abort-title">本次透析已中止</div>
            <van-button v-if="!isReadOnly" size="mini" round type="primary" plain @click="openAbort">
              {{ abortSummary ? '修改中止信息' : '补充中止原因' }}
            </van-button>
          </div>
          <div class="abort-line">
            <span class="abort-k">中止时间</span>
            <span class="num">{{ session.abortedAt ? formatDateTimeCN(session.abortedAt) : '未记录' }}</span>
          </div>
          <div class="abort-line">
            <span class="abort-k">中止原因</span>
            <span class="abort-v">{{ abortSummary || '未填写' }}</span>
          </div>
        </div>
        <van-field v-model="form.date" label="透析日期" type="date" :readonly="isReadOnly" />
        <van-field v-if="!isLoggedIn" v-model="form.operator" label="记录人" placeholder="谁记录的（可选）" />
      </div>

      <!-- 体重与脱水 -->
      <div class="card">
        <div class="card-title">体重与脱水</div>

        <div class="weight-fields">
          <div class="weight-field">
            <div class="weight-label">上机前称重（含轮椅及衣物）</div>
            <div class="weight-input-wrap">
              <input
                :value="form.preWeight"
                type="text"
                inputmode="decimal"
                placeholder="0.0"
                class="weight-input"
                :readonly="isReadOnly"
                @input="onPreWeightInput"
              />
              <span class="weight-unit">kg</span>
            </div>
          </div>
          <div class="weight-field">
            <div class="weight-label">下机后称重（含轮椅及衣物）</div>
            <div class="weight-input-wrap">
              <input
                :value="form.postWeight"
                type="text"
                inputmode="decimal"
                placeholder="0.0"
                class="weight-input"
                :readonly="isReadOnly"
                @input="onPostWeightInput"
              />
              <span class="weight-unit">kg</span>
            </div>
          </div>
          <div class="weight-field">
            <div class="weight-label">医生设定脱水量</div>
            <div class="weight-input-wrap">
              <input
                :value="form.doctorUf"
                type="text"
                inputmode="decimal"
                placeholder="0"
                class="weight-input"
                :readonly="isReadOnly"
                @input="onDoctorUfInput"
              />
              <span class="weight-unit">ml</span>
            </div>
          </div>
        </div>

        <div class="flow">
          <div class="flow-node">
            <div class="flow-label">上机前实际</div>
            <div class="flow-val">{{ fmt(comp?.preWeightActual) }}<small>kg</small></div>
          </div>
          <div class="flow-mid">
            <div class="flow-arrow">↓</div>
            <div v-if="comp?.actualUf != null" class="flow-diff">脱 {{ fmt(comp.actualUf) }}L</div>
          </div>
          <div class="flow-node">
            <div class="flow-label">下机后实际</div>
            <div class="flow-val">{{ fmt(comp?.postWeightActual) }}<small>kg</small></div>
          </div>
        </div>

        <div class="uf-grid">
          <div class="uf-item">
            <div class="uf-label">计划脱水量</div>
            <div class="uf-val">{{ fmt(comp?.planUf) }}<small>L</small></div>
          </div>
          <div class="uf-item">
            <div class="uf-label">实际脱水量</div>
            <div class="uf-val">{{ fmt(comp?.actualUf) }}<small>L</small></div>
          </div>
        </div>

        <div class="uf-meta">
          当日干体重 {{ fmt(comp?.effectiveDryWeight) }}kg · 回水 {{ comp?.rinseBackMl ?? '—' }}ml · 机器超滤 {{ fmt(comp?.machineUf) }}L
        </div>
        <!-- 需求①：进行中的记录按「当前档案」计算，必须把这个口径写在界面上。
             否则用户改了档案、看到这里的数变了，会以为历史上所有记录都被改掉了。 -->
        <div v-if="effectiveConfig?.fromPatientProfile" class="live-hint">
          进行中：按当前档案计算（轮椅及衣物 {{ fmt(effectiveConfig.wheelchairWeight) }}kg · 回水
          {{ effectiveConfig.rinseMl }}ml），标记完成或中止后固化为本次记录的值
        </div>
        <div v-else-if="session.status !== 'ongoing'" class="live-hint snapshot-hint">
          本条记录使用当时保存的轮椅及衣物 {{ fmt(effectiveConfig?.wheelchairWeight) }}kg · 回水
          {{ effectiveConfig?.rinseMl }}ml（不受之后修改档案影响）
        </div>
        <div v-if="session.status === 'aborted' && comp?.postWeightActual == null" class="abort-hint">
          本次透析中止且未记录下机后体重，补录称重后会自动算出实际脱水量
        </div>
      </div>

      <!-- 血压 -->
      <div class="card">
        <div class="row">
          <div class="card-title" style="margin: 0">血压 ({{ bps.length }})</div>
          <van-button v-if="!isReadOnly" size="small" type="primary" plain @click="openBp">＋ 记录</van-button>
        </div>
        <div v-if="!bps.length" class="muted" style="padding: 10px 0">暂无血压记录</div>
        <div v-for="bp in bps" :key="bp.id" class="row" style="padding: 8px 0; border-top: 1px solid #f2f3f5">
          <div class="row" style="gap: 10px">
            <span class="muted">{{ formatTime(bp.measuredAt) }}</span>
            <span class="num">{{ bp.systolic }} / {{ bp.diastolic }} <span class="muted">mmHg</span></span>
            <!-- 心率：选填，老记录没有就不显示，不要显示成「心率 —」占位置 -->
            <span v-if="bp.pulse != null" class="num pulse-val">{{ bp.pulse }} <span class="muted">bpm</span></span>
            <van-tag :type="assessBp(bp.systolic, bp.diastolic).color">{{ assessBp(bp.systolic, bp.diastolic).text }}</van-tag>
          </div>
          <div v-if="!isReadOnly" class="row" style="gap: 10px">
            <van-icon name="edit" color="#1989fa" style="cursor: pointer" @click="editBp(bp)" />
            <van-icon name="delete-o" color="#ee0a24" style="cursor: pointer" @click="removeBp(bp)" />
          </div>
        </div>
      </div>

      <!-- 血糖 -->
      <div class="card">
        <div class="row">
          <div class="card-title" style="margin: 0">血糖 ({{ glucoses.length }})</div>
          <van-button v-if="!isReadOnly" size="small" type="primary" plain @click="openGlu">＋ 记录</van-button>
        </div>
        <div v-if="!glucoses.length" class="muted" style="padding: 10px 0">暂无血糖记录（每次透析 1 次）</div>
        <div v-for="g in glucoses" :key="g.id" class="row" style="padding: 8px 0; border-top: 1px solid #f2f3f5">
          <div class="row" style="gap: 10px">
            <span class="muted">{{ formatTime(g.measuredAt) }}</span>
            <span class="num">{{ fmt(g.value) }} <span class="muted">mmol/L</span></span>
            <van-tag :type="assessGlucose(g.value).color">{{ assessGlucose(g.value).text }}</van-tag>
          </div>
          <div v-if="!isReadOnly" class="row" style="gap: 10px">
            <van-icon name="edit" color="#1989fa" style="cursor: pointer" @click="editGlu(g)" />
            <van-icon name="delete-o" color="#ee0a24" style="cursor: pointer" @click="removeGlu(g)" />
          </div>
        </div>
      </div>

      <!-- 血流量 -->
      <div class="card">
        <div class="row">
          <div class="card-title" style="margin: 0">血流量 ({{ flows.length }})</div>
          <van-button v-if="!isReadOnly" size="small" type="primary" plain @click="openFlow">＋ 记录</van-button>
        </div>
        <div v-if="!flows.length" class="muted" style="padding: 10px 0">暂无血流量记录</div>
        <div v-for="f in flows" :key="f.id" class="row" style="padding: 8px 0; border-top: 1px solid #f2f3f5">
          <div class="row" style="gap: 10px">
            <span class="muted">{{ formatTime(f.measuredAt) }}</span>
            <span class="num">{{ f.value }} <span class="muted">ml/min</span></span>
          </div>
          <div v-if="!isReadOnly" class="row" style="gap: 10px">
            <van-icon name="edit" color="#1989fa" style="cursor: pointer" @click="editFlow(f)" />
            <van-icon name="delete-o" color="#ee0a24" style="cursor: pointer" @click="removeFlow(f)" />
          </div>
        </div>
      </div>

      <!-- 不良反应 -->
      <div class="card">
        <div class="card-title">不良反应</div>
        <div>
          <!-- 只读成员看得到已有不良反应，但标签不可勾选（H4）；真正的写库守卫在 toggleReaction 里 -->
          <span
            v-for="r in REACTION_TYPES"
            :key="r.key"
            class="chip"
            :class="{ active: selectedReactions.includes(r.key), 'chip-readonly': isReadOnly }"
            @click="toggleReaction(r.key)"
          >
            {{ r.label }}
          </span>
        </div>
        <div v-if="isReadOnly && otherDetail" class="readonly-other">其他：{{ otherDetail }}</div>
        <van-field
          v-else-if="!isReadOnly && selectedReactions.includes('other')"
          v-model="otherDetail"
          label="其他"
          type="textarea"
          :autosize="{ minHeight: 24 }"
          placeholder="请描述具体不良反应"
          @blur="onOtherBlur"
        />
        <van-field
          v-model="form.notes"
          label="备注"
          type="textarea"
          :autosize="{ minHeight: 24 }"
          placeholder="其他补充说明（可选）"
          :readonly="isReadOnly"
        />
      </div>

      <!-- 删除入口（L3）：放在页面底部危险区，与右上角「报告」图标拉开距离，避免单手误触 -->
      <div v-if="!isReadOnly" class="danger-zone">
        <van-button block plain type="danger" icon="delete-o" :loading="deleting" :disabled="deleting" @click="removeSession">删除本条记录</van-button>
      </div>

    </template>

    <!-- 血压弹窗 -->
    <van-popup v-model:show="showBp" round position="bottom">
      <div style="padding: 20px">
        <div class="card-title">{{ editingBpId ? '编辑血压' : '记录血压' }}</div>
        <van-field v-model="bpForm.time" label="测量时间" type="time" />
        <van-field v-model="bpForm.systolic" label="高压" placeholder="mmHg" type="number" />
        <van-field v-model="bpForm.diastolic" label="低压" placeholder="mmHg" type="number" />
        <!-- 心率选填（需求③）：不填也能保存，老记录编辑时留空即视为「未记录」 -->
        <van-field v-model="bpForm.pulse" label="心率" placeholder="bpm（可选）" type="number" />
        <!--
          ⚠️ 第十一轮（用户截图反馈）：原来用 margin: -4px 0 0 16px 的负上边距，
          把提示文字顶上去了 —— 它和 van-field 的下边框重叠，而且整段被「取消/保存」
          按钮切掉下半截。改成正常的下边距 + 额外留白，让提示完整可见。
        -->
        <div class="muted" style="margin: 2px 16px 4px; font-size: 12px; line-height: 1.5">
          心率选填，量程 {{ PULSE_MIN }}~{{ PULSE_MAX }} bpm；只记录数值，不做高低判定
        </div>
        <div style="display: flex; gap: 12px; margin-top: 16px">
          <van-button block :disabled="saving" @click="showBp = false">取消</van-button>
          <van-button block type="primary" :loading="saving" @click="saveBp">保存</van-button>
        </div>
      </div>
    </van-popup>

    <!-- 血糖弹窗 -->
    <van-popup v-model:show="showGlu" round position="bottom">
      <div style="padding: 20px">
        <div class="card-title">{{ editingGluId ? '编辑血糖' : '记录血糖' }}</div>
        <van-field v-model="gluForm.time" label="测量时间" type="time" />
        <van-field v-model="gluForm.value" label="血糖值" placeholder="mmol/L" type="number" />
        <div style="display: flex; gap: 12px; margin-top: 16px">
          <van-button block :disabled="saving" @click="showGlu = false">取消</van-button>
          <van-button block type="primary" :loading="saving" @click="saveGlu">保存</van-button>
        </div>
      </div>
    </van-popup>

    <!-- 血流量弹窗 -->
    <van-popup v-model:show="showFlow" round position="bottom">
      <div style="padding: 20px">
        <div class="card-title">{{ editingFlowId ? '编辑血流量' : '记录血流量' }}</div>
        <van-field v-model="flowForm.time" label="测量时间" type="time" />
        <van-field v-model="flowForm.value" label="血流量" placeholder="ml/min" type="number" />
        <div style="display: flex; gap: 12px; margin-top: 16px">
          <van-button block :disabled="saving" @click="showFlow = false">取消</van-button>
          <van-button block type="primary" :loading="saving" @click="saveFlow">保存</van-button>
        </div>
      </div>
    </van-popup>

    <!-- 中止弹窗 -->
    <van-popup v-model:show="showAbort" round position="bottom">
      <div style="padding: 20px">
        <div class="card-title">{{ session?.status === 'aborted' ? '修改中止信息' : '中止本次透析' }}</div>
        <div class="muted" style="margin: 0 0 10px">
          记录中止时间与原因，便于回顾本次未完成的原因（可留空；历史记录也可在此补录）
        </div>
        <van-field v-model="abortForm.date" label="中止日期" type="date" />
        <van-field v-model="abortForm.time" label="中止时间" type="time" />
        <div class="abort-field-label">常用原因（可多选）</div>
        <div>
          <span
            v-for="r in ABORT_REASONS"
            :key="r.key"
            class="chip"
            :class="{ active: abortForm.tags.includes(r.key) }"
            @click="toggleAbortTag(r.key)"
          >
            {{ r.label }}
          </span>
        </div>
        <van-field
          v-model="abortForm.reason"
          label="补充描述"
          type="textarea"
          rows="2"
          autosize
          placeholder="具体情况（可选）"
        />
        <div style="display: flex; gap: 12px; margin-top: 16px">
          <van-button block :disabled="statusBusy" @click="showAbort = false">取消</van-button>
          <van-button block type="danger" :loading="statusBusy" @click="confirmAbort">确认中止</van-button>
        </div>
      </div>
    </van-popup>
  </div>
</template>

<style scoped>
/* 只读角色提示条（H4） */
.readonly-banner {
  margin: 0 0 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: #fffbe8;
  color: #ed6a0c;
  font-size: 13px;
  text-align: center;
}
/* 加载失败态：与骨架互斥，并给出可点的「重试」 */
.load-error {
  text-align: center;
  padding: 20px 14px;
}
.load-error-text {
  font-size: 14px;
  color: #646566;
  margin-bottom: 12px;
}
/* 只读成员的不良反应标签：保留展示，去掉「可点」的视觉暗示 */
.chip-readonly {
  cursor: default;
}
/* 需求①：进行中按当前档案计算 / 已完成用快照 —— 把口径写在界面上，避免误以为历史被改 */
.live-hint {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.5;
  color: #07c160;
  background: #e8f7ef;
  border-radius: 8px;
  padding: 8px 10px;
}
.live-hint.snapshot-hint {
  color: #646566;
  background: #f7f8fa;
}
/* 心率：与血压值区分开一点（同号数字，靠浅色标签避免看成一串） */
.pulse-val {
  color: #1989fa;
}
.readonly-other {
  font-size: 14px;
  color: #323233;
  padding: 6px 0;
  /* 不良反应描述可能很长：只读展示也要完整换行，连续长串不能溢出卡片 */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
/* 危险区（L3）：删除入口远离右上角的「报告」与「返回」，降低误触 */
.danger-zone {
  margin: 18px 0 4px;
}
.status-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
  padding: 10px 12px;
  background: #f7f8fa;
  border-radius: 10px;
}
.status-badge {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  font-weight: 600;
  padding: 4px 12px;
  border-radius: 999px;
}
.status-badge .dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}
.status-badge.ongoing {
  color: #ed6a0c;
  background: #fff4e8;
}
.status-badge.completed {
  color: #07c160;
  background: #e8f7ef;
}
.status-badge.aborted {
  color: #ee0a24;
  background: #ffecec;
}
.status-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.abort-box {
  background: #fff5f5;
  border: 1px solid #ffd9d9;
  border-radius: 10px;
  padding: 10px 12px;
  margin-bottom: 8px;
}
.abort-title {
  font-size: 14px;
  font-weight: 700;
  color: #ee0a24;
}
.abort-line {
  display: flex;
  gap: 8px;
  font-size: 13px;
  color: #323233;
  margin-top: 6px;
}
.abort-k {
  color: #969799;
  flex-shrink: 0;
}
.abort-v {
  flex: 1;
  word-break: break-all;
}
.abort-field-label {
  font-size: 13px;
  color: #646566;
  margin: 10px 0 2px;
}
.sticky-nav {
  position: sticky;
  top: 0;
  z-index: 100;
  background: #fff;
}
.weight-fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 16px;
}
.weight-field {
  width: 100%;
}
.weight-label {
  font-size: 13px;
  color: #646566;
  margin-bottom: 6px;
}
.weight-input-wrap {
  display: flex;
  align-items: baseline;
  gap: 10px;
  background: #f7f8fa;
  border: 1px solid #ebedf0;
  border-radius: 12px;
  padding: 12px 16px;
}
.weight-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  font-size: 34px;
  font-weight: 700;
  color: #323233;
  text-align: center;
  outline: none;
  line-height: 1.2;
}
.weight-input::placeholder {
  color: #c8c9cc;
}
.weight-unit {
  font-size: 16px;
  font-weight: 600;
  color: #646566;
}
.flow {
  display: flex;
  align-items: center;
  gap: 8px;
  background: #f7f8fa;
  border-radius: 12px;
  padding: 12px;
  margin-bottom: 12px;
}
.flow-node {
  flex: 1;
  text-align: center;
}
.flow-label {
  font-size: 12px;
  color: #969799;
}
.flow-val {
  font-size: 22px;
  font-weight: 700;
  color: #323233;
}
.flow-val small {
  font-size: 12px;
  font-weight: 500;
  color: #969799;
  margin-left: 2px;
}
.flow-mid {
  text-align: center;
  min-width: 56px;
}
.flow-arrow {
  font-size: 20px;
  color: #07c160;
  line-height: 1;
}
.flow-diff {
  font-size: 12px;
  color: #07c160;
  font-weight: 600;
  margin-top: 2px;
}
.uf-grid {
  display: flex;
  gap: 10px;
  margin-bottom: 10px;
}
.uf-item {
  flex: 1;
  background: #e8f7ef;
  border-radius: 12px;
  padding: 12px 6px;
  text-align: center;
}
.uf-label {
  font-size: 12px;
  color: #07c160;
}
.uf-val {
  font-size: 24px;
  font-weight: 700;
  color: #07c160;
}
.uf-val small {
  font-size: 13px;
  font-weight: 500;
  margin-left: 2px;
}
.uf-meta {
  font-size: 12px;
  color: #969799;
  text-align: center;
}
.abort-hint {
  font-size: 12px;
  color: #ee0a24;
  text-align: center;
  margin-top: 8px;
}
</style>
