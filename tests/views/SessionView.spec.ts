/**
 * SessionView（透析记录详情页）组件测试
 *
 * 覆盖：加载与兜底、状态与按钮、体重/脱水计算展示、血压/血糖/血流量列表与增删、
 * 不良反应替换入参、完成/中止流程、离开页面前的落库、删除整条记录。
 *
 * jsdom 限制说明（诚实交代）：
 * 1. Vant 的 popup/action-sheet 默认 teleport 到 body，`stubs: { teleport: true }` 把它们渲染回
 *    组件树内，才能对弹窗里的按钮/输入框做断言；
 * 2. 页面里的表单改动会触发 400ms 防抖保存（setTimeout），本文件不 fake 定时器，
 *    而是靠「每个用例结束 unmount（onBeforeUnmount 会 clearTimeout）」避免定时器跨用例串味；
 * 3. 序号排序（按 measuredAt 升序）由仓储层负责（localRepository 里 sort），
 *    本文件按仓储契约喂入已排序数据，断言组件按顺序渲染。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper, type DOMWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, RouterView, type Router } from 'vue-router'
import { defineComponent, h, type Ref } from 'vue'
import Vant from 'vant'
import SessionView from '../../src/views/SessionView.vue'
import { repository } from '../../src/repo'
import { cacheVersion } from '../../src/lib/cloudCache'
import { isLoggedIn } from '../../src/stores/auth' // 已被上面的 vi.mock 替换为受控 ref
import { dateStr, formatDateTimeCN } from '../../src/utils/format'
import {
  makePatient,
  makeDryWeight,
  makeSession,
  makeBp,
  makeBg,
  makeBf,
  makeReaction,
  resetIdSeq,
  TEST_PATIENT_ID,
} from '../helpers/factories'

const mocks = vi.hoisted(() => ({
  currentPatientId: { value: 'patient-default' },
  uuid: vi.fn(() => 'uuid-fixed-1'),
  showToast: vi.fn(),
  showConfirmDialog: vi.fn(async () => undefined),
  refreshCurrentRole: vi.fn(async () => undefined),
  /** 由下面的 vi.mock 工厂填入真实 ref（模板里要自动解包，必须是 ref 而不是普通对象） */
  patientStore: { isReadOnly: null as unknown as Ref<boolean> },
}))

vi.mock('../../src/repo', () => ({
  repository: {
    getSession: vi.fn(),
    getPatient: vi.fn(),
    listDryWeights: vi.fn(),
    saveSession: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
    listBloodPressures: vi.fn(),
    saveBloodPressure: vi.fn(async () => undefined),
    deleteBloodPressure: vi.fn(async () => undefined),
    listBloodGlucoses: vi.fn(),
    saveBloodGlucose: vi.fn(async () => undefined),
    deleteBloodGlucose: vi.fn(async () => undefined),
    listBloodFlows: vi.fn(),
    saveBloodFlow: vi.fn(async () => undefined),
    deleteBloodFlow: vi.fn(async () => undefined),
    listAdverseReactions: vi.fn(),
    replaceAdverseReactions: vi.fn(async () => undefined),
  },
}))

vi.mock('../../src/stores/patient', async () => {
  const { ref } = await import('vue')
  // 真实实现里 isReadOnly 是 computed(() => currentRole === 'doctor' || 'viewer')，
  // 这里直接给一个可写的 ref，视图测试只关心「只读时界面长什么样」
  const isReadOnly = ref(false)
  mocks.patientStore.isReadOnly = isReadOnly
  return {
    currentPatientId: mocks.currentPatientId,
    currentRole: ref<string | null>(null),
    isReadOnly,
    refreshCurrentRole: mocks.refreshCurrentRole,
  }
})
// 模板里直接写 `v-if="!isLoggedIn"`，必须是真 ref 才能被模板自动解包，故在工厂里造 ref
vi.mock('../../src/stores/auth', async () => {
  const { ref } = await import('vue')
  return { isLoggedIn: ref(false) }
})
vi.mock('../../src/utils/id', () => ({ uuid: mocks.uuid }))

vi.mock('vant', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vant')>()
  return { ...actual, showToast: mocks.showToast, showConfirmDialog: mocks.showConfirmDialog }
})

const Blank = defineComponent({ render: () => h('div') })
/** 用 RouterView 承载页面：组件里的 onBeforeRouteLeave 只有在真正的路由记录下才注册得上 */
const Harness = defineComponent({ render: () => h(RouterView) })

let wrapper: VueWrapper | null = null
let router: Router

function makeRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Blank },
      { path: '/session/:id', component: SessionView },
      { path: '/report/:id', component: Blank },
    ],
  })
}

interface SessionData {
  session?: ReturnType<typeof makeSession> | null
  patient?: ReturnType<typeof makePatient> | null
  dryWeights?: ReturnType<typeof makeDryWeight>[]
  bps?: ReturnType<typeof makeBp>[]
  glucoses?: ReturnType<typeof makeBg>[]
  flows?: ReturnType<typeof makeBf>[]
  reactions?: ReturnType<typeof makeReaction>[]
}

function stubSessionData(data: SessionData = {}) {
  vi.mocked(repository.getSession).mockResolvedValue(
    data.session === undefined ? makeSession({ id: 'session-1' }) : (data.session ?? undefined),
  )
  vi.mocked(repository.getPatient).mockResolvedValue(
    data.patient === undefined ? makePatient() : (data.patient ?? undefined),
  )
  vi.mocked(repository.listDryWeights).mockResolvedValue(data.dryWeights ?? [])
  vi.mocked(repository.listBloodPressures).mockResolvedValue(data.bps ?? [])
  vi.mocked(repository.listBloodGlucoses).mockResolvedValue(data.glucoses ?? [])
  vi.mocked(repository.listBloodFlows).mockResolvedValue(data.flows ?? [])
  vi.mocked(repository.listAdverseReactions).mockResolvedValue(data.reactions ?? [])
}

/** 默认数据：2024-01-10，上机 80（实际 60.0）、下机 77（实际 57.0）、当日干体重 60 */
function defaultData(patch: Partial<SessionData> = {}): SessionData {
  return {
    session: makeSession({
      id: 'session-1',
      date: '2024-01-10',
      preWeightMeasured: 80,
      postWeightMeasured: 77,
      wheelchairWeightUsed: 20,
      rinseBackVolumeUsed: 300,
      status: 'ongoing',
    }),
    patient: makePatient(),
    dryWeights: [makeDryWeight({ id: 'd1', value: 60, effectiveDate: '2024-01-01' })],
    ...patch,
  }
}

async function mountSession(data: SessionData = defaultData()): Promise<VueWrapper> {
  stubSessionData(data)
  router = makeRouter()
  await router.push('/session/session-1')
  await router.isReady()
  wrapper = mount(Harness, {
    global: { plugins: [Vant, router], stubs: { teleport: true } },
  })
  await flushPromises()
  return wrapper
}

/** 在某个容器（整页或某个弹窗）里按 label 找 van-field 的输入控件 */
function fieldInput(
  scope: VueWrapper | DOMWrapper<Node>,
  label: string,
  tag: 'input' | 'textarea' = 'input',
): DOMWrapper<HTMLInputElement> {
  const field = scope.findAll('.van-field').find((f) => f.text().includes(label))
  if (!field) throw new Error(`未找到 label 为「${label}」的 van-field`)
  const el = field.find(tag)
  if (!el.exists()) throw new Error(`「${label}」里没有 ${tag}`)
  return el as DOMWrapper<HTMLInputElement>
}

/** 按标题定位卡片（血压/血糖/血流量卡片的按钮文案都叫「＋ 记录」，必须限定范围） */
function cardByTitle(w: VueWrapper, title: string): DOMWrapper<Node> {
  const card = w
    .findAll('.card')
    .find((c) => c.find('.card-title').exists() && c.find('.card-title').text().startsWith(title))
  if (!card) throw new Error(`未找到标题为「${title}」的卡片`)
  return card as DOMWrapper<Node>
}

/** 取卡片里的「一条记录」行：这些行才有 border-top 内联样式（外层 row 只是布局容器） */
function recordRows(scope: VueWrapper | DOMWrapper<Node>): DOMWrapper<Node>[] {
  return scope.findAll('div').filter((d) => (d.attributes('style') ?? '').includes('border-top'))
}

function buttonByText(scope: VueWrapper | DOMWrapper<Node>, text: string): DOMWrapper<HTMLButtonElement> {
  const btn = scope.findAll('button').find((b) => b.text().includes(text))
  if (!btn) throw new Error(`未找到文案包含「${text}」的按钮`)
  return btn as DOMWrapper<HTMLButtonElement>
}

/** 打开弹窗后取到对应弹窗容器（teleport 已被 stub 回组件树内） */
function popupByText(w: VueWrapper, text: string): DOMWrapper<Node> {
  const popup = w.findAll('.van-popup').find((p) => p.text().includes(text))
  if (!popup) throw new Error(`未找到包含「${text}」的弹窗`)
  return popup as DOMWrapper<Node>
}

/**
 * 弹窗是否处于打开状态：读组件 `show` prop，**不要用 `isVisible()`**。
 *
 * jsdom 里 wrapper 没有挂到 document，`isVisible()` 对未连接元素读不到内联 `display:none`，
 * 只要元素还在组件树里就恒为 true —— 用它断言「弹窗保持打开」等于恒真（测试评审实测）。
 */
function popupShow(w: VueWrapper, text: string): boolean {
  const popup = w.findAllComponents({ name: 'van-popup' }).find((p) => p.text().includes(text))
  if (!popup) throw new Error(`未找到包含「${text}」的弹窗组件`)
  return Boolean(popup.props('show'))
}

/** 三个体重/脱水量输入框（上机前 / 下机后 / 医生设定脱水量） */
function weightInputs(w: VueWrapper): DOMWrapper<HTMLInputElement>[] {
  return w.findAll('input.weight-input') as unknown as DOMWrapper<HTMLInputElement>[]
}

/** 切换当前账号是否只读（doctor / viewer → true） */
function setReadOnly(readOnly: boolean): void {
  mocks.patientStore.isReadOnly.value = readOnly
}

beforeEach(() => {
  resetIdSeq()
  for (const fn of Object.values(repository) as unknown as ReturnType<typeof vi.fn>[]) {
    fn.mockReset()
  }
  vi.mocked(repository.saveSession).mockResolvedValue(undefined)
  vi.mocked(repository.deleteSession).mockResolvedValue(undefined)
  vi.mocked(repository.saveBloodPressure).mockResolvedValue(undefined)
  vi.mocked(repository.deleteBloodPressure).mockResolvedValue(undefined)
  vi.mocked(repository.saveBloodGlucose).mockResolvedValue(undefined)
  vi.mocked(repository.deleteBloodGlucose).mockResolvedValue(undefined)
  vi.mocked(repository.saveBloodFlow).mockResolvedValue(undefined)
  vi.mocked(repository.deleteBloodFlow).mockResolvedValue(undefined)
  vi.mocked(repository.replaceAdverseReactions).mockResolvedValue(undefined)
  ;(isLoggedIn as unknown as { value: boolean }).value = false
  // 视图测试默认是「可写角色」，只读场景由用例自己打开开关
  setReadOnly(false)
  mocks.refreshCurrentRole.mockClear()
  mocks.uuid.mockReset().mockReturnValue('uuid-fixed-1')
  mocks.showToast.mockReset()
  mocks.showConfirmDialog.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  // 必须卸载：否则 400ms 防抖保存的定时器会在后续用例里冒出来
  wrapper?.unmount()
  wrapper = null
  vi.useRealTimers()
})

describe('SessionView · 加载与兜底', () => {
  it('加载中显示骨架，数据到位后消失', async () => {
    stubSessionData(defaultData())
    router = makeRouter()
    await router.push('/session/session-1')
    await router.isReady()
    const w = mount(Harness, { global: { plugins: [Vant, router], stubs: { teleport: true } } })
    wrapper = w

    expect(w.findComponent({ name: 'VanSkeleton' }).exists()).toBe(true)
    await flushPromises()
    expect(w.findComponent({ name: 'VanSkeleton' }).exists()).toBe(false)
  })

  it('记录不存在时跳回首页，不渲染任何记录内容', async () => {
    const w = await mountSession(defaultData({ session: null }))

    expect(router.currentRoute.value.path).toBe('/')
    expect(w.find('.status-badge').exists()).toBe(false)
    expect(w.find('.weight-input').exists()).toBe(false)
  })

  it('并发请求会话/病人/干体重与四张子表', async () => {
    await mountSession()

    // 正常加载走缓存（opts 为空对象）；冲突后的「重新加载」才会带 { fresh: true }
    expect(repository.getSession).toHaveBeenCalledWith('session-1', {})
    expect(repository.getPatient).toHaveBeenCalledWith('patient-default')
    expect(repository.listDryWeights).toHaveBeenCalledWith('patient-default')
    expect(repository.listBloodPressures).toHaveBeenCalledWith('session-1')
    expect(repository.listBloodGlucoses).toHaveBeenCalledWith('session-1')
    expect(repository.listBloodFlows).toHaveBeenCalledWith('session-1')
    expect(repository.listAdverseReactions).toHaveBeenCalledWith('session-1', {})
  })
})

describe('SessionView · 状态展示与按钮', () => {
  it('进行中：徽标「进行中」+ 标记完成 / 中止透析', async () => {
    const w = await mountSession()

    const badge = w.find('.status-badge')
    expect(badge.text()).toBe('进行中')
    expect(badge.classes()).toContain('ongoing')
    expect(w.findAll('.status-actions button').map((b) => b.text())).toEqual(['标记完成', '中止透析'])
  })

  it('已完成：徽标「已完成」+ 改为进行中 / 标记中止', async () => {
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', status: 'completed' }) }))

    const badge = w.find('.status-badge')
    expect(badge.text()).toBe('已完成')
    expect(badge.classes()).toContain('completed')
    expect(w.findAll('.status-actions button').map((b) => b.text())).toEqual(['改为进行中', '标记中止'])
  })

  it('已中止：显示中止信息区（时间 + 原因组合文案）', async () => {
    const abortedAt = new Date('2024-01-10T09:30:00').getTime()
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'aborted',
          abortedAt,
          abortTags: ['hypotension'],
          abortReason: '血压持续偏低',
        }),
      }),
    )

    const box = w.find('.abort-box')
    expect(box.exists()).toBe(true)
    expect(box.text()).toContain('本次透析已中止')
    expect(box.text()).toContain('2024-01-10 09:30')
    // abortText(['hypotension'], '血压持续偏低') = 低血压、血压持续偏低
    expect(box.find('.abort-v').text()).toBe('低血压、血压持续偏低')
    // 有中止信息时按钮文案是「修改中止信息」
    expect(box.text()).toContain('修改中止信息')
    expect(w.findAll('.status-actions button').map((b) => b.text())).toEqual(['改为进行中'])
  })

  it('已中止但没填任何原因：显示「未填写」与「补充中止原因」', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({ id: 'session-1', status: 'aborted', abortedAt: null, abortTags: [], abortReason: null }),
      }),
    )

    const box = w.find('.abort-box')
    expect(box.find('.abort-v').text()).toBe('未填写')
    expect(box.text()).toContain('未记录') // 未记录中止时间
    expect(box.text()).toContain('补充中止原因')
  })
})

