#!/usr/bin/env node
/**
 * 从 wrangler.toml 里读出 `crons` 数组。
 *
 * 为什么单独成文件，而不是在 CI 里写一行 sed：
 * 单行 sed 只认 `crons = ["一条"]` 这一种形态 —— 加第二个时间点、多一个空格、
 * 行尾带注释、或者 CRLF，都会「部署其实成功、自检却报错」（假红），
 * 而人一旦开始忽略红灯，这道自检就白设了。（评审 M2）
 *
 * 用法：node ops/keepalive/scripts/crons.mjs [配置文件路径]
 *   输出：每条 cron 一行（空数组 = 停用，输出为空）
 *   退出码：0 正常；2 找不到 crons / 解析不出内容
 */

import { readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/**
 * @param {string} toml
 * @returns {string[]} 可能为空数组（= 停用）
 */
export function parseCrons(toml) {
  // 去 BOM：Windows 编辑器 / `Set-Content -Encoding UTF8` 会加 U+FEFF，
  // 而 `^` 锚点在 BOM 后面就不认 `crons` 了（表现为「文件明明有，却说找不到」）
  const text = String(toml).replace(/^\uFEFF/, '')

  // TOML 注释不参与解析：`crons = [ # 注释\n "0 4 * * *" ]` 是合法写法。
  // cron 表达式里不会出现 `#`，所以整行注释直接去掉是安全的。
  const noComments = text.replace(/#[^\n]*/g, '')

  const match = noComments.match(/^(?:triggers\.)?crons\s*=\s*\[([\s\S]*?)\]/m)
  if (!match) throw new Error('wrangler.toml 里找不到 crons = [...]')

  const inner = match[1]
  // TOML 的单双引号字符串都支持
  const crons = [...inner.matchAll(/["']([^"']*)["']/g)].map((m) => m[1])

  // 把字符串、逗号、空白都摘掉还剩下东西 → 有解析不了的形态（比如裸值、没闭合的引号）。
  // 不能静默当成「空数组 = 停用」：那会变成「CI 说已停用，但云端 cron 还在跑」。
  const leftover = inner.replace(/["'][^"']*["']/g, '').replace(/[,\s]/g, '')
  if (leftover) throw new Error(`crons 里有无法解析的内容：${leftover.slice(0, 40)}`)

  for (const cron of crons) {
    if (!cron.trim()) throw new Error('crons 里有空白字符串，检查 wrangler.toml')
  }
  return crons
}

// 入口探测用 pathToFileURL 比较 href，并先 realpath：
// ① Windows 路径、含空格的路径都能正确匹配（早年用 endsWith + 手动替换反斜杠，路径带空格就静默不执行）；
// ② 通过符号链接调用时 argv[1] 是链接路径、import.meta.url 是真实路径，realpath 之后才相等。
function isMainEntry() {
  if (!process.argv[1]) return false
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
  } catch {
    // 文件不存在（被当模块 import 时 argv[1] 是别的程序）：直接判定为「不是入口」
    return false
  }
}

const invokedDirectly = isMainEntry()

if (invokedDirectly) {
  const file = process.argv[2] ?? 'ops/keepalive/wrangler.toml'
  try {
    const crons = parseCrons(readFileSync(file, 'utf8'))
    process.stdout.write(crons.join('\n'))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(2)
  }
}
