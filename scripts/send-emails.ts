/**
 * 邮件推送脚本：在 fetch-notices.ts 运行完毕后执行，
 * 从 Cloudflare Worker 拉取订阅者列表，并通过 Resend Batch API 推送新增通知或每日汇总。
 *
 * 环境变量：
 *   SUBSCRIPTION_API_URL  Cloudflare Worker 地址（如 https://times-api.myecnu.org）
 *   SECRET_KEY            与 Worker 一致的鉴权密钥
 *   RESEND_API_KEY        Resend API Key
 *   RESEND_FROM           发件人（默认 "华师旧闻缓递 <times@myecnu.org>"）
 *   SITE_URL              主站地址（默认 "https://times.myecnu.org"）
 *   FORCE_DAILY_DIGEST    设为 "true" 时强制触发每日汇总（用于手动测试）
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Notice, NoticesFile, Source, Subscriber } from '../src/types/notice.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NOTICES_PATH = resolve(ROOT, process.env.OUTPUT_PATH ?? 'public/notices.json')
const SOURCES_PATH = resolve(ROOT, 'src/data/sources.json')

const SUBSCRIPTION_API_URL = (process.env.SUBSCRIPTION_API_URL ?? '').replace(/\/+$/, '')
const SECRET_KEY = process.env.SECRET_KEY ?? ''
const RESEND_API_KEY = process.env.RESEND_API_KEY ?? ''
const RESEND_FROM = process.env.RESEND_FROM || '华师旧闻缓递 <times@myecnu.org>'
const SITE_URL = (process.env.SITE_URL || 'https://times.myecnu.org').replace(/\/+$/, '')
const FORCE_DAILY = process.env.FORCE_DAILY_DIGEST === 'true'

const BATCH_SIZE = 100
const BATCH_RETRIES = 2

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface OutgoingEmail {
  from: string
  to: string[]
  subject: string
  html: string
  text: string
  headers?: Record<string, string>
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function getShanghaiHour(date = new Date()): number {
  const hourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hour: 'numeric',
    hour12: false,
  }).format(date)
  return Number(hourStr) % 24
}

function getShanghaiDate(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)
}

function formatDateLabel(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
  }).format(d)
}

function renderEmail(
  sub: Subscriber,
  matched: Notice[],
  sourceMap: Map<string, Source>,
): { subject: string; html: string; text: string } {
  const isDaily = sub.frequency === 'daily'
  const firstTitle = matched[0]?.title ?? '校内新通知'
  const subject = isDaily
    ? `【华师旧闻缓递·日报】今日共 ${matched.length} 条新通知（${firstTitle.slice(0, 18)}等）`
    : matched.length === 1
      ? `【${sourceMap.get(matched[0].sourceId)?.name ?? '旧闻缓递'}】${firstTitle}`
      : `【华师旧闻缓递】${firstTitle.slice(0, 20)} 等 ${matched.length} 条新通知`

  // 按院系分组
  const bySource = new Map<string, Notice[]>()
  for (const n of matched) {
    const list = bySource.get(n.sourceId) ?? []
    list.push(n)
    bySource.set(n.sourceId, list)
  }

  const textLines: string[] = [
    `华东师大·旧闻缓递 (${SITE_URL})`,
    isDaily ? `今日为您汇总 ${matched.length} 条所关注院系的新通知：` : `发现 ${matched.length} 条您所关注院系的新通知：`,
    '',
  ]

  let groupsHtml = ''
  for (const [sourceId, items] of bySource) {
    const sourceName = sourceMap.get(sourceId)?.name ?? sourceId
    textLines.push(`【${sourceName}】`)
    let itemsHtml = ''
    for (const item of items) {
      const dateStr = formatDateLabel(item.date)
      textLines.push(`- ${item.title}${dateStr ? ` (${dateStr})` : ''}`)
      textLines.push(`  ${item.link}`)
      if (item.summary) textLines.push(`  摘要：${item.summary}`)

      itemsHtml += `
        <div style="padding:12px 0;border-bottom:1px solid #f5f5f4;">
          <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;">
            <a href="${escapeHtml(item.link)}" target="_blank" style="font-size:15px;font-weight:600;color:#1c1917;text-decoration:none;line-height:1.5;">
              ${escapeHtml(item.title)}
            </a>
            ${dateStr ? `<span style="font-size:12px;color:#a8a29e;white-space:nowrap;margin-left:8px;">${escapeHtml(dateStr)}</span>` : ''}
          </div>
          ${
            item.summary
              ? `<p style="margin:6px 0 0;font-size:13px;color:#57534e;line-height:1.6;">${escapeHtml(item.summary)}</p>`
              : ''
          }
        </div>
      `
    }
    textLines.push('')

    groupsHtml += `
      <div style="margin-bottom:20px;">
        <div style="font-size:12px;font-weight:700;color:#7a2c38;letter-spacing:0.05em;padding-bottom:6px;border-bottom:2px solid #7a2c38;">
          ${escapeHtml(sourceName)}（${items.length}）
        </div>
        ${itemsHtml}
      </div>
    `
  }

  if (sub.unsubUrl) {
    textLines.push(`---`, `修改订阅：${SITE_URL}/?subscribe=1`, `一键退订：${sub.unsubUrl}`)
  }

  const html = `
    <div style="background:#f6f4ef;padding:28px 14px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1c1917;">
      <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e7e5e4;border-radius:14px;padding:28px;">
        <div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:16px;border-bottom:1px solid #e7e5e4;margin-bottom:20px;">
          <div>
            <div style="font-size:11px;letter-spacing:0.22em;color:#7a2c38;font-weight:600;">ECNU TIMES</div>
            <div style="font-size:20px;font-weight:700;color:#1c1917;margin-top:2px;">华东师大·旧闻缓递</div>
          </div>
          <span style="font-size:12px;color:#78716c;background:#f5f5f4;padding:4px 10px;border-radius:999px;">
            ${isDaily ? '每日汇总日报' : '新增通知速递'} · ${matched.length} 条
          </span>
        </div>

        ${groupsHtml}

        <div style="margin-top:24px;padding-top:16px;border-top:1px solid #e7e5e4;font-size:12px;color:#78716c;line-height:1.7;text-align:center;">
          <div>
            <a href="${escapeHtml(SITE_URL)}" style="color:#7a2c38;text-decoration:underline;">前往旧闻缓递网页版</a>
            &nbsp;·&nbsp;
            <a href="${escapeHtml(SITE_URL)}/?subscribe=1" style="color:#7a2c38;text-decoration:underline;">修改订阅院系/频率</a>
            ${
              sub.unsubUrl
                ? `&nbsp;·&nbsp;<a href="${escapeHtml(sub.unsubUrl)}" style="color:#78716c;text-decoration:underline;">一键取消订阅</a>`
                : ''
            }
          </div>
        </div>
      </div>
    </div>
  `

  return { subject, html, text: textLines.join('\n') }
}

function buildEmailItem(sub: Subscriber, matched: Notice[], sourceMap: Map<string, Source>): OutgoingEmail {
  const { subject, html, text } = renderEmail(sub, matched, sourceMap)
  return {
    from: RESEND_FROM,
    to: [sub.email],
    subject,
    html,
    text,
    ...(sub.unsubUrl ? { headers: { 'List-Unsubscribe': `<${sub.unsubUrl}>` } } : {}),
  }
}

function matchNotices(sub: Subscriber, pool: Notice[]): Notice[] {
  if (pool.length === 0) return []
  const sourceSet = new Set(sub.sources)
  const keywords = (sub.keywords ?? []).map((k) => k.toLowerCase()).filter(Boolean)
  return pool.filter((n) => {
    if (!sourceSet.has(n.sourceId)) return false
    if (keywords.length === 0) return true
    const hay = `${n.title} ${n.summary}`.toLowerCase()
    return keywords.some((kw) => hay.includes(kw))
  })
}

async function sendBatches(
  kind: 'instant' | 'daily',
  runKey: string,
  emails: OutgoingEmail[],
): Promise<{ sent: number; failedBatches: number }> {
  let sent = 0
  let failedBatches = 0

  for (let i = 0; i < emails.length; i += BATCH_SIZE) {
    const batch = emails.slice(i, i + BATCH_SIZE)
    const batchIndex = Math.floor(i / BATCH_SIZE)
    const body = JSON.stringify(batch)
    // 使用基于批次内容的稳定幂等键，确保重试复用原内容且不会向已成功收件人重复发信
    const digest = createHash('sha256').update(body).digest('hex').slice(0, 16)
    const idempotencyKey = `ecnu-times/${kind}/${runKey}/b${batchIndex}-${digest}`

    let delivered = false
    for (let attempt = 0; attempt <= BATCH_RETRIES; attempt++) {
      try {
        const res = await fetch('https://api.resend.com/emails/batch', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${RESEND_API_KEY}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
          },
          body,
          signal: AbortSignal.timeout(30_000),
        })
        if (res.ok) {
          delivered = true
          sent += batch.length
          break
        }
        const errText = await res.text()
        const retryable = res.status === 429 || res.status >= 500
        console.error(`❌ [${kind}] 第 ${batchIndex + 1} 批发送失败 (HTTP ${res.status}): ${errText}`)
        if (!retryable || attempt === BATCH_RETRIES) break
      } catch (e) {
        console.error(`❌ [${kind}] 第 ${batchIndex + 1} 批网络异常:`, e instanceof Error ? e.message : String(e))
        if (attempt === BATCH_RETRIES) break
      }
      await sleep(2000 * (attempt + 1))
    }

    if (!delivered) failedBatches++
  }

  return { sent, failedBatches }
}

async function main() {
  if (!SUBSCRIPTION_API_URL || !SECRET_KEY || !RESEND_API_KEY) {
    console.log('ℹ️  未配置邮件推送环境变量 (SUBSCRIPTION_API_URL / SECRET_KEY / RESEND_API_KEY)，跳过邮件推送')
    return
  }

  const [noticesRaw, sourcesRaw] = await Promise.all([
    readFile(NOTICES_PATH, 'utf8'),
    readFile(SOURCES_PATH, 'utf8'),
  ])
  const data = JSON.parse(noticesRaw) as NoticesFile
  const sources = JSON.parse(sourcesRaw) as Source[]
  const sourceMap = new Map(sources.map((s) => [s.id, s]))

  // 1. 本次抓取新增的通知（供 instant 订阅者使用）
  const instantNotices = data.notices.filter((n) => n.firstSeenAt === data.updatedAt)

  // 2. 过去 24 小时新增的通知（供 daily 订阅者在北京时间晚间窗口使用）
  const now = new Date()
  const shanghaiHour = getShanghaiHour(now)
  const todayShanghai = getShanghaiDate(now)
  const isDailyWindow = FORCE_DAILY || (shanghaiHour >= 19 && shanghaiHour <= 22)
  const dayAgo = Date.parse(data.updatedAt) - 24 * 3600_000
  const dailyNotices = isDailyWindow
    ? data.notices.filter((n) => n.firstSeenAt && Date.parse(n.firstSeenAt) >= dayAgo)
    : []

  console.log(
    `📬 邮件检查：本次新增 ${instantNotices.length} 条；北京时间 ${todayShanghai} ${shanghaiHour}:00（日报窗口：${isDailyWindow ? `开启，24h 内新增 ${dailyNotices.length} 条` : '非日报时段'}）`,
  )

  if (instantNotices.length === 0 && dailyNotices.length === 0) {
    console.log('📭 无待推送通知，结束')
    return
  }

  // 拉取订阅者列表及当日日报发送状态
  const subRes = await fetch(`${SUBSCRIPTION_API_URL}/api/subscribers`, {
    headers: { Authorization: `Bearer ${SECRET_KEY}` },
    signal: AbortSignal.timeout(20_000),
  })
  if (!subRes.ok) {
    throw new Error(`拉取订阅者列表失败: HTTP ${subRes.status}`)
  }
  const { subscribers = [], lastDailySentDate = null } = (await subRes.json()) as {
    subscribers: Subscriber[]
    lastDailySentDate?: string | null
  }
  console.log(`👥 共读取到 ${subscribers.length} 位订阅用户（上次日报日期：${lastDailySentDate ?? '无'}）`)
  if (subscribers.length === 0) return

  const shouldSendDaily = isDailyWindow && dailyNotices.length > 0 && (FORCE_DAILY || lastDailySentDate !== todayShanghai)
  if (isDailyWindow && !shouldSendDaily && dailyNotices.length > 0) {
    console.log(`ℹ️  今日 (${todayShanghai}) 汇总日报已发送过，跳过重复发送；增量推送照常进行`)
  }

  // 稳定排序确保重试时批次划分一致
  const sortedSubscribers = [...subscribers].sort((a, b) => a.email.localeCompare(b.email))
  const instantEmails: OutgoingEmail[] = []
  const dailyEmails: OutgoingEmail[] = []

  for (const sub of sortedSubscribers) {
    if (sub.frequency === 'daily') {
      if (!shouldSendDaily) continue
      const matched = matchNotices(sub, dailyNotices)
      if (matched.length > 0) dailyEmails.push(buildEmailItem(sub, matched, sourceMap))
    } else {
      const matched = matchNotices(sub, instantNotices)
      if (matched.length > 0) instantEmails.push(buildEmailItem(sub, matched, sourceMap))
    }
  }

  console.log(`✉️  待发送：增量通知 ${instantEmails.length} 封，每日汇总 ${dailyEmails.length} 封`)
  if (instantEmails.length === 0 && dailyEmails.length === 0) return

  if (instantEmails.length > 0) {
    const instantRes = await sendBatches('instant', data.updatedAt, instantEmails)
    console.log(`✅ 增量推送完成：成功提交 ${instantRes.sent}/${instantEmails.length} 封（失败批次 ${instantRes.failedBatches}）`)
  }

  if (dailyEmails.length > 0) {
    const dailyRunKey = FORCE_DAILY ? `${todayShanghai}-force-${data.updatedAt}` : todayShanghai
    const dailyRes = await sendBatches('daily', dailyRunKey, dailyEmails)
    console.log(`✅ 每日汇总完成：成功提交 ${dailyRes.sent}/${dailyEmails.length} 封（失败批次 ${dailyRes.failedBatches}）`)

    if (dailyRes.failedBatches === 0) {
      const markRes = await fetch(`${SUBSCRIPTION_API_URL}/api/daily-sent`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${SECRET_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ date: todayShanghai }),
        signal: AbortSignal.timeout(15_000),
      })
      if (!markRes.ok) {
        console.error(`⚠️  回写日报发送日期失败 (HTTP ${markRes.status}): ${await markRes.text()}`)
      } else {
        console.log(`🗓️  已记录今日 (${todayShanghai}) 汇总日报发送状态`)
      }
    } else {
      console.warn('⚠️  日报存在失败批次，暂不标记当日已发送，以便下次运行补发')
    }
  }
}

await main()