describe('SessionView · 体重与脱水计算展示', () => {
  it('上机 80 / 下机 77 / 轮椅 20 / 干体重 60：各推导值与 calcWeights 一致', async () => {
    const w = await mountSession()

    const flowVals = w.findAll('.flow-val').map((n) => n.text())
    expect(flowVals[0]).toBe('60.0kg') // 80 - 20
    expect(flowVals[1]).toBe('57.0kg') // 77 - 20
    expect(w.find('.flow-diff').text()).toBe('脱 3.0L') // 60.0 - 57.0

    const ufVals = w.findAll('.uf-val').map((n) => n.text())
    expect(ufVals[0]).toBe('0.0L') // 计划：60.0 - 60
    expect(ufVals[1]).toBe('3.0L') // 实际

    // 当日干体重 60.0kg · 回水 300ml · 机器超滤 0.3L（计划 0 + 回水 0.3）
    expect(w.find('.uf-meta').text()).toBe('当日干体重 60.0kg · 回水 300ml · 机器超滤 0.3L')
  })

  it('没有下机后体重时，实际脱水与下机后实际都是占位符', async () => {
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', preWeightMeasured: 80, postWeightMeasured: null }) }),
    )

    expect(w.findAll('.flow-val')[1].text()).toBe('—kg')
    expect(w.findAll('.uf-val')[1].text()).toBe('—L')
    expect(w.find('.flow-diff').exists()).toBe(false)
  })

  it('没有干体重时计划脱水为占位符，但实际脱水仍可算', async () => {
    const w = await mountSession(defaultData({ dryWeights: [] }))

    expect(w.findAll('.uf-val')[0].text()).toBe('—L')
    expect(w.findAll('.uf-val')[1].text()).toBe('3.0L')
  })

  it('中止且未记录下机后体重时给出补录提示', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'aborted',
          preWeightMeasured: 80,
          postWeightMeasured: null,
        }),
      }),
    )

    expect(w.find('.abort-hint').text()).toContain('补录称重后会自动算出实际脱水量')
  })

  it('记录人输入框在本地单机模式下显示，并回填已有的 operator', async () => {
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', operator: '李护士' }) }))

    expect(fieldInput(w, '记录人').element.value).toBe('李护士')
  })

  it('云端登录后隐藏记录人输入框（记录人取自账号）', async () => {
    ;(isLoggedIn as unknown as { value: boolean }).value = true
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', operator: '李护士' }) }))

    expect(w.findAll('.van-field').some((f) => f.text().includes('记录人'))).toBe(false)
  })
})

describe('SessionView · 血压列表与增删', () => {
  const twoBps = [
    makeBp({ id: 'bp1', measuredAt: new Date('2024-01-10T08:00:00').getTime(), systolic: 130, diastolic: 80 }),
    makeBp({ id: 'bp2', measuredAt: new Date('2024-01-10T09:00:00').getTime(), systolic: 150, diastolic: 95 }),
  ]

  it('按仓储返回顺序（measuredAt 升序）渲染，并显示评估标签与颜色', async () => {
    const w = await mountSession(defaultData({ bps: twoBps }))

    const card = cardByTitle(w, '血压')
    expect(card.find('.card-title').text()).toBe('血压 (2)')

    const rows = recordRows(card)
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('08:00')
    expect(rows[0].text()).toContain('130 / 80')
    expect(rows[1].text()).toContain('09:00')
    expect(rows[1].text()).toContain('150 / 95')

    const tags = card.findAll('.van-tag')
    expect(tags.map((t) => t.text())).toEqual(['正常', '偏高'])
    expect(tags[0].classes()).toContain('van-tag--success')
    expect(tags[1].classes()).toContain('van-tag--danger')
  })

  it('没有血压记录时显示空提示', async () => {
    const w = await mountSession()
    expect(cardByTitle(w, '血压').text()).toContain('暂无血压记录')
  })

  it('新增血压：写入 saveBloodPressure，sessionId 与测量日期正确', async () => {
    const w = await mountSession()

    await buttonByText(cardByTitle(w, '血压'), '记录').trigger('click')
    await flushPromises()

    const popup = popupByText(w, '记录血压')
    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(repository.saveBloodPressure).toHaveBeenCalledTimes(1)
    const bp = vi.mocked(repository.saveBloodPressure).mock.calls[0][0]
    expect(bp).toMatchObject({
      id: 'uuid-fixed-1',
      sessionId: 'session-1',
      systolic: 135,
      diastolic: 85,
      note: null,
    })
    // measuredAt 由「透析日期 + 弹窗时间」组合而来，落在本次透析当天
    expect(dateStr(bp.measuredAt)).toBe('2024-01-10')
    expect(mocks.showToast).toHaveBeenCalledWith('已保存：血压 135/85 正常')
    // 保存后重新拉了一次列表
    expect(repository.listBloodPressures).toHaveBeenCalledTimes(2)
  })

  it('新增血压：高压/低压为空时不写库并提示', async () => {
    const w = await mountSession()

    await buttonByText(cardByTitle(w, '血压'), '记录').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '记录血压')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(repository.saveBloodPressure).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith('请填写高压和低压')
  })

  it('新增血压：小数会四舍五入成整数（当前实现不校验低压必须小于高压）', async () => {
    const w = await mountSession()

    await buttonByText(cardByTitle(w, '血压'), '记录').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '记录血压')
    await fieldInput(popup, '高压').setValue('135.6')
    await fieldInput(popup, '低压').setValue('85.4')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    const bp = vi.mocked(repository.saveBloodPressure).mock.calls[0][0]
    expect(bp.systolic).toBe(136)
    expect(bp.diastolic).toBe(85)
  })

  it('点编辑图标会用该条数据回填弹窗，并在保存时沿用同一条 id', async () => {
    const w = await mountSession(defaultData({ bps: [twoBps[0]] }))

    await cardByTitle(w, '血压').find('.van-icon-edit').trigger('click')
    await flushPromises()

    const popup = popupByText(w, '编辑血压')
    expect(fieldInput(popup, '高压').element.value).toBe('130')
    expect(fieldInput(popup, '低压').element.value).toBe('80')

    await fieldInput(popup, '高压').setValue('128')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    const bp = vi.mocked(repository.saveBloodPressure).mock.calls[0][0]
    expect(bp.id).toBe('bp1')
    expect(bp.systolic).toBe(128)
  })

  it('删除血压：确认后调用 deleteBloodPressure 并刷新列表', async () => {
    const w = await mountSession(defaultData({ bps: [twoBps[0]] }))

    await cardByTitle(w, '血压').find('.van-icon-delete-o').trigger('click')
    await flushPromises()

    expect(mocks.showConfirmDialog).toHaveBeenCalledTimes(1)
    expect(repository.deleteBloodPressure).toHaveBeenCalledWith('bp1')
    expect(repository.listBloodPressures).toHaveBeenCalledTimes(2)
  })

  it('删除血压：用户取消（showConfirmDialog reject）时不删库', async () => {
    const w = await mountSession(defaultData({ bps: [twoBps[0]] }))
    mocks.showConfirmDialog.mockRejectedValueOnce(new Error('cancel'))

    await cardByTitle(w, '血压').find('.van-icon-delete-o').trigger('click')
    await flushPromises()

    expect(repository.deleteBloodPressure).not.toHaveBeenCalled()
  })
})

describe('SessionView · 血糖与血流量', () => {
  it('血糖按顺序渲染并显示评估标签', async () => {
    const w = await mountSession(
      defaultData({
        glucoses: [
          makeBg({ id: 'bg1', measuredAt: new Date('2024-01-10T08:00:00').getTime(), value: 6.5 }),
          makeBg({ id: 'bg2', measuredAt: new Date('2024-01-10T09:00:00').getTime(), value: 3 }),
        ],
      }),
    )

    const card = cardByTitle(w, '血糖')
    expect(card.find('.card-title').text()).toBe('血糖 (2)')
    expect(card.findAll('.van-tag').map((t) => t.text())).toEqual(['正常', '偏低'])
    expect(card.findAll('.van-tag')[1].classes()).toContain('van-tag--warning')
  })

  it('没有血糖记录时给出提示', async () => {
    const w = await mountSession()
    expect(cardByTitle(w, '血糖').text()).toContain('暂无血糖记录（每次透析 1 次）')
  })

  it('新增血糖：写入 saveBloodGlucose', async () => {
    const w = await mountSession()

    await buttonByText(cardByTitle(w, '血糖'), '记录').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '记录血糖')
    await fieldInput(popup, '血糖值').setValue('7.2')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(repository.saveBloodGlucose).toHaveBeenCalledTimes(1)
    expect(vi.mocked(repository.saveBloodGlucose).mock.calls[0][0]).toMatchObject({
      id: 'uuid-fixed-1',
      sessionId: 'session-1',
      value: 7.2,
      note: null,
    })
    expect(mocks.showToast).toHaveBeenCalledWith('已保存：血糖 7.2 mmol/L 正常')
  })

  it('新增血糖：空值不写库并提示', async () => {
    const w = await mountSession()

    await buttonByText(cardByTitle(w, '血糖'), '记录').trigger('click')
    await flushPromises()
    await buttonByText(popupByText(w, '记录血糖'), '保存').trigger('click')
    await flushPromises()

    expect(repository.saveBloodGlucose).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith('请填写血糖值')
  })

  it('删除血糖：确认后调用 deleteBloodGlucose', async () => {
    const w = await mountSession(defaultData({ glucoses: [makeBg({ id: 'bg1' })] }))

    await cardByTitle(w, '血糖').find('.van-icon-delete-o').trigger('click')
    await flushPromises()

    expect(repository.deleteBloodGlucose).toHaveBeenCalledWith('bg1')
  })

  it('血流量：渲染数值与单位，新增时取整后写入', async () => {
    const w = await mountSession(defaultData({ flows: [makeBf({ id: 'bf1', value: 250 })] }))

    const card = cardByTitle(w, '血流量')
    expect(card.text()).toContain('250')
    expect(card.text()).toContain('ml/min')

    await buttonByText(card, '记录').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '记录血流量')
    await fieldInput(popup, '血流量').setValue('255.6')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(vi.mocked(repository.saveBloodFlow).mock.calls[0][0]).toMatchObject({
      id: 'uuid-fixed-1',
      sessionId: 'session-1',
      value: 256,
    })
  })

  it('血流量：空值不写库并提示；删除时调用 deleteBloodFlow', async () => {
    const w = await mountSession(defaultData({ flows: [makeBf({ id: 'bf1' })] }))

    await buttonByText(cardByTitle(w, '血流量'), '记录').trigger('click')
    await flushPromises()
    await buttonByText(popupByText(w, '记录血流量'), '保存').trigger('click')
    await flushPromises()
    expect(repository.saveBloodFlow).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith('请填写血流量')

    await cardByTitle(w, '血流量').find('.van-icon-delete-o').trigger('click')
    await flushPromises()
    expect(repository.deleteBloodFlow).toHaveBeenCalledWith('bf1')
  })
})

describe('SessionView · 不良反应', () => {
  it('已有记录会回填为选中状态（含「其他」的描述）', async () => {
    const w = await mountSession(
      defaultData({
        reactions: [makeReaction({ id: 'ar1', type: 'cramp' }), makeReaction({ id: 'ar2', type: 'other', detail: '发热' })],
      }),
    )

    expect(w.findAll('.chip.active').map((c) => c.text())).toEqual(['抽筋', '其他'])
    const otherField = w.findAll('.van-field').find((f) => f.text().includes('其他'))
    expect(otherField!.find('textarea').element.value).toBe('发热')
  })

  it('「其他」描述与「备注」是多行 textarea + autosize：长内容不会被单行输入截断', async () => {
    // 单行 <input> 不会换行：内容一长只能横向滚动，必须点进去拖动才看得到
    // （用户反馈「不良反应备注内容过长，没有换行显示完整内容」）。
    // 视觉上的自动高度由 autosize 在运行时保证（jsdom 量不出高度），
    // 这里守住「控件类型 + autosize 属性」，防止退回单行 input。
    const longOther = '透析过程中出现明显胸闷伴恶心，持续约二十分钟，含服硝酸甘油后逐渐缓解，结束后仍有轻度乏力'
    const longNotes = '本次透析中途出现低血压，已减慢血流量并补液；家属反馈夜间睡眠一般，下次复诊时请医生评估干体重。'
    const w = await mountSession(
      defaultData({
        session: makeSession({ id: 'session-1', notes: longNotes }),
        reactions: [makeReaction({ id: 'ar2', type: 'other', detail: longOther })],
      }),
    )

    const otherField = w.findAll('.van-field').find((f) => f.text().includes('其他'))!
    const otherControl = otherField.find('textarea')
    expect(otherControl.exists()).toBe(true)
    expect(otherControl.element.value).toBe(longOther)
    // 自适应高度（Vant 的 autosize），内容多时自动撑开
    const otherComponent = w.findAllComponents({ name: 'van-field' }).find((c) => c.text().includes('其他'))
    expect(otherComponent?.props('autosize')).toBeTruthy()

    const notesField = w.findAll('.van-field').find((f) => f.text().includes('备注'))!
    const notesControl = notesField.find('textarea')
    expect(notesControl.exists()).toBe(true)
    expect(notesControl.element.value).toBe(longNotes)
    const notesComponent = w.findAllComponents({ name: 'van-field' }).find((c) => c.text().includes('备注'))
    expect(notesComponent?.props('autosize')).toBeTruthy()
  })

  it('勾选标签即整表替换，入参包含 type/detail/severity', async () => {
    const w = await mountSession()

    await w.findAll('.chip').find((c) => c.text() === '抽筋')!.trigger('click')
    await flushPromises()

    expect(repository.replaceAdverseReactions).toHaveBeenCalledTimes(1)
    const [sessionId, list] = vi.mocked(repository.replaceAdverseReactions).mock.calls[0]
    expect(sessionId).toBe('session-1')
    expect(list).toEqual([
      expect.objectContaining({
        id: 'uuid-fixed-1',
        sessionId: 'session-1',
        type: 'cramp',
        detail: null,
        severity: null,
      }),
    ])
  })

  it('再点一次取消勾选，列表回到空', async () => {
    const w = await mountSession()
    const chip = () => w.findAll('.chip').find((c) => c.text() === '抽筋')!

    await chip().trigger('click')
    await flushPromises()
    expect(vi.mocked(repository.replaceAdverseReactions).mock.calls[0][1]).toHaveLength(1)

    await chip().trigger('click')
    await flushPromises()
    expect(vi.mocked(repository.replaceAdverseReactions).mock.calls[1][1]).toEqual([])
  })

  it('「其他」没写描述时不入库；写了描述（blur 触发）才写入 detail', async () => {
    const w = await mountSession()

    await w.findAll('.chip').find((c) => c.text() === '其他')!.trigger('click')
    await flushPromises()
    expect(vi.mocked(repository.replaceAdverseReactions).mock.calls[0][1]).toEqual([])

    const otherField = w.findAll('.van-field').find((f) => f.text().includes('其他'))!
    await otherField.find('textarea').setValue('皮肤瘙痒')
    await otherField.find('textarea').trigger('blur')
    await flushPromises()

    const lastList = vi.mocked(repository.replaceAdverseReactions).mock.calls.at(-1)![1]
    expect(lastList).toHaveLength(1)
    expect(lastList[0]).toMatchObject({ type: 'other', detail: '皮肤瘙痒', severity: null })
  })
})

