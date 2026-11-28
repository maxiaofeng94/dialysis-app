# Supabase 保活 Worker（ops/keepalive）

生产库是 Supabase **免费计划**项目（`dialysis`，`vbamprkcwrpsazkyknjq`，东京区）。
免费计划在「过去一周内数据库活动不足」时会**自动暂停**项目：

- 暂停后 `*.supabase.co` 全部报错 → App 登录失败、云端读写全挂，只能看本地缓存；
- 新填的记录保存失败（有 toast 提示，但没有离线队列，不重输就会丢）；
- 邮件说 90 天内可恢复，最新文档已改成 1 年 —— 按 90 天规划，别赌长的那个。

这个 Worker 用 Cloudflare Cron Trigger，每天对生产库发 **3 轮只读查询**，
让项目保持「有活动」，从而不被判定为不活跃。

> ⚠️ 这是**降风险**，不是保险。社区里有「每天 3 次成功请求仍收到预警邮件」的案例
> （[讨论 #53090](https://github.com/orgs/supabase/discussions/53090)），
> 也有「5 天才请求一次就被暂停」。真正的兜底是 **Supabase 的预警邮件**
> （暂停前约一周发到项目 owner 邮箱）—— 请确保那个邮箱能收到通知。

## 它做什么

每轮并发 3 个请求，**全部是 PostgREST 读查询**（每一条都会真的执行 SQL），只读、不写任何数据：

| 目标 | 请求 |
|---|---|
| `patients` | `GET /rest/v1/patients?select=id&limit=1` |
| `sessions` | `GET /rest/v1/sessions?select=id&limit=1` |
| `users` | `GET /rest/v1/users?select=id&limit=1` |

anon 角色受 RLS 过滤，正常返回 `[]` —— **行数为 0 不代表没到库**：查询确实进了 Postgres
（拿一个不存在的列去查会原样透传 `42703 column ... does not exist`，可自证）。

> ⚠️ 曾经把 `/auth/v1/health` 当第三个目标，实测它只是 GoTrue 的**静态版本元数据**
> （`{"version":"v2.199.0",...}`），不产生数据库活动，库挂了它照样 200 —— 已移除。

请求头带 `apikey` 与 `Authorization: Bearer <anon key>`（只认 anon 角色，**不使用 service_role**）。

## 成功/失败怎么判

- **成功**：HTTP 2xx **且**响应是 `application/json` 的 **JSON 数组**。
  只看状态码会假绿 —— 「200 + 维护页 HTML / 代理错误页」根本没到 PostgREST。
- **重试**：网络异常、`5xx`、`429`、`408`、以及「2xx 但内容不对」，最多 3 次，
  间隔 **500ms、1500ms**。
- **不重试**：`4xx`（key 错、权限被收这类问题重试没有意义，立刻暴露）。
- **单次请求 15 秒超时**：不设上限的话，弱网下这一轮会一直拖到 Cron 的 15 分钟上限，
  既不重试也不打下一轮。
- 任一目标失败 → 本轮 `ok=false`：日志打 `[keepalive] 本轮失败 …`，`/ping` 回 `503`，下一轮照常重试。

## 调度

`wrangler.toml` 的 `[triggers] crons = ["7 1,9,17 * * *"]`（UTC）：

| UTC | 北京时间 |
|---|---|
| 01:07 | 09:07 |
| 09:07 | 17:07 |
| 17:07 | 次日 01:07 |

刻意避开整点：整点是 Cloudflare Cron 的调度高峰，容易延迟。

## 部署

由 `.github/workflows/keepalive-deploy.yml` 负责，**推送 `ops/keepalive/**` 或手动触发**时执行：

1. 先跑 `test.yml` 门禁（与其它发布类工作流一致，测试不过不部署）；
2. `wrangler deploy --config wrangler.toml` 建/更新脚本与 cron；
   （`--config` 不能省：仓库子目录里没有最近的 `package.json` 时，wrangler 的 auto-config
   会先把目录判成 `cloudflare-pages` 并跳过 `wrangler.toml`，报 `Missing entry-point`）
3. `wrangler secret put` 把 `SUPABASE_URL` / `SUPABASE_ANON_KEY` 从 **stdin** 写进去
   —— 值不进仓库、不进日志，重复执行幂等；写完再部署一次，保证 cron 与 secret 同一份部署；
4. 自检：cron 是否真的注册（真解析 `wrangler.toml` 的 `crons`）、`/ping` 是否 `200` 且 `ok:true`。

**缺 secret 时工作流直接红**，不会「警告 + 跳过」：绿了却没部署，等于没有保活。

需要的 secrets：

| Secret | 用途 |
|---|---|
| `CLOUDFLARE_KEEPALIVE_API_TOKEN` | Worker 专用（**不要**复用 Pages 的 `CLOUDFLARE_API_TOKEN`），权限 Account · Workers Scripts · Edit |
| `CLOUDFLARE_ACCOUNT_ID` | 与 Pages 部署共用 |
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` | 与 App 构建共用，作为 Worker 的绑定注入 |

## 验证

```bash
# 1) 手动跑一轮（会真的打 3 个只读查询）
curl -sS https://dialysis-keepalive.<你的 workers.dev 子域>.workers.dev/ping
# → {"ok":true,"checkedAt":"…","targets":[{"name":"patients","ok":true,"status":200,"attempts":1},…]}

# 2) cron 是否注册（需要 CF token）
curl -sS -H "Authorization: Bearer $CF_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT/workers/scripts/dialysis-keepalive/schedules"

# 3) 实时看日志 / 查历史（二选一）
npx wrangler@4.169.0 tail dialysis-keepalive
#    历史：Cloudflare 面板 → Workers & Pages → dialysis-keepalive → Settings → Trigger Events
#          （Cron Events 保留最近 100 次 ≈ 33 天；前提是开了 [observability]）
```

## 运维

- **改频率**：只改 `wrangler.toml` 的 `crons`，推送即部署（自检会逐条核对是否生效）。
  免费档限制：每账号 5 个 cron trigger、最小粒度 1 分钟、只认 UTC。
- **停用**：把 `crons` 改成 `[]` 后重新部署（⚠️ 只删 `[triggers]` 整节**不行** ——
  Cloudflare 对「未声明 triggers」的处理是**保持原有 cron 不变**，会以为停了其实还在跑）。
- **轮换 Cloudflare token**：面板重新生成 → 更新 secret `CLOUDFLARE_KEEPALIVE_API_TOKEN`
  → 手动 Run workflow 确认绿。
- **轮换 Supabase anon key**：更新仓库 secret `VITE_SUPABASE_ANON_KEY` 后，
  **必须手动 Run 一次本工作流** —— Worker 里存的是旧 key 的副本，不重跑就会每天 401
  （401 不重试，只在日志里失败，直到项目真被暂停才会被发现）。
- **免费额度**：3 次/天 × 3 个请求 ≈ 9 次/天，远低于 Workers 免费档上限（10 万次/天）。

## 已知限制 / 排障

| 现象 | 原因与处理 |
|---|---|
| `/ping` 返回 500，提示缺少 `SUPABASE_URL` | 本地直接 `wrangler deploy` 了，没写 secret；走工作流部署 |
| `Missing entry-point to Worker script` | 没加 `--config wrangler.toml`：wrangler 的 auto-config 把子目录判成了 `cloudflare-pages` |
| 工作流红：缺少 secret | 按上面的表补 `CLOUDFLARE_KEEPALIVE_API_TOKEN` 等，然后手动 Run workflow |
| 部署报 403 / `not authorized` | token 缺 `Workers Scripts · Edit`，或 `CLOUDFLARE_ACCOUNT_ID` 不对 |
| 首次部署失败、提示 workers.dev 子域不存在 | 面板 → Workers & Pages → 启用一次 `workers.dev` 子域后重跑 |
| 工作流绿了但 cron 没跑 | 看 `/schedules` 接口与面板的 Cron Events；cron 只认 UTC，改 `crons` 后要重新部署 |
| 仍然收到暂停预警邮件 | 这个量级不够（见文首「降风险不是保险」）；**当天进一次 Dashboard** 打开项目即可重置，并考虑升级 Pro |

## 已知取舍

- **`GET /ping` 是公开的**（无鉴权）：任何人都能触发一轮只读查询。风险有限 ——
  anon key 本来就公开、谁都能直连 PostgREST，这里没有新增数据面能力；代价是被当成放大器
  （1 个匿名请求 → 3 个只读查询）。若将来要收口，加共享串即可。
- **没有主动告警**：Worker 自己失败时没人通知，只能靠 Supabase 的预警邮件
  （所以那个邮箱必须能收到）。这是本项目当前的取舍，没有引入第三方监控。

## 为什么不用 GitHub Actions 定时

公开仓库在 **60 天无提交**后，GitHub 会[静默禁用定时工作流](https://docs.github.com/en/enterprise-cloud@latest/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)。
而「项目没人用」和「仓库没人提交」几乎同时发生 —— 真正需要兜底的时候，兜底自己先停了。
Cloudflare 的 Cron Trigger 没有这个失效条件。