describe('SessionView · 完成与中止', () => {
  it('未填下机后体重点「标记完成」：只弹提示，不改状态、不写库', async () => {
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: null }) }),
    )
    vi.mocked(repository.saveSession).mockClear()

    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    expect(mocks.showConfirmDialog).toHaveBeenCalledTimes(1)
    expect(String(mocks.showConfirmDialog.mock.calls[0][0].message)).toContain('请先填写下机后体重')
    // 不该出现任何「标记完成」的写入（挂载时那次防抖回写不算）
    expect(vi.mocked(repository.saveSession).mock.calls.map((c) => c[0].status)).not.toContain('completed')
    expect(w.find('.status-badge').text()).toBe('进行中')
  })

  it('填了下机后体重点「标记完成」：status=completed 且 updatedAt 刷新', async () => {
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockClear()

    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    const saved = vi.mocked(repository.saveSession).mock.calls[0][0]
    expect(saved.status).toBe('completed')
    expect(saved.updatedAt).toBeGreaterThan(1_700_000_000_000) // 工厂里的旧 updatedAt
    expect(mocks.showToast).toHaveBeenCalledWith('已标记完成')
    expect(w.find('.status-badge').text()).toBe('已完成')
  })

  it('已完成的记录可以「改为进行中」', async () => {
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', status: 'completed' }) }))
    vi.mocked(repository.saveSession).mockClear()

    await buttonByText(w.find('.status-actions'), '改为进行中').trigger('click')
    await flushPromises()

    expect(vi.mocked(repository.saveSession).mock.calls[0][0].status).toBe('ongoing')
    expect(mocks.showToast).toHaveBeenCalledWith('已改为进行中')
    expect(w.find('.status-badge').text()).toBe('进行中')
  })

  it('中止透析：勾选原因后确认，status/abortedAt/abortTags 一起落库', async () => {
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockClear()

    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()

    const popup = popupByText(w, '常用原因（可多选）')
    await popup.findAll('.chip').find((c) => c.text() === '低血压')!.trigger('click')
    // 中止时间由「中止日期 + 中止时间」两个输入框决定，先读出来再断言
    const expectedTs = new Date(
      `${fieldInput(popup, '中止日期').element.value}T${fieldInput(popup, '中止时间').element.value}:00`,
    ).getTime()

    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()

    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    const saved = vi.mocked(repository.saveSession).mock.calls[0][0]
    expect(saved.status).toBe('aborted')
    expect(saved.abortTags).toEqual(['hypotension'])
    expect(saved.abortedAt).toBe(expectedTs)
    expect(dateStr(saved.abortedAt!)).toBe('2024-01-10') // 历史记录默认落在该次透析当天
    expect(saved.abortReason).toBeNull()
    expect(mocks.showToast).toHaveBeenCalledWith('已标记中止')
    expect(w.find('.status-badge').text()).toBe('已中止')
  })

  it('中止时可补文字描述（首尾空格被去掉），并回填已有的中止信息', async () => {
    const abortedAt = new Date('2024-01-10T09:30:00').getTime()
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'aborted',
          abortedAt,
          abortTags: ['clotting'],
          abortReason: '管路凝血',
        }),
      }),
    )
    vi.mocked(repository.saveSession).mockClear()

    await w.find('.abort-box button').trigger('click')
    await flushPromises()

    const popup = popupByText(w, '常用原因（可多选）')
    // 回填：日期/时间来自 abortedAt，标签为已存的中止原因
    expect(fieldInput(popup, '中止日期').element.value).toBe('2024-01-10')
    expect(fieldInput(popup, '中止时间').element.value).toBe('09:30')
    expect(popup.findAll('.chip.active').map((c) => c.text())).toEqual(['凝血/堵管'])

    await fieldInput(popup, '补充描述', 'textarea').setValue('  管路凝血，提前下机  ')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()

    const saved = vi.mocked(repository.saveSession).mock.calls[0][0]
    expect(saved.abortReason).toBe('管路凝血，提前下机')
    expect(saved.abortedAt).toBe(abortedAt) // 未改动时间则沿用原值
  })

  it('离开页面时先把表单改动落库（含 trim 与 updatedAt 刷新）', async () => {
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockClear()

    await fieldInput(w, '记录人').setValue('  李护士  ')
    await router.push('/')
    await flushPromises()

    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    const saved = vi.mocked(repository.saveSession).mock.calls[0][0]
    expect(saved.operator).toBe('李护士')
    expect(saved.status).toBe('ongoing')
    expect(saved.updatedAt).toBeGreaterThan(1_700_000_000_000)
    expect(router.currentRoute.value.path).toBe('/')
  })

  it('删除整条记录：确认后 deleteSession 并回到首页', async () => {
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockClear()

    // 删除入口在页面底部危险区（L3），不在右上角图标区
    await buttonByText(w, '删除本条记录').trigger('click')
    await flushPromises()

    expect(mocks.showConfirmDialog).toHaveBeenCalledTimes(1)
    expect(repository.deleteSession).toHaveBeenCalledWith('session-1')
    expect(router.currentRoute.value.path).toBe('/')
    // 记录已置空，离开守卫不会再写一次
    expect(repository.saveSession).not.toHaveBeenCalled()
  })

  it('删除整条记录：取消时不删库也不跳转', async () => {
    const w = await mountSession()
    mocks.showConfirmDialog.mockRejectedValueOnce(new Error('cancel'))

    await buttonByText(w, '删除本条记录').trigger('click')
    await flushPromises()

    expect(repository.deleteSession).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/session/session-1')
    expect(w.find('.status-badge').exists()).toBe(true)
  })

  it('点右上角报告图标跳到报告页', async () => {
    const w = await mountSession()

    await w.find('.van-nav-bar .van-icon-description').trigger('click')
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/report/session-1')
  })

  it('打开详情页后不做任何修改：400ms 后绝不回写（H2，旧实现会整行 upsert 把另一端的修改抹掉）', async () => {
    // 只冻结定时器、不冻结 setImmediate，flushPromises 仍能正常把挂载期的微任务排空
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mountSession()
    vi.mocked(repository.saveSession).mockClear()

    await vi.advanceTimersByTimeAsync(400)

    expect(repository.saveSession).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('只改了记录人：400ms 后仍然回写一次（新逻辑不能把正常保存也拦掉）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockClear()

    await fieldInput(w, '记录人').setValue('李护士')
    await vi.advanceTimersByTimeAsync(400)

    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    expect(vi.mocked(repository.saveSession).mock.calls[0][0].operator).toBe('李护士')
    vi.useRealTimers()
  })
})

describe('SessionView · H1 写失败必须让用户看见', () => {
  it('表单防抖保存失败：toast 提示，不再静默丢数据', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockRejectedValueOnce(new Error('offline'))

    await fieldInput(w, '记录人').setValue('李护士')
    await vi.advanceTimersByTimeAsync(400)

    expect(mocks.showToast).toHaveBeenCalledWith('保存失败，请检查网络后重试')
    vi.useRealTimers()
  })

  it('离开页面时保存失败：弹确认框（选「留下」→ 留在页面，选「仍要离开」→ 放行）', async () => {
    const w = await mountSession()
    // 用户点「留下重试」→ showConfirmDialog 以 reject 结束
    vi.mocked(repository.saveSession).mockRejectedValueOnce(new Error('offline'))
    mocks.showConfirmDialog.mockRejectedValueOnce(new Error('cancel'))

    await fieldInput(w, '记录人').setValue('李护士')
    await router.push('/')
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith('保存失败，请检查网络后重试')
    expect(mocks.showConfirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({ title: '还有修改没保存', cancelButtonText: '留下重试' }),
    )
    // 用户选了「留下重试」→ 必须留在详情页，不能丢数据
    expect(router.currentRoute.value.path).toBe('/session/session-1')
  })

  it('离开页面时保存失败：用户选「仍要离开」→ 放行（否则断网时会被永久卡住）', async () => {
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockRejectedValueOnce(new Error('offline'))
    // 用户点「仍要离开」（确认按钮）
    mocks.showConfirmDialog.mockResolvedValueOnce(undefined as never)

    await fieldInput(w, '记录人').setValue('李护士')
    await router.push('/')
    await flushPromises()

    expect(router.currentRoute.value.path).toBe('/')
  })

  /**
   * 回归（本轮修）：离开页面时恰好碰上版本冲突。
   *
   * 原来 `onBeforeRouteLeave` 里 `await persistSession()` 遇到冲突会走 `resolveSaveConflict()`
   * 弹「重新加载 / 覆盖保存」——**但钩子没有 return false**，导航继续、详情页组件卸载，
   * 用户选什么都作用不到已卸载的组件上，这次填写直接丢失。
   * 现在 `forLeave: true` 让 persistSession 不弹那个（此时无意义的）选择框，
   * 改由钩子弹「还有修改没保存」的确认框。
   */
  it('离开页面时版本冲突：不弹「重新加载/覆盖保存」，改弹「还有修改没保存」并拦住', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: '2024-01-10T09:00:00Z' }),
      }),
    )
    vi.mocked(repository.saveSession).mockRejectedValueOnce(
      Object.assign(new Error('冲突'), { name: 'ConflictError' }),
    )
    mocks.showConfirmDialog.mockClear()
    // 用户点「留下重试」
    mocks.showConfirmDialog.mockRejectedValueOnce(new Error('cancel'))

    await fieldInput(w, '记录人').setValue('李护士')
    await router.push('/')
    await flushPromises()

    // 不能弹「重新加载 / 覆盖保存」——组件即将卸载，弹出来用户选什么都无效
    expect(mocks.showConfirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({ title: '还有修改没保存' }),
    )
    expect(mocks.showConfirmDialog).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: '这条记录已被更新' }),
    )
    expect(router.currentRoute.value.path).toBe('/session/session-1')
  })

  /**
   * 回归（本轮修）：没有写权限被 RLS 拦时，不能误报成「已被其他人修改」。
   * 弹「覆盖保存」是骗人的 —— 点了还是被拒，用户白填一遍。
   * 而且**必须允许离开**：权限问题是永久性的，拦住离开会把用户卡死在详情页出不去。
   */
  it('没有写权限时提示「联系创建者」，不弹「覆盖保存」，且允许离开', async () => {
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockRejectedValue(
      Object.assign(new Error('无权限'), { name: 'PermissionError' }),
    )
    mocks.showConfirmDialog.mockClear()
    mocks.showToast.mockClear()

    await fieldInput(w, '记录人').setValue('李护士')
    await vi.waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith(expect.stringContaining('没有修改')))
    expect(mocks.showConfirmDialog).not.toHaveBeenCalled()

    // 离开不能被拦住 —— 否则只读成员每次点返回都会被弹回来
    await router.push('/')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/')
  })

  it('新增血压保存失败：给出提示、不刷新列表、弹窗不关（内容还在，可直接重试）', async () => {
    const w = await mountSession()
    vi.mocked(repository.saveBloodPressure).mockRejectedValueOnce(new Error('offline'))

    await buttonByText(cardByTitle(w, '血压'), '记录').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '记录血压')
    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith('保存失败，请检查网络后重试')
    expect(mocks.showToast).not.toHaveBeenCalledWith('已保存：血压 135/85 正常')
    expect(popup.isVisible()).toBe(true)
    expect(repository.listBloodPressures).toHaveBeenCalledTimes(1)

    // 再点一次保存：成功写入并关窗（id 仍是同一个）
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()
    expect(repository.saveBloodPressure).toHaveBeenCalledTimes(2)
    expect(vi.mocked(repository.saveBloodPressure).mock.calls[1][0].id).toBe('uuid-fixed-1')
    expect(repository.listBloodPressures).toHaveBeenCalledTimes(2)
  })

  it('删除血压失败：给出提示且不刷新列表（不再「点了没反应」）', async () => {
    const w = await mountSession(defaultData({ bps: [makeBp({ id: 'bp1', systolic: 145, diastolic: 92 })] }))
    vi.mocked(repository.deleteBloodPressure).mockRejectedValueOnce(new Error('offline'))

    await cardByTitle(w, '血压').find('.van-icon-delete-o').trigger('click')
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith('删除失败，请检查网络后重试')
    expect(mocks.showToast).not.toHaveBeenCalledWith('已删除')
    expect(repository.listBloodPressures).toHaveBeenCalledTimes(1)
  })

  it('不良反应保存失败：给出提示（原来连 await 都没有）', async () => {
    const w = await mountSession()
    vi.mocked(repository.replaceAdverseReactions).mockRejectedValueOnce(new Error('offline'))

    await w.findAll('.chip').find((c) => c.text() === '抽筋')!.trigger('click')
    await flushPromises()

    expect(repository.replaceAdverseReactions).toHaveBeenCalledTimes(1)
    expect(mocks.showToast).toHaveBeenCalledWith('不良反应保存失败，请检查网络后重试')
    // 必须把勾选回滚：界面显示已勾选、云端却没有 = 家属以为记上了
    expect(w.findAll('.chip.active')).toHaveLength(0)
  })

  /**
   * 回归（本轮自查）：
   * 1. 「改为进行中」会**永久清空**中止时间与原因（persistStatus 里 status==='ongoing' 就清），
   *    已中止的记录必须先二次确认，否则家属补录的原因被误触清掉就找不回来了；
   * 2. 「医生设定脱水量」原来完全没有量程，填 999999 也能入库，
   *    报告页会显示「医生设定脱水量 1000.0 L」这种会被当真的荒谬数值；
   * 3. 删除整条记录没有 in-flight 守卫，连点会弹两个确认框、第二次命中 0 行 →
   *    误报「删除失败」，而记录其实已经删掉了。
   */
  it('已中止的记录点「改为进行中」：先二次确认；取消则不动库、状态保持中止', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'aborted',
          abortedAt: Date.now() - 3600_000,
          abortTags: ['hypotension'],
          abortReason: '低血压',
        }),
      }),
    )
    vi.mocked(repository.saveSession).mockClear()
    mocks.showConfirmDialog.mockRejectedValueOnce(new Error('cancel')) // 用户点取消

    await buttonByText(w, '改为进行中').trigger('click')
    await flushPromises()

    expect(mocks.showConfirmDialog).toHaveBeenCalledTimes(1)
    expect(repository.saveSession).not.toHaveBeenCalled()
    expect(w.text()).toContain('低血压') // 中止原因还在
  })

  it('医生设定脱水量超出量程：不写库并提示', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockClear()

    const field = w.findAll('.weight-field').find((f) => f.text().includes('医生设定脱水量'))!
    await field.find('input.weight-input').setValue('999999')
    await vi.advanceTimersByTimeAsync(400)

    expect(repository.saveSession).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith('医生设定脱水量需在 0~10000ml 之间（未保存）')
    vi.useRealTimers()
  })

  it('删除进行中再点一次「删除本条记录」：只发一次删除请求', async () => {
    const w = await mountSession()
    let release: () => void = () => {}
    vi.mocked(repository.deleteSession).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => resolve()
        }),
    )

    const btn = buttonByText(w, '删除本条记录')
    await btn.trigger('click')
    await flushPromises()
    await btn.trigger('click') // 第一次还在途，这一下应被守卫拦掉
    await flushPromises()

    expect(repository.deleteSession).toHaveBeenCalledTimes(1)
    release()
  })

  it('删除整条记录失败：给出提示并留在详情页', async () => {
    const w = await mountSession()
    vi.mocked(repository.deleteSession).mockRejectedValueOnce(new Error('offline'))

    await buttonByText(w, '删除本条记录').trigger('click')
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith('删除失败，请检查网络后重试')
    expect(router.currentRoute.value.path).toBe('/session/session-1')
    expect(w.find('.status-badge').exists()).toBe(true)
  })

  it('状态保存失败：提示并回滚界面状态（页面不能显示云端并不存在的状态）', async () => {
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockRejectedValueOnce(new Error('offline'))

    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith('状态保存失败，请检查网络后重试')
    expect(w.find('.status-badge').text()).toBe('进行中')
  })
})

/**
 * 乐观锁：两个家属同时编辑同一个病人的同一条记录。
 *
 * 之前保存是整行 `upsert`（last-write-wins）：后点保存的人会把先保存的人刚填的体重 / 备注 /
 * 中止原因整段抹掉，双方毫无察觉。现在保存带上「我读到的版本」，冲突时问用户怎么办。
 */
describe('SessionView · 乐观锁（多人同时编辑同一条记录）', () => {
  const IRS = '2024-01-10T09:00:00.000000+00:00'

  it('保存时带上「我读到的版本」（否则会静默抹掉对方的改动）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: IRS }) }))
    vi.mocked(repository.saveSession).mockClear()

    await fieldInput(w, '记录人').setValue('李护士')
    await vi.advanceTimersByTimeAsync(400)

    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    expect(vi.mocked(repository.saveSession).mock.calls[0][1]).toBe(IRS)
    vi.useRealTimers()
  })

  it('保存成功后用返回值更新本地版本（否则下一次自动保存会「自己跟自己冲突」）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: IRS }) }))
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession).mockResolvedValue('2024-01-10T10:00:00.000000+00:00')

    await fieldInput(w, '记录人').setValue('李护士')
    await vi.advanceTimersByTimeAsync(400)
    await fieldInput(w, '记录人').setValue('王护士')
    await vi.advanceTimersByTimeAsync(400)

    expect(vi.mocked(repository.saveSession).mock.calls[1][1]).toBe('2024-01-10T10:00:00.000000+00:00')
    vi.useRealTimers()
  })

  it('版本冲突：弹确认让用户选；选「重新加载」则重新拉取远端内容，不硬覆盖', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: IRS }) }))
    vi.mocked(repository.getSession).mockClear()
    vi.mocked(repository.saveSession).mockRejectedValueOnce(Object.assign(new Error('冲突'), { name: 'ConflictError' }))
    mocks.showConfirmDialog.mockResolvedValueOnce(undefined)

    await fieldInput(w, '记录人').setValue('李护士')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()

    expect(mocks.showConfirmDialog).toHaveBeenCalled()
    // 必须 fresh：缓存里是冲突前那份数据，走缓存等于什么都没刷新
    // （实测踩到：提示「已被他人修改」后重新加载，看到的还是自己原来的内容）
    // 两次 fresh 读：① 弹框前读云端最新版本（用于显示最后修改时间）② 用户选「重新加载」后 load
    const freshCalls = vi.mocked(repository.getSession).mock.calls.filter((c) => c[1]?.fresh)
    expect(freshCalls.length).toBe(2)
    expect(freshCalls.every((c) => c[0] === 'session-1')).toBe(true)
    vi.useRealTimers()
  })

  it('版本冲突选「覆盖保存」：这次不带版本条件写入，用户刚填的内容不能丢', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: IRS }) }))
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession)
      .mockRejectedValueOnce(Object.assign(new Error('冲突'), { name: 'ConflictError' }))
      .mockResolvedValue('2024-01-10T11:00:00.000000+00:00')
    mocks.showConfirmDialog.mockRejectedValueOnce(new Error('cancel')) // 点「覆盖保存」

    await fieldInput(w, '记录人').setValue('李护士')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()

    expect(repository.saveSession).toHaveBeenCalledTimes(2)
    // ⚠️ 覆盖时必须传 null（不带版本条件）。曾经这里传的是「刚取回的版本号」，
    // 而 getSession 是缓存优先的、拿回来的还是旧版本 → 又冲突一次、再弹一次窗，
    // 用户点了「覆盖保存」却什么都没写进去（实测：界面显示 62.5，库里还是 62）。
    expect(vi.mocked(repository.saveSession).mock.calls[1][1]).toBeNull()
    vi.useRealTimers()
  })

  it('记录已被另一端删除：提示并回首页（重试没有意义）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData())
    vi.mocked(repository.saveSession).mockRejectedValueOnce(Object.assign(new Error('没了'), { name: 'NotFoundError' }))

    await fieldInput(w, '记录人').setValue('李护士')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith('这条记录已被删除')
    expect(router.currentRoute.value.path).toBe('/')
    vi.useRealTimers()
  })

  /**
   * 不良反应是整表替换（「列表之外的全删」）：另一位家属同时勾了一项时，
   * 按我这份列表去替换会把他勾的当「已取消」删掉。
   */
  it('不良反应被其他人改过：提示并重新加载，不按我这份列表去删', async () => {
    const w = await mountSession(defaultData({ reactions: [makeReaction({ id: 'r1', sessionId: 'session-1' })] }))
    vi.mocked(repository.replaceAdverseReactions).mockRejectedValueOnce(
      Object.assign(new Error('冲突'), { name: 'ConflictError' }),
    )
    vi.mocked(repository.listAdverseReactions).mockClear()

    await w.findAll('.chip').find((c) => c.text() === '抽筋')!.trigger('click')
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith('不良反应已被其他人修改，已为你重新加载')
    // 同样必须 fresh，否则读回的还是冲突前那份列表
    expect(repository.listAdverseReactions).toHaveBeenCalledWith('session-1', { fresh: true })
  })

  it('不良反应保存时带上「我读到的 id 快照」（整表替换的乐观锁）', async () => {
    const w = await mountSession(
      defaultData({ reactions: [makeReaction({ id: 'r1', sessionId: 'session-1' }), makeReaction({ id: 'r2', sessionId: 'session-1' })] }),
    )
    vi.mocked(repository.replaceAdverseReactions).mockClear()

    await w.findAll('.chip').find((c) => c.text() === '抽筋')!.trigger('click')
    await flushPromises()

    expect(vi.mocked(repository.replaceAdverseReactions).mock.calls[0][2]).toEqual(['r1', 'r2'])
  })

  /**
   * 「标记中止」也是一次**整行覆盖**（状态 + 中止信息）。
   * 曾经它调 `repository.saveSession(s)` **完全没带版本号** —— 无条件覆盖，
   * 会把另一位家属刚改的体重整段抹掉；而且用 `tryWrite` 吞掉了 ConflictError，
   * 分不清「冲突」和「网络失败」。评审发现后修复，这里钉住。
   */
  it('标记中止也必须带乐观锁版本号', async () => {
    const IRS = '2024-01-10T09:00:00.000000+00:00'
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: IRS }) }))

    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()

    // 只要**存在**一次带版本号的中止写入即可（挂载时表单回填还可能触发一次防抖保存）
    const statusCall = vi
      .mocked(repository.saveSession)
      .mock.calls.find((c) => (c[0] as { status: string }).status === 'aborted')
    expect(statusCall, '没有发出「中止」的保存请求').toBeTruthy()
    expect(statusCall![1]).toBe(IRS)
  })

  /**
   * 状态类写入冲突时**不能**走「覆盖保存」：那条路径最终调 `persistSession`，
   * 而它只写表单字段（日期/体重/备注），**不含 status / 中止信息** ——
   * 用户会看到「已保存」，可这次的状态改动其实被丢掉了。
   */
  it('状态保存冲突：提示重新操作，不倒「覆盖保存」也不谎报「已保存」', async () => {
    // 表单回填会挂一次 400ms 防抖保存，先用假定时器放它过去，
    // 否则它会先消耗掉下面的 mock，测的就不是「状态保存」这条路径了
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({
        // 注意：patch 会整个替换 session，必须自己把下机后体重带上，
        // 否则「标记完成」会走「请先填写下机后体重」那条分支
        session: makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: '2024-01-10T09:00:00Z' }),
      }),
    )
    await vi.advanceTimersByTimeAsync(500)

    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession).mockRejectedValue(Object.assign(new Error('冲突'), { name: 'ConflictError' }))
    mocks.showToast.mockClear()
    mocks.showConfirmDialog.mockClear()

    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith(expect.stringContaining('请重新操作'))
    expect(mocks.showToast).not.toHaveBeenCalledWith('已保存')
    // 不该弹「重新加载 / 覆盖保存」的选择框 —— 覆盖在这条路径上会丢数据
    expect(mocks.showConfirmDialog).not.toHaveBeenCalled()
    vi.useRealTimers()
  })
})

describe('SessionView · H2 多设备：只在未改动时合并远端新值', () => {
  it('另一端刚改了体重并标记完成：本机未改动时会合并显示新值', async () => {
    const w = await mountSession()
    expect(weightInputs(w)[1].element.value).toBe('77')

    vi.mocked(repository.getSession).mockResolvedValue(
      makeSession({
        id: 'session-1',
        date: '2024-01-10',
        preWeightMeasured: 80,
        postWeightMeasured: 55.5,
        wheelchairWeightUsed: 20,
        rinseBackVolumeUsed: 300,
        status: 'completed',
        updatedAt: 1_700_000_500_000,
      }),
    )
    cacheVersion.value += 1
    await flushPromises()

    expect(weightInputs(w)[1].element.value).toBe('55.5')
    expect(w.find('.status-badge').text()).toBe('已完成')
    // 合并本身不写库
    expect(repository.saveSession).not.toHaveBeenCalled()
  })

  it('用户正在输入时 cacheVersion 自增：绝不覆盖正在输入的内容（AGENTS.md 约定）', async () => {
    const w = await mountSession()
    await fieldInput(w, '记录人').setValue('李护士')

    vi.mocked(repository.getSession).mockResolvedValue(
      makeSession({ id: 'session-1', operator: '王医生', updatedAt: 1_700_000_500_000 }),
    )
    cacheVersion.value += 1
    await flushPromises()

    expect(fieldInput(w, '记录人').element.value).toBe('李护士')
  })

  it('远端数据并不更新（updatedAt 更旧）时不合并，避免把刚保存的值顶回去', async () => {
    const w = await mountSession()

    vi.mocked(repository.getSession).mockResolvedValue(
      makeSession({ id: 'session-1', postWeightMeasured: 66, updatedAt: 1 }),
    )
    cacheVersion.value += 1
    await flushPromises()

    expect(weightInputs(w)[1].element.value).toBe('77')
  })

  it('记录已被另一端删除：不复活、不回写，也不打断用户', async () => {
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.getSession).mockResolvedValue(undefined)

    cacheVersion.value += 1
    await flushPromises()

    expect(repository.saveSession).not.toHaveBeenCalled()
    expect(w.find('.status-badge').exists()).toBe(true)
  })
})

describe('SessionView · H4 只读角色看不到编辑入口', () => {
  it('挂载时会拉取当前角色（本地模式由 store 自己跳过）', async () => {
    await mountSession()
    expect(mocks.refreshCurrentRole).toHaveBeenCalled()
  })

  it('只读角色：隐藏状态切换、＋记录、编辑/删除图标与删除整条入口，并给出提示', async () => {
    setReadOnly(true)
    const w = await mountSession(
      defaultData({
        bps: [makeBp({ id: 'bp1', systolic: 130, diastolic: 80 })],
        glucoses: [makeBg({ id: 'bg1', value: 6.5 })],
        flows: [makeBf({ id: 'bf1', value: 250 })],
      }),
    )

    expect(w.find('.readonly-banner').text()).toContain('只读成员')
    expect(w.find('.status-actions').exists()).toBe(false)
    expect(w.find('.abort-box button').exists()).toBe(false)
    expect(w.findAll('button').some((b) => b.text().includes('＋ 记录'))).toBe(false)
    expect(w.find('.van-icon-edit').exists()).toBe(false)
    expect(w.find('.danger-zone').exists()).toBe(false)
    // 数据本身仍然看得到
    expect(w.text()).toContain('130 / 80')
    expect(w.text()).toContain('250')
  })

  it('只读角色：体重/日期/备注不可编辑，不良反应点不动（不会写库）', async () => {
    setReadOnly(true)
    const w = await mountSession()

    expect(weightInputs(w).every((i) => i.element.readOnly)).toBe(true)
    expect(fieldInput(w, '透析日期').element.readOnly).toBe(true)
    // 备注已改成多行 textarea（长内容换行完整显示），只读时同样不可编辑
    expect(fieldInput(w, '备注', 'textarea').element.readOnly).toBe(true)

    await w.findAll('.chip').find((c) => c.text() === '抽筋')!.trigger('click')
    await flushPromises()
    expect(repository.replaceAdverseReactions).not.toHaveBeenCalled()
    expect(w.findAll('.chip.active')).toHaveLength(0)
  })

  it('只读角色：「其他」不良反应只读展示，不再渲染可编辑输入框', async () => {
    setReadOnly(true)
    const w = await mountSession(
      defaultData({ reactions: [makeReaction({ id: 'ar1', type: 'other', detail: '发热' })] }),
    )

    expect(w.find('.readonly-other').text()).toContain('发热')
    expect(w.findAll('.van-field').some((f) => f.text().includes('其他'))).toBe(false)
  })
})

describe('SessionView · M1/M2 连点守卫', () => {
  it('连点「保存」只写一条血压（保存中按钮 loading、取消禁用）', async () => {
    let release!: () => void
    vi.mocked(repository.saveBloodPressure).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => resolve()
        }),
    )
    const w = await mountSession()

    await buttonByText(cardByTitle(w, '血压'), '记录').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '记录血压')
    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')

    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    // 提交中：保存按钮进入 loading（loading 期间 Vant 直接吞掉点击，源码的 saving 守卫是第二道防线）
    const busyBtn = popup.find('.van-button--loading')
    expect(busyBtn.exists()).toBe(true)
    await busyBtn.trigger('click')
    await flushPromises()

    expect(repository.saveBloodPressure).toHaveBeenCalledTimes(1)
    expect(vi.mocked(repository.saveBloodPressure).mock.calls[0][0].id).toBe('uuid-fixed-1')

    release()
    await flushPromises()
    expect(repository.saveBloodPressure).toHaveBeenCalledTimes(1)
  })

  it('连点「标记完成」只写一次状态', async () => {
    let release!: () => void
    vi.mocked(repository.saveSession).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => resolve()
        }),
    )
    const w = await mountSession()

    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    // 提交中：原按钮变 loading，连点不会把状态又翻回去
    const busyBtn = w.find('.status-actions .van-button--loading')
    expect(busyBtn.exists()).toBe(true)
    await busyBtn.trigger('click')
    await flushPromises()

    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    release()
    await flushPromises()
    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    expect(mocks.showToast).toHaveBeenCalledWith('已标记完成')
    expect(w.find('.status-badge').text()).toBe('已完成')
  })
})

describe('SessionView · M5 切回进行中会清空中止信息', () => {
  it('改为进行中：abortedAt/abortTags/abortReason 一起清空', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'aborted',
          abortedAt: new Date('2024-01-10T09:30:00').getTime(),
          abortTags: ['hypotension'],
          abortReason: '血压偏低',
        }),
      }),
    )
    vi.mocked(repository.saveSession).mockClear()

    await buttonByText(w.find('.status-actions'), '改为进行中').trigger('click')
    await flushPromises()

    const saved = vi.mocked(repository.saveSession).mock.calls[0][0]
    expect(saved.status).toBe('ongoing')
    expect(saved.abortedAt).toBeNull()
    expect(saved.abortTags).toEqual([])
    expect(saved.abortReason).toBeNull()
  })

  it('清空之后再「中止透析」：弹窗不会回填上一次的中止时间', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2024-01-10T14:20:00'))
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'aborted',
          abortedAt: new Date('2024-01-10T09:30:00').getTime(),
          abortTags: ['hypotension'],
          abortReason: '血压偏低',
        }),
      }),
    )

    await buttonByText(w.find('.status-actions'), '改为进行中').trigger('click')
    await flushPromises()
    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()

    const popup = popupByText(w, '常用原因（可多选）')
    expect(fieldInput(popup, '中止日期').element.value).toBe('2024-01-10')
    expect(fieldInput(popup, '中止时间').element.value).toBe('14:20')
    expect(popup.findAll('.chip.active')).toHaveLength(0)
  })
})

describe('SessionView · M6 数值量程校验', () => {
  it('血糖 999 不写库，只提示', async () => {
    const w = await mountSession()

    await buttonByText(cardByTitle(w, '血糖'), '记录').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '记录血糖')
    await fieldInput(popup, '血糖值').setValue('999')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(repository.saveBloodGlucose).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith('血糖应在 0.5~50 mmol/L 之间，请检查输入')
  })

  it('血流量 99999 与粘贴进来的 -5 都不写库', async () => {
    const w = await mountSession()

    await buttonByText(cardByTitle(w, '血流量'), '记录').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '记录血流量')
    await fieldInput(popup, '血流量').setValue('99999')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()
    await fieldInput(popup, '血流量').setValue('-5')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(repository.saveBloodFlow).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith('血流量应在 0~600 ml/min 之间，请检查输入')
  })

  it('血压 500/500 不写库，只提示', async () => {
    const w = await mountSession()

    await buttonByText(cardByTitle(w, '血压'), '记录').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '记录血压')
    await fieldInput(popup, '高压').setValue('500')
    await fieldInput(popup, '低压').setValue('500')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(repository.saveBloodPressure).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith('血压应在 40~300/20~200 mmHg 之间，请检查输入')
  })

  it('详情页体重越界：不写库并提示（同一个提示不重复弹）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockClear()

    await weightInputs(w)[1].setValue('5')
    await vi.advanceTimersByTimeAsync(400)
    await weightInputs(w)[1].setValue('5.5')
    await vi.advanceTimersByTimeAsync(400)

    expect(repository.saveSession).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledTimes(1)
    expect(mocks.showToast).toHaveBeenCalledWith('下机后体重需在 20~200kg 之间（未保存）')
    vi.useRealTimers()
  })

  /**
   * 回归（本轮修）：越界时**离开页面要每次都提示**。
   *
   * 提示去重（`rangeTip !== lastRangeTip`）本来是为了别让每次防抖保存都骚扰用户，
   * 但它把「离开时被拦下」也一起静默了：第二次点返回会被 `return false` 拦下、一个提示都没有，
   * 用户只会觉得 App 卡死了。所以离开时（`forLeave`）必须绕过这个去重。
   */
  it('越界后离开页面：每次点返回都有提示（第二次起不能静默拦下）', async () => {
    // 先让一次防抖保存跑起来，把「同一条提示只弹一次」的去重状态置上 ——
    // 否则这条用例守不住：lastRangeTip 还是空的，无论有没有 forLeave 都会弹
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession()
    await weightInputs(w)[1].setValue('5') // 越界（下机后体重需 20~200kg）
    await vi.advanceTimersByTimeAsync(400)
    expect(mocks.showToast).toHaveBeenCalledWith(expect.stringContaining('未保存'))
    vi.useRealTimers()
    expect(router.currentRoute.value.path).toBe('/session/session-1')

    // 第二次尝试离开：仍然必须有提示，且用户选「留下重试」→ 留在页面
    mocks.showToast.mockClear()
    mocks.showConfirmDialog.mockRejectedValueOnce(new Error('cancel'))
    await router.push('/')
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith(expect.stringContaining('未保存'))
    expect(router.currentRoute.value.path).toBe('/session/session-1')
  })

  it('量程内的体重照常保存（不能把正常输入也拦掉）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession()
    vi.mocked(repository.saveSession).mockClear()

    await weightInputs(w)[1].setValue('55.5')
    await vi.advanceTimersByTimeAsync(400)

    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    expect(vi.mocked(repository.saveSession).mock.calls[0][0].postWeightMeasured).toBe(55.5)
    vi.useRealTimers()
  })

  it('全角（中文输入法）逗号当小数点：70，5 → 70.5（不是 705）', async () => {
    const w = await mountSession()

    await weightInputs(w)[0].setValue('70，5')

    expect(weightInputs(w)[0].element.value).toBe('70.5')
  })
})

describe('SessionView · M8 删除文案与提示', () => {
  it('删除血压：确认文案带上时间与数值，删完提示「已删除」', async () => {
    const w = await mountSession(
      defaultData({
        bps: [makeBp({ id: 'bp1', measuredAt: new Date('2024-01-10T10:00:00').getTime(), systolic: 145, diastolic: 92 })],
      }),
    )

    await cardByTitle(w, '血压').find('.van-icon-delete-o').trigger('click')
    await flushPromises()

    expect(String(mocks.showConfirmDialog.mock.calls[0][0].message)).toBe('删除 10:00 的血压（145/92）？')
    expect(mocks.showToast).toHaveBeenCalledWith('已删除')
  })

  it('删除整条记录：文案写明日期并补齐「血流量」', async () => {
    const w = await mountSession()

    await buttonByText(w, '删除本条记录').trigger('click')
    await flushPromises()

    const msg = String(mocks.showConfirmDialog.mock.calls[0][0].message)
    expect(msg).toContain('1月10日 周三') // 2024-01-10 是周三
    expect(msg).toContain('血流量')
  })
})

describe('SessionView · 加载失败可重试 + L3 删除入口位置', () => {
  it('加载失败：骨架收起、显示错误态与「重试」；重试成功后渲染内容', async () => {
    vi.mocked(repository.getSession).mockRejectedValueOnce(new Error('offline'))
    const w = await mountSession()

    expect(w.findComponent({ name: 'VanSkeleton' }).exists()).toBe(false)
    expect(w.find('.load-error-text').text()).toContain('加载失败')
    expect(w.find('.weight-input').exists()).toBe(false)

    await buttonByText(w, '重试').trigger('click')
    await flushPromises()

    expect(w.find('.load-error').exists()).toBe(false)
    expect(w.find('.status-badge').text()).toBe('进行中')
    expect(weightInputs(w)[1].element.value).toBe('77')
  })

  it('删除入口在页面底部危险区，右上角只留「报告」（L3：两个图标原来只隔 16px）', async () => {
    const w = await mountSession()

    expect(w.find('.van-nav-bar .van-icon-description').exists()).toBe(true)
    expect(w.find('.van-nav-bar .van-icon-delete-o').exists()).toBe(false)
    expect(w.findAll('button').some((b) => b.text().includes('删除本条记录'))).toBe(true)
  })
})

/**
 * 需求①（组件侧）：进行中的记录按「当前病人档案」的轮椅及衣物重量 / 回水量实时计算，
 * 标记完成 / 中止时把档案值固化进快照。
 *
 * 守的缺陷（用户真实场景）：天气转冷加了衣服，家属在设置里把 13.4 改成 13.5；
 * 之后打开那条进行中的记录 —— 实际体重还是按 13.4 算的，用户只能把整条记录删掉重录。
 */
describe('SessionView · 进行中按当前档案计算（需求①）', () => {
  /** 默认数据：上机 80.0 / 档案轮椅 20.0 → 上机前实际 60.0 */
  it('进行中：档案里的轮椅重量不同，上机前实际立刻不同（不用删记录重录）', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({ id: 'session-1', status: 'ongoing', preWeightMeasured: 80, postWeightMeasured: 77 }),
        patient: makePatient({ wheelchairWeight: 10 }),
      }),
    )

    // 80 - 10 = 70.0（若还用创建时的快照 20，会是 60.0）
    expect(w.findAll('.flow-val')[0].text()).toBe('70.0kg')
    expect(w.findAll('.flow-val')[1].text()).toBe('67.0kg')
  })

  it('进行中：界面明确写出「按当前档案计算」的口径（否则用户以为历史都被改了）', async () => {
    const w = await mountSession(defaultData({ patient: makePatient({ wheelchairWeight: 13.4, rinseBackVolume: 500 }) }))

    const hint = w.find('.live-hint')
    expect(hint.exists()).toBe(true)
    expect(hint.text()).toContain('进行中：按当前档案计算')
    expect(hint.text()).toContain('13.4kg')
    expect(hint.text()).toContain('500ml')
    expect(hint.classes()).not.toContain('snapshot-hint')
  })

  it('已完成的记录：改档案后数字不变，并说明「不受之后修改档案影响」', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'completed',
          preWeightMeasured: 80,
          postWeightMeasured: 77,
          wheelchairWeightUsed: 13.4,
          rinseBackVolumeUsed: 300,
        }),
        patient: makePatient({ wheelchairWeight: 10, rinseBackVolume: 800 }),
      }),
    )

    expect(w.findAll('.flow-val')[0].text()).toBe('66.6kg') // 80 - 13.4（快照），不是 70.0
    const hint = w.find('.live-hint')
    expect(hint.classes()).toContain('snapshot-hint')
    expect(hint.text()).toContain('不受之后修改档案影响')
    expect(hint.text()).toContain('13.4kg')
  })

  // ⚠️ 档案读不到（离线且本机没缓存 / 还没建档案）时绝不能把重量当 0：
  // 实际体重会凭空多出「一辆轮椅」（80 → 80.0 而不是 66.6），报告数字全错。
  it('档案读不到时回退记录里的快照，不把轮椅当成 0kg', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'ongoing',
          preWeightMeasured: 80,
          wheelchairWeightUsed: 13.4,
          rinseBackVolumeUsed: 300,
        }),
        patient: null,
      }),
    )

    expect(w.findAll('.flow-val')[0].text()).toBe('66.6kg') // 80 - 13.4
    // 拿不到档案时不显示「按当前档案计算」，避免误导
    expect(w.find('.live-hint').exists()).toBe(false)
  })

  it('已中止的记录同样用快照，不跟着档案走', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'aborted',
          preWeightMeasured: 80,
          wheelchairWeightUsed: 13.4,
        }),
        patient: makePatient({ wheelchairWeight: 10 }),
      }),
    )

    expect(w.findAll('.flow-val')[0].text()).toBe('66.6kg') // 不是 70.0
    expect(w.find('.live-hint').classes()).toContain('snapshot-hint')
  })

  /**
   * 标记完成那一刻必须把**当前档案值**固化进快照。
   * 不固化的话，快照会停在一个用户根本没确认过的旧值上；
   * 而展示层在「进行中」时读档案，完成后才读快照 —— 两边不一致会让数字莫名跳变。
   */
  it('改档案后标记完成：落库的 wheelchairWeightUsed / rinseBackVolumeUsed 是新档案值', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'ongoing',
          preWeightMeasured: 80,
          postWeightMeasured: 77,
          wheelchairWeightUsed: 13.4,
          rinseBackVolumeUsed: 300,
        }),
        patient: makePatient({ wheelchairWeight: 10, rinseBackVolume: 500 }),
      }),
    )
    vi.mocked(repository.saveSession).mockClear()

    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    const saved = vi.mocked(repository.saveSession).mock.calls[0][0]
    expect(saved.status).toBe('completed')
    expect(saved.wheelchairWeightUsed).toBe(10) // 固化的是新档案值，不是创建时的 13.4
    expect(saved.rinseBackVolumeUsed).toBe(500)
  })

  it('改档案后中止透析：快照同样固化为新档案值', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'ongoing',
          preWeightMeasured: 80,
          wheelchairWeightUsed: 13.4,
          rinseBackVolumeUsed: 300,
        }),
        patient: makePatient({ wheelchairWeight: 10, rinseBackVolume: 500 }),
      }),
    )
    vi.mocked(repository.saveSession).mockClear()

    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()

    const saved = vi.mocked(repository.saveSession).mock.calls[0][0]
    expect(saved.status).toBe('aborted')
    expect(saved.wheelchairWeightUsed).toBe(10)
    expect(saved.rinseBackVolumeUsed).toBe(500)
  })

  it('标记完成后，之后再改档案不影响这条记录（界面文案切换为「使用当时保存的」）', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'ongoing',
          preWeightMeasured: 80,
          postWeightMeasured: 77,
          wheelchairWeightUsed: 13.4,
          rinseBackVolumeUsed: 300,
        }),
        patient: makePatient({ wheelchairWeight: 10, rinseBackVolume: 500 }),
      }),
    )
    expect(w.findAll('.flow-val')[0].text()).toBe('70.0kg')

    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    // 完成后仍按固化后的 10kg 算（70.0），但文案已切成「不受之后修改档案影响」
    expect(w.findAll('.flow-val')[0].text()).toBe('70.0kg')
    expect(w.find('.live-hint').classes()).toContain('snapshot-hint')
    expect(w.find('.live-hint').text()).toContain('10.0kg')
  })

  // 状态写库失败必须把快照字段一起回滚：否则页面显示「按新重量算的体重 + 状态还是进行中」，
  // 而库里两样都没变 —— 用户下次再点「标记完成」会拿错误的快照覆盖正确的。
  //
  // ⚠️ 这条用例必须断言到**回滚后的 session 对象本身**：只断言「界面数字」和「重试时的 payload」
  // 是不够的（评审实测过）—— 回滚成进行中后展示层又走「按当前档案计算」，
  // 数字与重试 payload 都会被实时档案重新算一遍，恰好都正确，于是**假绿**。
  it('状态保存失败：快照字段一起回滚（页面不能显示库里并不存在的快照）', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'ongoing',
          preWeightMeasured: 80,
          postWeightMeasured: 77,
          wheelchairWeightUsed: 13.4,
          rinseBackVolumeUsed: 300,
        }),
        patient: makePatient({ wheelchairWeight: 10, rinseBackVolume: 500 }),
      }),
    )
    vi.mocked(repository.saveSession).mockRejectedValueOnce(new Error('offline'))

    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    expect(w.find('.status-badge').text()).toBe('进行中')
    // 回滚成进行中 → 又走「按当前档案计算」（10kg → 70.0）
    expect(w.findAll('.flow-val')[0].text()).toBe('70.0kg')

    // 关键断言：被 saveSession 收到的那个对象，回滚后要变回原始快照值。
    // 若 statusSnapshot 漏了这两个字段，它们会停在档案值（10 / 500），这条就会红。
    const attempted = vi.mocked(repository.saveSession).mock.calls[0][0]
    expect({
      wheelchairWeightUsed: attempted.wheelchairWeightUsed,
      rinseBackVolumeUsed: attempted.rinseBackVolumeUsed,
    }).toEqual({ wheelchairWeightUsed: 13.4, rinseBackVolumeUsed: 300 })
    // 再进行第二次时也必须带原始快照（说明内部对象确实回滚了，不是被实时档案碰巧算对）
    vi.mocked(repository.saveSession).mockClear()
    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()
    expect(vi.mocked(repository.saveSession).mock.calls[0][0].wheelchairWeightUsed).toBe(10)
  })

  /**
   * 需求①的另一半：**另一端改了档案，本机开着详情页也要跟着变**。
   *
   * 原来的用例只覆盖了「挂载时读一次 patient」，没有覆盖 `mergeRemoteIfUntouched` 里
   * 那条 `if (p) patient.value = p` —— 把它改成 `if (false && p)`，全部 173 条用例照样绿。
   * 后果正是注释里写的那个场景：A 手机改完重量，B 手机开着详情页看到的还是旧的实际体重。
   */
  it('另一端改档案后，本机详情页跟着更新实际体重（进行中）', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'ongoing',
          preWeightMeasured: 80,
          postWeightMeasured: null,
          wheelchairWeightUsed: 20,
          updatedAt: 1_000,
        }),
        patient: makePatient({ wheelchairWeight: 20 }),
      }),
    )
    // 挂载时：80 − 20 = 60
    expect(w.findAll('.flow-val')[0].text()).toBe('60.0kg')

    // 另一端把档案改成 13.4，并触发一次缓存刷新（cacheVersion 变化 → mergeRemoteIfUntouched）
    vi.mocked(repository.getPatient).mockResolvedValue(makePatient({ wheelchairWeight: 13.4 }))
    cacheVersion.value += 1
    await flushPromises()

    // 80 − 13.4 = 66.6，说明本页读到了新档案
    expect(w.findAll('.flow-val')[0].text()).toBe('66.6kg')
    expect(w.find('.live-hint').text()).toContain('13.4kg')
  })

  /**
   * P2：`patient.value = p` 原本在第二次 `stateSnapshot()` 复查**之前**执行。
   *
   * 场景：用户在详情页改「记录人」/「上机前称重」，此时另一端改了档案并触发后台刷新 →
   * `mergeRemoteIfUntouched` 里 `stateSnapshot() !== knownSnapshot` 会挡住**表单回填**，
   * 但 `patient.value` 已经被换掉了 → 页面上「上机前实际 / 计划脱水」等**派生数字跳变**，
   * 而用户正在输入。虽然表单没被覆盖，数字突然变化同样会让人以为「我填错了」。
   *
   * ⚠️ 第四轮测试评审实测：本条用例原本是**假绿** —— `getPatient` 立即 resolve，
   * `patient.value` 的赋值落在「用户输入」**之前**，所以删掉复查、或把赋值移回复查之前，
   * 它都照样绿（`1 passed | 122 skipped`）。现在改成**把 `getPatient` 挂在 promise 上**，
   * 让用户输入发生在 `await` 期间，才真正测得到赋值时机。
   *
   * 判别力（实测）：`patient.value = p` 移回复查之前 → 本用例红
   * （`expected '66.6kg' to be '60.0kg'`）。
   */
  it('用户正在输入时后台刷新：派生数字也不许跳变（把网络挂住才测得到时序）', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'ongoing',
          preWeightMeasured: 80,
          postWeightMeasured: null,
          wheelchairWeightUsed: 20,
          updatedAt: 1_000,
        }),
        patient: makePatient({ wheelchairWeight: 20 }),
      }),
    )
    // 挂载时：80 − 20 = 60
    expect(w.findAll('.flow-val')[0].text()).toBe('60.0kg')

    // 把 getPatient 挂住，让「用户输入」能发生在 await 期间
    let releasePatient: (v: ReturnType<typeof makePatient>) => void = () => {}
    vi.mocked(repository.getPatient).mockReturnValue(
      new Promise((resolve) => {
        releasePatient = resolve as never
      }) as never,
    )

    // 触发后台刷新（进入 await，卡在挂住的 getPatient 上）
    cacheVersion.value += 1
    await flushPromises()

    // 用户**在等待期间**开始输入（stateSnapshot 与 knownSnapshot 不再相等）
    await fieldInput(w, '记录人').setValue('李护士')

    // 网络回来：另一端把档案改成 13.4
    releasePatient(makePatient({ wheelchairWeight: 13.4 }))
    await flushPromises()
    await flushPromises()

    // 用户正在输入 → 合并整体跳过，派生数字必须还是 60.0（不能跳到 66.6）
    expect(w.findAll('.flow-val')[0].text()).toBe('60.0kg')
    expect(fieldInput(w, '记录人').element.value).toBe('李护士')
  })

  /**
   * 中级-2（第三轮独立评审）：P2 声称「`patient.value = p` 已移到复查之后」，
   * 但 `mergeRemoteIfUntouched` 里曾**同时**留着一处在 `await` 之后、复查之前的赋值
   * （`if (p) patient.value = p` 在 `if (!s) return` 之前）。既有 P2 用例是**假绿**：
   * 它没有把网络挂住，`getPatient` 立即 resolve，那行赋值落在用户输入**之前**，
   * 所以永远测不到 —— 评审实测：删掉那一行，该用例照样绿。
   *
   * 这条用例把 `getPatient` 挂在 promise 上，让「用户输入」发生在 `await` **期间**，
   * 才能真正区分赋值时机。判别力：把 `patient.value = p` 移回复查之前 → 本用例红。
   */
  it('后台刷新在途时用户开始输入：派生数字不许跳变（把网络挂住才测得到时序）', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'ongoing',
          preWeightMeasured: 80,
          postWeightMeasured: null,
          wheelchairWeightUsed: 20,
          updatedAt: 1_000,
        }),
        patient: makePatient({ wheelchairWeight: 20 }),
      }),
    )
    expect(w.findAll('.flow-val')[0].text()).toBe('60.0kg')

    // 把 getPatient 挂住：返回一个手动 resolve 的 promise
    let releasePatient: (v: ReturnType<typeof makePatient>) => void = () => {}
    vi.mocked(repository.getPatient).mockReturnValue(
      new Promise((resolve) => {
        releasePatient = resolve as never
      }) as never,
    )

    // 触发后台刷新（进入 await，卡在挂住的 getPatient 上）
    cacheVersion.value += 1
    await flushPromises()

    // 用户**在等待期间**开始输入（此时 merge 还没走到复查）
    await fieldInput(w, '记录人').setValue('李护士')
    expect(fieldInput(w, '记录人').element.value).toBe('李护士')

    // 网络回来：另一端把档案改成 13.4
    releasePatient(makePatient({ wheelchairWeight: 13.4 }))
    await flushPromises()

    // 用户正在输入 → 合并必须整体跳过：派生数字仍是 60.0（80−20），不能跳到 66.6
    expect(w.findAll('.flow-val')[0].text()).toBe('60.0kg')
    expect(fieldInput(w, '记录人').element.value).toBe('李护士')
  })

  it('已完成的记录：另一端改档案后本页数字不变，且不多发一次 getPatient', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'completed',
          preWeightMeasured: 80,
          postWeightMeasured: 77,
          wheelchairWeightUsed: 20,
          updatedAt: 1_000,
        }),
        patient: makePatient({ wheelchairWeight: 20 }),
      }),
    )
    expect(w.findAll('.flow-val')[0].text()).toBe('60.0kg')
    const callsBefore = vi.mocked(repository.getPatient).mock.calls.length

    vi.mocked(repository.getPatient).mockResolvedValue(makePatient({ wheelchairWeight: 13.4 }))
    cacheVersion.value += 1
    await flushPromises()

    // 已完成的用快照，档案怎么改都不动
    expect(w.findAll('.flow-val')[0].text()).toBe('60.0kg')
    // 也不该为了一次无关的刷新多发一趟档案请求（已完成用不到档案）
    expect(vi.mocked(repository.getPatient).mock.calls.length).toBe(callsBefore)
  })

  it('回水量跟着档案变：机器超滤（= 计划脱水 + 回水/1000）跟着变', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'ongoing',
          preWeightMeasured: 80,
          postWeightMeasured: 77,
          wheelchairWeightUsed: 20,
          rinseBackVolumeUsed: 300,
        }),
        patient: makePatient({ wheelchairWeight: 20, rinseBackVolume: 500 }),
      }),
    )

    // 机器超滤 = 计划脱水（60.0 - 60.0 = 0）+ 回水 0.5 = 0.5（回水跟着档案走，不算快照的 0.3）
    expect(w.find('.uf-meta').text()).toContain('回水 500ml')
    expect(w.find('.uf-meta').text()).toContain('机器超滤 0.5L')
  })
})

/**
 * 需求③：血压增加心率（pulse，可空）。
 *
 * 守的缺陷：心率是选填项。若「不填」被存成 0，趋势图会出现一条贴地的假曲线，
 * 医生会以为患者心率 0；若越界值（300 / 10）能入库，图会被拉变形。
 */
describe('SessionView · 血压心率（需求③）', () => {
  async function openBpPopup(w: VueWrapper): Promise<DOMWrapper<Node>> {
    await buttonByText(cardByTitle(w, '血压'), '记录').trigger('click')
    await flushPromises()
    return popupByText(w, '记录血压')
  }

  it('不填心率：存成 null（不是 0），提示里也不出现「心率」', async () => {
    const w = await mountSession()
    const popup = await openBpPopup(w)

    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    const bp = vi.mocked(repository.saveBloodPressure).mock.calls[0][0]
    expect(bp.pulse).toBeNull()
    expect(bp.pulse).not.toBe(0)
    expect(mocks.showToast).toHaveBeenCalledWith('已保存：血压 135/85 正常')
  })

  it('填了心率：存成整数，并在提示里带上心率', async () => {
    const w = await mountSession()
    const popup = await openBpPopup(w)

    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')
    await fieldInput(popup, '心率').setValue('88')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    const bp = vi.mocked(repository.saveBloodPressure).mock.calls[0][0]
    expect(bp.pulse).toBe(88)
    expect(mocks.showToast).toHaveBeenCalledWith('已保存：血压 135/85，心率 88 正常')
  })

  it('心率是小数时四舍五入成整数（与高压低压口径一致）', async () => {
    const w = await mountSession()
    const popup = await openBpPopup(w)

    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')
    await fieldInput(popup, '心率').setValue('88.6')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(vi.mocked(repository.saveBloodPressure).mock.calls[0][0].pulse).toBe(89)
  })

  // 量程 30~250：300 几乎肯定是「把高压的百位数手滑填进来」，10 是濒死值，
  // 这类数进库后趋势图会彻底变形，医生无从判断。
  it.each([
    ['300', '过高'],
    ['251', '刚过上限'],
    ['10', '过低'],
    ['29', '刚低于下限'],
  ])('心率 %s（%s）越界：拦下不写库并提示', async (value) => {
    const w = await mountSession()
    const popup = await openBpPopup(w)

    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')
    await fieldInput(popup, '心率').setValue(value)
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(repository.saveBloodPressure).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith('心率应在 30~250 bpm 之间，请检查输入')
    // 弹窗不关：内容还在，用户可以直接改
    expect(popupByText(w, '记录血压').isVisible()).toBe(true)
  })

  it.each(['30', '250', '88'])('心率 %s 在量程边界内：照常保存', async (value) => {
    const w = await mountSession()
    const popup = await openBpPopup(w)

    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')
    await fieldInput(popup, '心率').setValue(value)
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(vi.mocked(repository.saveBloodPressure).mock.calls[0][0].pulse).toBe(Number(value))
  })

  it('填了无法解析的心率（如单个字母）：当作没填，不影响整条血压保存', async () => {
    const w = await mountSession()
    const popup = await openBpPopup(w)

    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')
    await fieldInput(popup, '心率').setValue('abc')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    // 不能因为手滑多打一个字就整条血压存不进去
    expect(repository.saveBloodPressure).toHaveBeenCalledTimes(1)
    expect(vi.mocked(repository.saveBloodPressure).mock.calls[0][0].pulse).toBeNull()
  })

  it('编辑老记录（pulse = null）：心率输入框回填空串，不显示 "null"/"undefined"', async () => {
    const w = await mountSession(defaultData({ bps: [makeBp({ id: 'bp1', sessionId: 'session-1', pulse: null })] }))

    await cardByTitle(w, '血压').find('.van-icon-edit').trigger('click')
    await flushPromises()

    const popup = popupByText(w, '编辑血压')
    const pulseInput = fieldInput(popup, '心率')
    expect(pulseInput.element.value).toBe('')
    expect(pulseInput.element.value).not.toBe('null')
    expect(pulseInput.element.value).not.toBe('undefined')
  })

  it('编辑有心率的记录：心率输入框回填该值，保存时沿用', async () => {
    const w = await mountSession(defaultData({ bps: [makeBp({ id: 'bp1', sessionId: 'session-1', pulse: 72 })] }))

    await cardByTitle(w, '血压').find('.van-icon-edit').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '编辑血压')
    expect(fieldInput(popup, '心率').element.value).toBe('72')

    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    const bp = vi.mocked(repository.saveBloodPressure).mock.calls[0][0]
    expect(bp.id).toBe('bp1')
    expect(bp.pulse).toBe(72)
  })

  it('编辑时把心率清空：保存成 null（不是沿用旧值）', async () => {
    const w = await mountSession(defaultData({ bps: [makeBp({ id: 'bp1', sessionId: 'session-1', pulse: 72 })] }))

    await cardByTitle(w, '血压').find('.van-icon-edit').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '编辑血压')
    await fieldInput(popup, '心率').setValue('')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    expect(vi.mocked(repository.saveBloodPressure).mock.calls[0][0].pulse).toBeNull()
  })

  it('详情列表：有心率时显示 bpm，没有心率时不显示「心率 —」占位', async () => {
    const w = await mountSession(
      defaultData({
        bps: [
          makeBp({ id: 'bp1', measuredAt: new Date('2024-01-10T08:00:00').getTime(), pulse: 88 }),
          makeBp({
            id: 'bp2',
            measuredAt: new Date('2024-01-10T09:00:00').getTime(),
            systolic: 150,
            diastolic: 95,
            pulse: null,
          }),
        ],
      }),
    )

    const card = cardByTitle(w, '血压')
    const rows = recordRows(card)
    expect(rows[0].find('.pulse-val').text()).toContain('88')
    expect(rows[0].text()).toContain('bpm')
    // 老记录没有心率：不渲染占位（否则会显示成「心率 — bpm」）
    expect(rows[1].find('.pulse-val').exists()).toBe(false)
    expect(rows[1].text()).not.toContain('bpm')
    expect(rows[1].text()).not.toContain('心率')
  })

  it('关掉弹窗再打开：心率输入框已清空（不会把上一条的心率带过来）', async () => {
    const w = await mountSession()
    const popup = await openBpPopup(w)

    await fieldInput(popup, '心率').setValue('99')
    await buttonByText(popup, '取消').trigger('click')
    await flushPromises()

    await buttonByText(cardByTitle(w, '血压'), '记录').trigger('click')
    await flushPromises()

    expect(fieldInput(popupByText(w, '记录血压'), '心率').element.value).toBe('')
  })

  it('新增成功后重新打开：心率输入框也是空的（保存不残留）', async () => {
    const w = await mountSession()
    const popup = await openBpPopup(w)

    await fieldInput(popup, '高压').setValue('135')
    await fieldInput(popup, '低压').setValue('85')
    await fieldInput(popup, '心率').setValue('99')
    await buttonByText(popup, '保存').trigger('click')
    await flushPromises()

    await buttonByText(cardByTitle(w, '血压'), '记录').trigger('click')
    await flushPromises()

    expect(fieldInput(popupByText(w, '记录血压'), '心率').element.value).toBe('')
  })
})

/**
 * 评审 S1：**已中止的记录补录中止原因，绝不能改写冻结快照**。
 *
 * 这是本轮改动引入的真缺陷（评审实测复现）：`confirmAbort` 曾无条件
 * `snapshotConfigInto(s, patient.value)`，而「已中止」的记录在界面上有
 * 「补充中止原因 / 修改中止信息」入口 —— 那条路径是**编辑**，不是状态转换。
 *
 * 真实后果：2 个月前中止的一次透析（当时轮椅及衣物 13.4kg），今天档案改成 15kg，
 * 家属点开补录中止原因并确认 → 该记录的 `wheelchairWeightUsed` 被永久改成 15，
 * 上机前实际从 66.6 变成 65.0 —— 直接违反「历史报告数字不可变」。
 *
 * 现有 117 条用例里只有「ongoing → aborted」，没有「aborted → aborted（编辑）」，
 * 所以把 `prev.status === 'ongoing'` 判断删掉，整套用例照样全绿。
 */
describe('SessionView · 已中止记录补录原因不得改写历史（评审 S1）', () => {
  it('已中止 → 补录中止原因：快照保持原值，历史数字不变', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'aborted',
          preWeightMeasured: 80,
          postWeightMeasured: 77,
          // 当时（2 个月前）的冻结快照
          wheelchairWeightUsed: 13.4,
          rinseBackVolumeUsed: 300,
          abortedAt: new Date('2024-01-10T10:00:00').getTime(),
          abortTags: [],
          abortReason: null,
        }),
        // 今天档案已经改成 15kg / 500ml
        patient: makePatient({ wheelchairWeight: 15, rinseBackVolume: 500 }),
      }),
    )

    // 编辑前：按快照 80 − 13.4 = 66.6
    expect(w.findAll('.flow-val')[0].text()).toBe('66.6kg')
    vi.mocked(repository.saveSession).mockClear()

    // 已中止记录的「补充中止原因」按钮在 .abort-box 里（不在 .status-actions）
    await buttonByText(w.find('.abort-box'), '补充中止原因').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await popup.findAll('.chip').find((c) => c.text() === '低血压')!.trigger('click')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()

    const saved = vi.mocked(repository.saveSession).mock.calls[0][0]
    // 核心断言：快照绝不能被今天的档案值覆盖
    expect(saved.wheelchairWeightUsed).toBe(13.4)
    expect(saved.rinseBackVolumeUsed).toBe(300)
    // 但中止信息本身要照常写入
    expect(saved.status).toBe('aborted')
    expect(saved.abortTags).toEqual(['hypotension'])
    // 界面上历史数字也没变
    expect(w.findAll('.flow-val')[0].text()).toBe('66.6kg')
  })

  it('已完成 → 改中止信息：同样不改写快照（不是进行中就不该再固化）', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({
          id: 'session-1',
          status: 'completed',
          preWeightMeasured: 80,
          postWeightMeasured: 77,
          wheelchairWeightUsed: 13.4,
          rinseBackVolumeUsed: 300,
        }),
        patient: makePatient({ wheelchairWeight: 15, rinseBackVolume: 500 }),
      }),
    )
    vi.mocked(repository.saveSession).mockClear()

    // 已完成的记录点「标记中止」→ 这是一次状态变更（completed → aborted），
    // 但源状态不是 ongoing，所以同样不该用今天的档案改写历史快照
    await buttonByText(w.find('.status-actions'), '标记中止').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()

    const saved = vi.mocked(repository.saveSession).mock.calls[0][0]
    expect(saved.wheelchairWeightUsed).toBe(13.4)
    expect(saved.rinseBackVolumeUsed).toBe(300)
  })
})

/**
 * 评审 S2：**跨病人不得串用档案**。
 *
 * `currentPatientId` 是全局的，而记录的 `patientId` 来自路由参数，两者原本没有任何校验。
 * 可达路径（不是手工改 URL）：
 *   ① 首页打开病人 P1 的记录 A → `/session/A`
 *   ② 底部「设置」→ 切换病人到 P2（只 setCurrentPatientId，不改历史栈）
 *   ③ 按返回键回到 `/session/A`，本页重新挂载，此时 currentPatientId 已是 P2
 *   ④ 界面按 P2 的轮椅重量算出错误体重；若点「标记完成」，
 *      P2 的值会被固化进 P1 这条记录的冻结快照（不可逆）
 *
 * 修法：① `resolveEffectiveConfig` / `snapshotConfigInto` 内做归属校验（不匹配回退快照）；
 * ② `load()` 发现归属不符直接回首页（更早、更明确的拦截）。
 */
describe('SessionView · 跨病人归属校验（评审 S2）', () => {
  it('记录属于别的病人：直接回首页，不按当前病人的档案渲染', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const w = await mountSession(
      defaultData({
        // 记录属于 patient-A
        session: makeSession({
          id: 'session-1',
          patientId: 'patient-A',
          status: 'ongoing',
          preWeightMeasured: 80,
          wheelchairWeightUsed: 13.4,
        }),
        // 但当前病人是另一个（patient-B，轮椅 25kg）
        patient: makePatient({ id: 'patient-B', wheelchairWeight: 25 }),
      }),
    )

    // 这里用的是真实 router（onBeforeRouteLeave 需要真路由记录），所以断言路由已回首页
    expect(router.currentRoute.value.path).toBe('/')
    expect(mocks.showToast).toHaveBeenCalledWith(expect.stringContaining('其他病人'))
    // 绝不能出现按 25kg 算出来的 55.0
    expect(w.text()).not.toContain('55.0kg')
  })

  it('记录属于当前病人：正常渲染，不误判成跨病人', async () => {
    const w = await mountSession(
      defaultData({
        session: makeSession({ id: 'session-1', patientId: TEST_PATIENT_ID, status: 'ongoing', preWeightMeasured: 80 }),
        patient: makePatient({ id: TEST_PATIENT_ID, wheelchairWeight: 13.4 }),
      }),
    )

    expect(router.currentRoute.value.path).toBe('/session/session-1')
    // 80 − 13.4 = 66.6（进行中跟随档案）
    expect(w.findAll('.flow-val')[0].text()).toBe('66.6kg')
  })
})

/**
 * 单人编辑时的「假冲突」（本轮修复的主因）。
 *
 * 详情页有 3 个整行写入口：400ms 防抖的 `persistSession`、标记完成/改为进行中的
 * `persistStatus`、中止的 `confirmAbort`。它们之间原本没有任何互斥，而乐观锁版本号
 * 只在保存**成功返回后**才推进 —— 于是两个在飞请求带的是同一个旧版本号，后到数据库的
 * 那个必然命中 0 行，被云端判成 `ConflictError`：只有自己一个人用也会弹
 * 「这条记录已被其他人修改」。
 *
 * 修复口径：所有整行写走同一个串行队列、执行时才取最新版本号、只把「本次真正写出去的
 * 那份表单」标成已保存（保存期间的新输入自动补存）、网络失败时读回确认是否其实已落库。
 *
 * ⚠️ 这些用例在修复前必须是红的（对抗性验证的基线，评审会复核）。
 */
describe('SessionView · 单人编辑不应误报乐观锁冲突（并发写队列）', () => {
  const V0 = '2024-01-10T09:00:00.000000+00:00'
  const V1 = '2024-01-10T10:00:00.000000+00:00'
  const V2 = '2024-01-10T11:00:00.000000+00:00'

  /** 手动控制返回时机的 Promise：用来模拟「请求还在飞」 */
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  interface Payload {
    operator: string | null
    status: string
    postWeightMeasured: number | null
    doctorUf: number | null
  }

  /**
   * 记录每次「真正调用仓储时」的 payload 快照。
   *
   * ⚠️ 必须在这里深拷贝：`saveSession` 的 mock 拿到的是**同一个 session 对象引用**，
   * 直接断言 `mock.calls[n][0]` 会读到断言时刻（而不是调用时刻）的字段值 ——
   * 把「同步表单」挪到 save 之后这种错误实现照样能骗绿。
   */
  function recordPayloads() {
    const payloads: Payload[] = []
    const record = (s: Payload) => {
      payloads.push({
        operator: s.operator,
        status: s.status,
        postWeightMeasured: s.postWeightMeasured,
        doctorUf: s.doctorUf,
      })
    }
    return { payloads, record }
  }

  it('慢网下连续两次自动保存：串行执行，第二次带第一次返回的新版本，且不弹冲突', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    const { payloads, record } = recordPayloads()
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    vi.mocked(repository.saveSession)
      .mockImplementationOnce(async (s) => {
        record(s as unknown as Payload)
        return first.promise
      })
      .mockImplementation(async (s) => {
        record(s as unknown as Payload)
        return V1
      })

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400)
    expect(repository.saveSession).toHaveBeenCalledTimes(1)

    // 第一个请求还在飞时继续输入：修复前第二个请求会立刻发出（两次都带 V0 → 云端判冲突）
    await fieldInput(w, '记录人').setValue('乙')
    await vi.advanceTimersByTimeAsync(400)
    expect(repository.saveSession).toHaveBeenCalledTimes(1)

    first.resolve(V1)
    await flushPromises()
    expect(repository.saveSession).toHaveBeenCalledTimes(2)
    // 第二次必须带第一次返回的新版本，而不是发起时捕获的 V0
    expect(vi.mocked(repository.saveSession).mock.calls[1][1]).toBe(V1)
    // 两次调用时真正发出去的 payload 都要正确（防止「save 之后再同步表单」类错误实现骗绿）
    expect(payloads[0].operator).toBe('甲')
    expect(payloads[1].operator).toBe('乙')
    expect(mocks.showConfirmDialog).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('保存请求在飞时继续输入：返回后仍会把最新内容写库，不会把新输入误标成已保存', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    const { payloads, record } = recordPayloads()
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    vi.mocked(repository.saveSession)
      .mockImplementationOnce(async (s) => {
        record(s as unknown as Payload)
        return first.promise
      })
      .mockImplementation(async (s) => {
        record(s as unknown as Payload)
        return V1
      })

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400) // R1 发出但挂起
    // R1 在飞时又输入了内容：修复前会被 markStateKnown 误标为「已保存」，之后不再写库
    await fieldInput(w, '记录人').setValue('乙')
    first.resolve(V1)
    await flushPromises() // R1 返回，发现还有未保存改动 → 自动补存
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()

    expect(vi.mocked(repository.saveSession).mock.calls.length).toBe(2)
    expect(payloads[1].operator).toBe('乙')
    vi.useRealTimers()
  })

  it('填完下机后体重立刻点「标记完成」：本次状态写必须带上最新体重（且只发一次）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: null, updatedAtIso: V0 }) }),
    )
    const { payloads, record } = recordPayloads()
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession).mockImplementation(async (s) => {
      record(s as unknown as Payload)
      return V1
    })

    await weightInputs(w)[1].setValue('77') // 下机后称重
    // 不等 400ms 防抖，立刻点「标记完成」
    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    expect(payloads).toHaveLength(1)
    expect(payloads[0].status).toBe('completed')
    // 修复前这里写的是 session 里的旧体重（null），成功后还会把「77 已保存」误标 →
    // 刚填的下机后体重静默丢失
    expect(payloads[0].postWeightMeasured).toBe(77)
    vi.useRealTimers()
  })

  it('表单保存还在飞时点「标记完成」：状态写必须排队等它完成，用新版本且不丢体重', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: null, updatedAtIso: V0 }) }),
    )
    const { payloads, record } = recordPayloads()
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    vi.mocked(repository.saveSession)
      .mockImplementationOnce(async (s) => {
        record(s as unknown as Payload)
        return first.promise
      })
      .mockImplementation(async (s) => {
        record(s as unknown as Payload)
        return V1
      })

    // R1：只改了记录人的表单保存，挂起
    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400)
    expect(repository.saveSession).toHaveBeenCalledTimes(1)

    // R1 在飞时填下机后体重并点「标记完成」
    await weightInputs(w)[1].setValue('77')
    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()
    // 修复前这里直接发第二个 PATCH（两个在飞请求都带 V0）→ 会是 2
    expect(repository.saveSession).toHaveBeenCalledTimes(1)

    first.resolve(V1)
    await flushPromises()
    expect(repository.saveSession).toHaveBeenCalledTimes(2)
    expect(vi.mocked(repository.saveSession).mock.calls[1][1]).toBe(V1)
    expect(payloads[1].status).toBe('completed')
    expect(payloads[1].postWeightMeasured).toBe(77)
    expect(mocks.showConfirmDialog).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('表单保存还在飞时确认中止：中止写同样排队、用新版本、不丢刚填的表单', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    const { payloads, record } = recordPayloads()
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    vi.mocked(repository.saveSession)
      .mockImplementationOnce(async (s) => {
        record(s as unknown as Payload)
        return first.promise
      })
      .mockImplementation(async (s) => {
        record(s as unknown as Payload)
        return V1
      })

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400) // R1 在飞

    // R1 在飞时又填了下机后体重：中止写的 payload 必须带上它（R1 发出时还没有这个值）
    await weightInputs(w)[1].setValue('77')
    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()
    expect(repository.saveSession).toHaveBeenCalledTimes(1) // 不得与 R1 并发

    first.resolve(V1)
    await flushPromises()
    expect(repository.saveSession).toHaveBeenCalledTimes(2)
    expect(vi.mocked(repository.saveSession).mock.calls[1][1]).toBe(V1)
    expect(payloads[1].status).toBe('aborted')
    // 中止写必须带上调用时最新表单（记录人 + 刚填的体重）—— 防「save 之后再同步」骗绿
    expect(payloads[1].operator).toBe('甲')
    expect(payloads[1].postWeightMeasured).toBe(77)
    vi.useRealTimers()
  })

  it('保存响应丢失但服务端其实已写入：自动读回确认，不弹冲突、下一次保存用新版本', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.getSession).mockClear()
    // 第一次写：网络错误（但服务端其实已经接受）
    vi.mocked(repository.saveSession).mockRejectedValueOnce(new Error('network timeout'))
    // 失败后读回：内容正是本次提交的那份，且版本已经前进
    const adopted = makeSession({
      id: 'session-1',
      date: '2024-01-10',
      preWeightMeasured: 80,
      postWeightMeasured: null,
      wheelchairWeightUsed: 20,
      rinseBackVolumeUsed: 300,
      status: 'ongoing',
      notes: null,
      updatedAt: 1_700_000_500_000,
      updatedAtIso: V1,
    })
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) =>
      opts?.fresh ? adopted : makeSession({ id: 'session-1', updatedAtIso: V0 }),
    )

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()

    // 只允许一次 fresh 读（确认用）；没有额外的冲突框/失败提示
    expect(vi.mocked(repository.getSession).mock.calls.filter((c) => c[1]?.fresh).length).toBe(1)
    expect(mocks.showToast).not.toHaveBeenCalledWith('保存失败，请检查网络后重试')
    expect(mocks.showConfirmDialog).not.toHaveBeenCalled()

    // 下一次保存必须带读回来的新版本（不能拿旧版本去撞 0 行）
    vi.mocked(repository.saveSession).mockResolvedValue(V2)
    await fieldInput(w, '记录人').setValue('乙')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()
    expect(vi.mocked(repository.saveSession).mock.calls[1][1]).toBe(V1)
    vi.useRealTimers()
  })

  it('失败自愈的否定条件①：云端内容不是本次提交的（别人改的）→ 不认领版本，必须报失败', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession).mockRejectedValueOnce(new Error('network timeout'))
    // 读回的是别人改过的内容（notes 不同）→ 不能当成「我上次写进去了」
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) =>
      opts?.fresh
        ? makeSession({ id: 'session-1', notes: '另一端刚写的', updatedAt: 1_700_000_500_000, updatedAtIso: V1 })
        : makeSession({ id: 'session-1', updatedAtIso: V0 }),
    )

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith('保存失败，请检查网络后重试')
    // 下一次保存仍带旧版本（绝不能把别人的 V1 认成自己的）
    vi.mocked(repository.saveSession).mockResolvedValue(V2)
    await fieldInput(w, '记录人').setValue('乙')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()
    expect(vi.mocked(repository.saveSession).mock.calls[1][1]).toBe(V0)
    vi.useRealTimers()
  })

  it('失败自愈的否定条件②：云端版本没前进（请求其实没到）→ 不认领', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession).mockRejectedValueOnce(new Error('network timeout'))
    // 内容与本次提交一致，但版本仍是 V0：说明服务端根本没收到
    const sameContent = makeSession({
      id: 'session-1',
      date: '2024-01-10',
      preWeightMeasured: 80,
      postWeightMeasured: null,
      wheelchairWeightUsed: 20,
      rinseBackVolumeUsed: 300,
      status: 'ongoing',
      notes: null,
      updatedAt: 1_700_000_000_000,
      updatedAtIso: V0,
    })
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) =>
      opts?.fresh ? sameContent : makeSession({ id: 'session-1', updatedAtIso: V0 }),
    )

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()

    expect(mocks.showToast).toHaveBeenCalledWith('保存失败，请检查网络后重试')
    vi.useRealTimers()
  })

  it('保存超时已落库 + 在飞期间点了「标记完成」：自愈仍能识别出那是自己写的（不被乐观 UI 干扰）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: null, updatedAtIso: V0 }) }),
    )
    const { payloads, record } = recordPayloads()
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    vi.mocked(repository.saveSession)
      .mockImplementationOnce(async (s) => {
        record(s as unknown as Payload)
        return first.promise
      })
      .mockImplementation(async (s) => {
        record(s as unknown as Payload)
        return V1
      })

    // R1 在飞（只改了记录人）
    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400)
    // R1 在飞时填体重并点完成：乐观 UI 会把当前对象改成 completed
    await weightInputs(w)[1].setValue('77')
    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    // R1 超时，但服务端其实已落库：读回的内容是 R1 发送时那份（ongoing，体重仍是 null）
    const landed = makeSession({
      id: 'session-1',
      date: '2024-01-10',
      preWeightMeasured: 80,
      postWeightMeasured: null,
      wheelchairWeightUsed: 20,
      rinseBackVolumeUsed: 300,
      status: 'ongoing',
      notes: null,
      updatedAt: 1_700_000_500_000,
      updatedAtIso: V1,
    })
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) =>
      opts?.fresh ? landed : makeSession({ id: 'session-1', updatedAtIso: V0 }),
    )
    first.reject(new Error('network timeout'))
    await flushPromises()

    // 不能因为乐观 UI 改了 status 就误判成「别人改的」→ 不该出现保存失败提示
    expect(mocks.showToast).not.toHaveBeenCalledWith('保存失败，请检查网络后重试')
    // 排队的「标记完成」用读回来的新版本写，且带上刚填的体重
    expect(vi.mocked(repository.saveSession).mock.calls.length).toBe(2)
    expect(vi.mocked(repository.saveSession).mock.calls[1][1]).toBe(V1)
    expect(payloads[1].status).toBe('completed')
    expect(payloads[1].postWeightMeasured).toBe(77)
    vi.useRealTimers()
  })

  it('云端确实有别人更新的内容：仍然弹冲突框（多人保护不退化），并带云端最后修改信息', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession).mockRejectedValueOnce(Object.assign(new Error('冲突'), { name: 'ConflictError' }))
    // 冲突后弹框前会 fresh 读一次（用于在提示里显示云端最后修改时间/最后修改人）
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) =>
      opts?.fresh
        ? makeSession({
            id: 'session-1',
            operator: '张三',
            notes: '另一端改的',
            updatedAt: new Date('2024-01-10T10:00:00').getTime(),
            updatedAtIso: V1,
          })
        : makeSession({ id: 'session-1', updatedAtIso: V0 }),
    )
    mocks.showConfirmDialog.mockResolvedValueOnce(undefined) // 点「重新加载」

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()

    const opts = mocks.showConfirmDialog.mock.calls[0][0] as { title: string; message: string }
    expect(opts.title).toBe('这条记录已被更新')
    expect(opts.message).toContain('云端最后修改')
    expect(opts.message).toContain('最后修改人：张三')
    // 时间必须真的按记录 updatedAt 格式化出来（不是随便写个占位）
    expect(opts.message).toContain(formatDateTimeCN(new Date('2024-01-10T10:00:00').getTime()))
    vi.useRealTimers()
  })

  it('冲突框还开着时又输入：普通保存必须等它处理完，不再发 PATCH、不叠第二个框', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession).mockRejectedValueOnce(Object.assign(new Error('冲突'), { name: 'ConflictError' }))
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) =>
      opts?.fresh ? makeSession({ id: 'session-1', notes: '另一端的', updatedAtIso: V1 }) : makeSession({ id: 'session-1', updatedAtIso: V0 }),
    )
    let releaseDialog!: () => void
    mocks.showConfirmDialog.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseDialog = () => resolve(undefined as never)
      }) as never,
    )

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()
    expect(repository.saveSession).toHaveBeenCalledTimes(1) // 冲突框已弹

    // 冲突框还开着时继续输入并等防抖到点：不能被当成一次新写请求发出去
    await fieldInput(w, '记录人').setValue('乙')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()
    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    expect(mocks.showConfirmDialog).toHaveBeenCalledTimes(1)

    releaseDialog() // 用户选「重新加载」
    await flushPromises()
    // 重新加载已经丢弃本页修改，旧输入不得再回写
    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('页面卸载后，排队中的旧保存不得再写库', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    vi.mocked(repository.saveSession).mockReturnValueOnce(first.promise).mockResolvedValue(V1)

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400) // R1 在飞
    await fieldInput(w, '记录人').setValue('乙')
    await vi.advanceTimersByTimeAsync(400) // R2 已入队
    w.unmount()
    wrapper = null
    first.resolve(V1)
    await flushPromises()

    expect(repository.saveSession).toHaveBeenCalledTimes(1) // R2 被作废，没有第二个 PATCH
    vi.useRealTimers()
  })

  it('卸载时排队中的状态写被作废：不能谎报「已标记完成」', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 }) }),
    )
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    vi.mocked(repository.saveSession).mockReturnValueOnce(first.promise).mockResolvedValue(V1)

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400) // R1 在飞
    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click') // 状态任务排队
    await flushPromises()
    // 反向断言：必须真的进入「标记完成」流程（而不是被「请先填写下机后体重」分支挡住）
    expect(mocks.showConfirmDialog).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('请先填写下机后体重') }),
    )
    w.unmount()
    wrapper = null
    first.resolve(V1)
    await flushPromises()

    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    expect(mocks.showToast).not.toHaveBeenCalledWith('已标记完成')
    vi.useRealTimers()
  })

  it('卸载时排队中的中止写被作废：不能谎报「已标记中止」', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 }) }),
    )
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    vi.mocked(repository.saveSession).mockReturnValueOnce(first.promise).mockResolvedValue(V1)

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400) // R1 在飞
    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises() // 中止任务排在 R1 之后
    w.unmount()
    wrapper = null
    first.resolve(V1)
    await flushPromises()

    expect(repository.saveSession).toHaveBeenCalledTimes(1)
    expect(mocks.showToast).not.toHaveBeenCalledWith('已标记中止')
    vi.useRealTimers()
  })

  it('卸载后才返回的保存失败：不再弹「保存失败」打扰用户', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    vi.mocked(repository.saveSession).mockReturnValueOnce(first.promise)

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400) // R1 在飞
    w.unmount()
    wrapper = null
    first.reject(new Error('offline'))
    await flushPromises()

    expect(mocks.showToast).not.toHaveBeenCalledWith('保存失败，请检查网络后重试')
    vi.useRealTimers()
  })

  it('「重新加载」失败时，在飞的状态写作废后必须回滚乐观 UI', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 }) }),
    )
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    const second = deferred<string | null>()
    vi.mocked(repository.saveSession)
      .mockImplementationOnce(async () => first.promise) // R1 表单保存
      .mockImplementationOnce(async () => second.promise) // R2 状态写（在飞）
      .mockResolvedValue(V1)
    let freshCount = 0
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) => {
      if (!opts?.fresh) return makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 })
      freshCount += 1
      if (freshCount === 1) {
        return makeSession({ id: 'session-1', notes: '另一端的', postWeightMeasured: 77, updatedAtIso: V1 })
      }
      throw new Error('offline') // 用户选「重新加载」时断网 → load 失败，session.value 不会被替换
    })
    mocks.showConfirmDialog.mockResolvedValueOnce(undefined) // 冲突框点「重新加载」

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400) // R1 在飞
    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click') // 状态任务排队
    await flushPromises()

    first.reject(Object.assign(new Error('冲突'), { name: 'ConflictError' }))
    await flushPromises()
    expect(w.find('.load-error').exists()).toBe(true) // 重新加载确实失败了

    // 状态写这时才返回失败：任务代次已过期（load 已 bump epoch），必须回滚乐观 UI
    second.reject(new Error('offline'))
    await flushPromises()
    expect(w.find('.status-badge').text()).toBe('进行中')
    expect(mocks.showToast).not.toHaveBeenCalledWith('已标记完成')
    vi.useRealTimers()
  })

  it('「重新加载」失败时，在飞的中止写作废后回滚状态且弹窗保持打开', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 }) }),
    )
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    const second = deferred<string | null>()
    vi.mocked(repository.saveSession)
      .mockImplementationOnce(async () => first.promise)
      .mockImplementationOnce(async () => second.promise)
      .mockResolvedValue(V1)
    let freshCount = 0
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) => {
      if (!opts?.fresh) return makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 })
      freshCount += 1
      if (freshCount === 1) {
        return makeSession({ id: 'session-1', notes: '另一端的', postWeightMeasured: 77, updatedAtIso: V1 })
      }
      throw new Error('offline')
    })
    mocks.showConfirmDialog.mockResolvedValueOnce(undefined)

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400) // R1 在飞
    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()

    first.reject(Object.assign(new Error('冲突'), { name: 'ConflictError' }))
    await flushPromises()
    expect(w.find('.load-error').exists()).toBe(true)

    second.reject(new Error('offline'))
    await flushPromises()
    expect(w.find('.status-badge').text()).toBe('进行中')
    expect(popupShow(w, '常用原因（可多选）')).toBe(true) // 重新加载失败：弹窗留着可重试
    expect(mocks.showToast).not.toHaveBeenCalledWith('已标记中止')
    vi.useRealTimers()
  })

  it('「重新加载」成功时，在飞的中止写作废后关闭弹窗（旧表单不叠在新数据上）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 }) }),
    )
    vi.mocked(repository.saveSession).mockClear()
    const first = deferred<string | null>()
    const second = deferred<string | null>()
    vi.mocked(repository.saveSession)
      .mockImplementationOnce(async () => first.promise)
      .mockImplementationOnce(async () => second.promise)
      .mockResolvedValue(V1)
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) => {
      if (!opts?.fresh) return makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 })
      return makeSession({
        id: 'session-1',
        postWeightMeasured: 77,
        notes: '另一端的',
        updatedAtIso: V1,
        updatedAt: new Date('2024-01-10T10:00:00').getTime(),
      })
    })
    mocks.showConfirmDialog.mockResolvedValueOnce(undefined)

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400) // R1 在飞
    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()

    first.reject(Object.assign(new Error('冲突'), { name: 'ConflictError' }))
    await flushPromises()
    expect(w.find('.load-error').exists()).toBe(false) // 重新加载成功，session 已换成新对象

    second.reject(new Error('offline'))
    await flushPromises()
    expect(popupShow(w, '常用原因（可多选）')).toBe(false)
    expect(mocks.showToast).not.toHaveBeenCalledWith('已标记中止')
    vi.useRealTimers()
  })

  it('覆盖保存（不带版本）遇到网络失败：读回确认不成立，必须报失败而不是静默成功', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    const calls: (string | null)[] = []
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession)
      .mockRejectedValueOnce(Object.assign(new Error('冲突'), { name: 'ConflictError' }))
      .mockImplementationOnce(async (_s, expected) => {
        calls.push(expected ?? null)
        throw new Error('offline')
      })
    // 读回：内容与当前一致且版本前进 —— 但 override 没有 expected，绝不能被「认领成本次写入」
    vi.mocked(repository.getSession).mockImplementation(async (_id, opts) =>
      opts?.fresh
        ? makeSession({ id: 'session-1', notes: null, updatedAtIso: V1, updatedAt: 1_700_000_500_000 })
        : makeSession({ id: 'session-1', updatedAtIso: V0 }),
    )
    mocks.showConfirmDialog.mockRejectedValueOnce(new Error('cancel')) // 冲突框点「覆盖保存」

    await fieldInput(w, '记录人').setValue('甲')
    await vi.advanceTimersByTimeAsync(400)
    await flushPromises()

    expect(calls).toEqual([null]) // 覆盖保存确实是不带版本条件
    expect(mocks.showToast).toHaveBeenCalledWith('保存失败，请检查网络后重试')
    expect(mocks.showToast).not.toHaveBeenCalledWith('已标记完成')
    vi.useRealTimers()
  })

  it('表单里有越界值时不写库：标记完成不得把越界值一起写进云端', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 }) }),
    )
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession).mockResolvedValue(V1)

    // 医生设定脱水量填成明显越界的值（表单校验会拦，但不能绕过它经状态写落库）
    await weightInputs(w)[2].setValue('999999')
    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()

    expect(repository.saveSession).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith(expect.stringContaining('医生设定脱水量'))
    expect(w.find('.status-badge').text()).toBe('进行中')
    vi.useRealTimers()
  })

  it('表单里有越界值时确认中止：不写库、弹窗保持打开可重试', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    vi.mocked(repository.saveSession).mockClear()
    vi.mocked(repository.saveSession).mockResolvedValue(V1)

    await weightInputs(w)[2].setValue('999999')
    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()

    expect(repository.saveSession).not.toHaveBeenCalled()
    expect(mocks.showToast).toHaveBeenCalledWith(expect.stringContaining('医生设定脱水量'))
    // ⚠️ 用组件 prop 断言，`isVisible()` 在 jsdom（wrapper 未挂 document）里恒真
    expect(popupShow(w, '常用原因（可多选）')).toBe(true)
    expect(w.find('.status-badge').text()).toBe('进行中')
    vi.useRealTimers()
  })

  it('越界时连续点两次「标记完成」：每次都要有提示（显式操作不能被 lastRangeTip 去重吞掉）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(
      defaultData({ session: makeSession({ id: 'session-1', postWeightMeasured: 77, updatedAtIso: V0 }) }),
    )
    vi.mocked(repository.saveSession).mockClear()

    const tip = '医生设定脱水量需在 0~10000ml 之间（未保存）'
    await weightInputs(w)[2].setValue('999999')
    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()
    expect(mocks.showToast.mock.calls.filter((c) => c[0] === tip).length).toBe(1)

    await buttonByText(w.find('.status-actions'), '标记完成').trigger('click')
    await flushPromises()
    expect(mocks.showToast.mock.calls.filter((c) => c[0] === tip).length).toBe(2)
    expect(repository.saveSession).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('越界时连续点两次「确认中止」：每次都要有提示，弹窗保持打开', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = await mountSession(defaultData({ session: makeSession({ id: 'session-1', updatedAtIso: V0 }) }))
    vi.mocked(repository.saveSession).mockClear()

    const tip = '医生设定脱水量需在 0~10000ml 之间（未保存）'
    await weightInputs(w)[2].setValue('999999')
    await buttonByText(w.find('.status-actions'), '中止透析').trigger('click')
    await flushPromises()
    const popup = popupByText(w, '常用原因（可多选）')
    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()
    expect(mocks.showToast.mock.calls.filter((c) => c[0] === tip).length).toBe(1)

    await buttonByText(popup, '确认中止').trigger('click')
    await flushPromises()
    expect(mocks.showToast.mock.calls.filter((c) => c[0] === tip).length).toBe(2)
    expect(repository.saveSession).not.toHaveBeenCalled()
    expect(popupShow(w, '常用原因（可多选）')).toBe(true)
    vi.useRealTimers()
  })
})
