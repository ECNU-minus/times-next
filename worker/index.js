/**
 * 华东师大·旧闻缓递 (ECNU Times) — 邮件订阅 Cloudflare Worker
 *
 * 绑定的资源与环境变量：
 * - KV Namespace:    SUBSCRIBERS    (按 sub:<email> 分键存储订阅及日报发送记录)
 * - Durable Object:  AUTH_GUARD     (原子管理 6 位验证码校验/单次消费、邮箱冷却与 IP 限流)
 * - Secret:          RESEND_API_KEY (Resend 邮件 API Key，以 re_ 开头)
 * - Secret:          SECRET_KEY     (随机密钥，用于签名一键退订链接及 GitHub Actions 鉴权)
 * - Var:             RESEND_FROM    (发件人，例如 "华师旧闻缓递 <times@myecnu.org>")
 * - Var:             SITE_URL       (主站地址，默认 "https://times.myecnu.org")
 */
import { DurableObject } from 'cloudflare:workers'
import { validate as isValidEmailSyntax } from 'email-validator'

const STUDENT_DOMAIN = '@stu.ecnu.edu.cn'
const SUB_PREFIX = 'sub:'
const LAST_DAILY_DATE_KEY = 'meta:lastDailyDate'

const CODE_TTL_MS = 10 * 60 * 1000 // 验证码 10 分钟有效
const CODE_COOLDOWN_MS = 60 * 1000 // 同邮箱 60 秒冷却
const CODE_MAX_ATTEMPTS = 5 // 单次验证码最多错误尝试 5 次
const IP_WINDOW_MS = 10 * 60 * 1000 // IP 限流窗口：10 分钟
const IP_MAX_REQUESTS = 10 // 同 IP 每 10 分钟最多发码 10 次

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Expose-Headers': 'Retry-After',
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
      ...extraHeaders,
    },
  })
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      ...corsHeaders,
    },
  })
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase()
}

function isValidStudentEmail(email) {
  return email.endsWith(STUDENT_DOMAIN) && isValidEmailSyntax(email)
}

async function safeEqual(a, b) {
  const enc = new TextEncoder()
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b))),
  ])
  return crypto.subtle.timingSafeEqual(ha, hb)
}

async function hmacSign(secret, message) {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Durable Object：按 email:<addr> 和 ip:<addr> 隔离，原子管理验证码、发码冷却与 IP 限流。
 */
export class AuthGuard extends DurableObject {
  async checkIpRateLimit() {
    const now = Date.now()
    const rawHits = (await this.ctx.storage.get('ip_hits')) || []
    const hits = rawHits.filter((ts) => now - ts < IP_WINDOW_MS)

    if (hits.length >= IP_MAX_REQUESTS) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((hits[0] + IP_WINDOW_MS - now) / 1000)) }
    }

    hits.push(now)
    await this.ctx.storage.put('ip_hits', hits)
    await this.ctx.storage.setAlarm(now + IP_WINDOW_MS)
    return { allowed: true, retryAfter: 0 }
  }

  async reserveEmailCode(code) {
    const now = Date.now()
    const cooldownUntil = await this.ctx.storage.get('cooldownUntil')
    if (cooldownUntil && now < cooldownUntil) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((cooldownUntil - now) / 1000)) }
    }

    const expiresAtMs = now + CODE_TTL_MS
    await this.ctx.storage.put({
      cooldownUntil: now + CODE_COOLDOWN_MS,
      otp: { code, expiresAt: expiresAtMs, attempts: 0 },
    })
    await this.ctx.storage.setAlarm(expiresAtMs)
    return { allowed: true, expiresAt: new Date(expiresAtMs).toISOString() }
  }

  async rollbackEmailCode(code) {
    const otp = await this.ctx.storage.get('otp')
    if (otp?.code === code) {
      await this.ctx.storage.delete(['otp', 'cooldownUntil'])
    }
  }

  async verifyEmailCode(inputCode) {
    const now = Date.now()
    const otp = await this.ctx.storage.get('otp')
    if (!otp) return { ok: false, error: '验证码不存在或已失效，请重新获取' }
    if (now > otp.expiresAt) {
      await this.ctx.storage.delete('otp')
      return { ok: false, error: '验证码已过期，请重新获取' }
    }

    if (inputCode === otp.code) {
      await this.ctx.storage.delete('otp')
      return { ok: true }
    }

    const attempts = otp.attempts + 1
    if (attempts >= CODE_MAX_ATTEMPTS) {
      await this.ctx.storage.delete('otp')
      return { ok: false, error: '验证码错误次数过多，请重新获取' }
    }

    await this.ctx.storage.put('otp', { ...otp, attempts })
    return { ok: false, error: `验证码不正确，还可尝试 ${CODE_MAX_ATTEMPTS - attempts} 次` }
  }

  async alarm() {
    // 每次写入都将闹钟推迟到最长窗口之后，触发时所有状态均已过期
    await this.ctx.storage.deleteAll()
  }
}

async function listAllSubscribers(env) {
  const keys = []
  let cursor
  while (true) {
    const page = await env.SUBSCRIBERS.list({ prefix: SUB_PREFIX, cursor })
    for (const k of page.keys) keys.push(k.name)
    if (page.list_complete) break
    cursor = page.cursor
  }

  const values = await Promise.all(keys.map((k) => env.SUBSCRIBERS.get(k, 'json')))
  return values
    .filter((sub) => sub && sub.email)
    .sort((a, b) => a.email.localeCompare(b.email))
}

async function sendResendEmail(env, { to, subject, html, text }) {
  if (!env.RESEND_API_KEY) {
    const err = new Error('邮件服务尚未配置（缺少 RESEND_API_KEY）')
    err.status = 503
    throw err
  }
  const from = env.RESEND_FROM || '华师旧闻缓递 <onboarding@resend.dev>'
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from, to: [to], subject, html, text }),
  })
  if (!res.ok) {
    throw new Error(`邮件服务返回错误 (${res.status}): ${await res.text()}`)
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders })
    }

    if (!env.SECRET_KEY || !env.SUBSCRIBERS || !env.AUTH_GUARD) {
      return jsonResponse({ ok: false, error: '服务端未完成环境变量或绑定配置' }, 500)
    }

    const url = new URL(request.url)
    const path = url.pathname
    const siteUrl = (env.SITE_URL || 'https://times.myecnu.org').replace(/\/+$/, '')

    try {
      // 1. 发送 6 位邮箱验证码 (POST /api/send-code)
      if (path === '/api/send-code' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const email = normalizeEmail(body.email)
        if (!isValidStudentEmail(email)) {
          return jsonResponse({ ok: false, error: '仅支持华东师大学生邮箱（xxx@stu.ecnu.edu.cn）' }, 400)
        }

        const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown'
        const ipGuard = env.AUTH_GUARD.get(env.AUTH_GUARD.idFromName(`ip:${clientIp}`))
        const ipCheck = await ipGuard.checkIpRateLimit()
        if (!ipCheck.allowed) {
          return jsonResponse(
            { ok: false, error: `当前网络请求过于频繁，请 ${ipCheck.retryAfter} 秒后再试` },
            429,
            { 'Retry-After': String(ipCheck.retryAfter) },
          )
        }

        const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0')
        const emailGuard = env.AUTH_GUARD.get(env.AUTH_GUARD.idFromName(`email:${email}`))
        const reserved = await emailGuard.reserveEmailCode(code)
        if (!reserved.allowed) {
          return jsonResponse(
            { ok: false, error: `验证码发送过于频繁，请 ${reserved.retryAfter} 秒后再试` },
            429,
            { 'Retry-After': String(reserved.retryAfter) },
          )
        }

        try {
          await sendResendEmail(env, {
            to: email,
            subject: `【华师旧闻缓递】邮箱验证码：${code}`,
            text: `您的华师旧闻缓递（ECNU Times）邮箱验证码为：${code}，10 分钟内有效。如非本人操作请忽略本邮件。`,
            html: `
              <div style="background:#f6f4ef;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1c1917;">
                <div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e7e5e4;border-radius:12px;padding:28px;">
                  <div style="font-size:11px;letter-spacing:0.2em;color:#7a2c38;font-weight:600;">ECNU TIMES · 华师旧闻缓递</div>
                  <h2 style="margin:8px 0 16px;font-size:20px;color:#1c1917;">验证您的订阅邮箱</h2>
                  <p style="font-size:14px;color:#57534e;line-height:1.6;margin:0 0 16px;">请在网页订阅窗口中输入以下 6 位数字验证码（10 分钟内有效）：</p>
                  <div style="background:#f5f5f4;border-radius:8px;padding:16px;text-align:center;font-size:28px;font-weight:700;letter-spacing:0.25em;color:#7a2c38;">
                    ${code}
                  </div>
                  <p style="font-size:12px;color:#a8a29e;margin:20px 0 0;">如非您本人操作，请直接忽略此邮件。</p>
                </div>
              </div>
            `,
          })
        } catch (err) {
          await emailGuard.rollbackEmailCode(code)
          throw err
        }

        return jsonResponse({ ok: true, expiresAt: reserved.expiresAt })
      }

      // 2. 确认保存订阅 (POST /api/subscribe)
      if (path === '/api/subscribe' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const email = normalizeEmail(body.email)
        const code = String(body.code || '').trim()
        const frequency = body.frequency === 'daily' ? 'daily' : 'instant'
        const sources = Array.isArray(body.sources)
          ? [...new Set(body.sources.map((s) => String(s).trim()).filter(Boolean))].slice(0, 50)
          : []
        const keywords = Array.isArray(body.keywords)
          ? [...new Set(body.keywords.map((k) => String(k).trim()).filter(Boolean))].slice(0, 20)
          : []

        if (!isValidStudentEmail(email)) {
          return jsonResponse({ ok: false, error: '仅支持华东师大学生邮箱（xxx@stu.ecnu.edu.cn）' }, 400)
        }
        if (sources.length === 0) {
          return jsonResponse({ ok: false, error: '请至少选择一个要订阅的院系或部门' }, 400)
        }

        const emailGuard = env.AUTH_GUARD.get(env.AUTH_GUARD.idFromName(`email:${email}`))
        const verified = await emailGuard.verifyEmailCode(code)
        if (!verified.ok) {
          return jsonResponse({ ok: false, error: verified.error }, 400)
        }

        const now = new Date().toISOString()
        const prev = await env.SUBSCRIBERS.get(SUB_PREFIX + email, 'json')
        await env.SUBSCRIBERS.put(
          SUB_PREFIX + email,
          JSON.stringify({
            email,
            sources,
            frequency,
            keywords,
            createdAt: prev?.createdAt || now,
            updatedAt: now,
          }),
        )

        const unsubToken = await hmacSign(env.SECRET_KEY, `unsub:${email}`)
        const unsubUrl = `${url.origin}/api/unsubscribe?email=${encodeURIComponent(email)}&token=${unsubToken}`
        const freqLabel = frequency === 'daily' ? '每日晚间汇总' : '每 2 小时增量推送（有新通知立即发送）'
        const keywordsDisplay = keywords.length ? keywords.join('、') : '无（接收所选来源全部新通知）'

        try {
          await sendResendEmail(env, {
            to: email,
            subject: '【华师旧闻缓递】校内通知订阅已生效',
            text: `您已成功订阅华东师大·旧闻缓递（${siteUrl}）！\n推送方式：${freqLabel}\n已选通知源数量：${sources.length} 个\n${keywords.length ? `关键词过滤：${keywords.join('、')}\n` : ''}\n如需一键退订，请访问：${unsubUrl}`,
            html: `
              <div style="background:#f6f4ef;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1c1917;">
                <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e7e5e4;border-radius:12px;padding:28px;">
                  <div style="font-size:11px;letter-spacing:0.2em;color:#7a2c38;font-weight:600;">ECNU TIMES · 华师旧闻缓递</div>
                  <h2 style="margin:8px 0 14px;font-size:20px;color:#1c1917;">订阅已生效</h2>
                  <p style="font-size:14px;color:#57534e;line-height:1.6;margin:0 0 16px;">
                    您好！您的校内通知邮件订阅已保存成功：
                  </p>
                  <div style="background:#fafaf9;border:1px solid #e7e5e4;border-radius:8px;padding:14px 16px;font-size:13px;line-height:1.8;color:#44403c;">
                    <div><strong>接收邮箱：</strong>${escapeHtml(email)}</div>
                    <div><strong>推送方式：</strong>${escapeHtml(freqLabel)}</div>
                    <div><strong>订阅来源：</strong>共 ${sources.length} 个院系/部门</div>
                    <div><strong>关键词过滤：</strong>${escapeHtml(keywordsDisplay)}</div>
                  </div>
                  <div style="margin-top:20px;font-size:12px;color:#78716c;line-height:1.6;">
                    <a href="${escapeHtml(siteUrl)}/?subscribe=1" style="color:#7a2c38;text-decoration:underline;">修改订阅偏好</a>
                    &nbsp;·&nbsp;
                    <a href="${escapeHtml(unsubUrl)}" style="color:#78716c;text-decoration:underline;">一键取消订阅</a>
                  </div>
                </div>
              </div>
            `,
          })
        } catch (err) {
          console.error('确认邮件发送失败（订阅已保存）:', err)
        }

        return jsonResponse({ ok: true })
      }

      // 3. 验证码方式退订 (POST /api/unsubscribe)
      if (path === '/api/unsubscribe' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}))
        const email = normalizeEmail(body.email)
        const code = String(body.code || '').trim()

        if (!isValidStudentEmail(email)) {
          return jsonResponse({ ok: false, error: '仅支持华东师大学生邮箱（xxx@stu.ecnu.edu.cn）' }, 400)
        }

        const emailGuard = env.AUTH_GUARD.get(env.AUTH_GUARD.idFromName(`email:${email}`))
        const verified = await emailGuard.verifyEmailCode(code)
        if (!verified.ok) {
          return jsonResponse({ ok: false, error: verified.error }, 400)
        }

        await env.SUBSCRIBERS.delete(SUB_PREFIX + email)
        return jsonResponse({ ok: true })
      }

      // 4. 邮件底部一键退订链接 (GET /api/unsubscribe?email=...&token=...)
      if (path === '/api/unsubscribe' && request.method === 'GET') {
        const email = normalizeEmail(url.searchParams.get('email'))
        const token = String(url.searchParams.get('token') || '').trim()
        if (!email || !token || !isValidStudentEmail(email)) {
          return htmlResponse('<h3>参数缺失或邮箱格式无效，无法完成退订</h3>', 400)
        }
        const expected = await hmacSign(env.SECRET_KEY, `unsub:${email}`)
        if (!(await safeEqual(token, expected))) {
          return htmlResponse('<h3>退订链接无效或签名校验失败</h3>', 403)
        }

        await env.SUBSCRIBERS.delete(SUB_PREFIX + email)

        return htmlResponse(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>已取消订阅 · 华师旧闻缓递</title>
</head>
<body style="background:#f6f4ef;margin:0;padding:48px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1c1917;">
  <div style="max-width:440px;margin:0 auto;background:#fff;border:1px solid #e7e5e4;border-radius:14px;padding:28px;text-align:center;">
    <div style="font-size:11px;letter-spacing:0.2em;color:#7a2c38;font-weight:600;">ECNU TIMES</div>
    <h2 style="margin:10px 0 12px;font-size:20px;">已成功取消订阅</h2>
    <p style="font-size:14px;color:#57534e;line-height:1.6;">邮箱 <strong>${escapeHtml(email)}</strong> 将不再收到华师旧闻缓递的邮件通知。</p>
    <a href="${escapeHtml(siteUrl)}" style="display:inline-block;margin-top:16px;padding:8px 18px;background:#7a2c38;color:#fff;border-radius:8px;text-decoration:none;font-size:13px;">返回旧闻缓递首页</a>
  </div>
</body>
</html>`)
      }

      // 5. 供 GitHub Actions 拉取全部订阅者列表与日报去重状态 (GET /api/subscribers)
      if (path === '/api/subscribers' && request.method === 'GET') {
        const auth = request.headers.get('Authorization') || ''
        if (!(await safeEqual(auth, `Bearer ${env.SECRET_KEY}`))) {
          return jsonResponse({ ok: false, error: 'Unauthorized' }, 401)
        }
        const [rawSubscribers, lastDailySentDate] = await Promise.all([
          listAllSubscribers(env),
          env.SUBSCRIBERS.get(LAST_DAILY_DATE_KEY),
        ])
        const subscribers = await Promise.all(
          rawSubscribers.map(async (sub) => {
            const unsubToken = await hmacSign(env.SECRET_KEY, `unsub:${sub.email}`)
            return {
              ...sub,
              unsubUrl: `${url.origin}/api/unsubscribe?email=${encodeURIComponent(sub.email)}&token=${unsubToken}`,
            }
          }),
        )
        return jsonResponse({
          ok: true,
          subscribers,
          lastDailySentDate: lastDailySentDate || null,
        })
      }

      // 6. 记录当日汇总日报已发送完成 (POST /api/daily-sent)
      if (path === '/api/daily-sent' && request.method === 'POST') {
        const auth = request.headers.get('Authorization') || ''
        if (!(await safeEqual(auth, `Bearer ${env.SECRET_KEY}`))) {
          return jsonResponse({ ok: false, error: 'Unauthorized' }, 401)
        }
        const body = await request.json().catch(() => ({}))
        const date = String(body.date || '').trim()
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          return jsonResponse({ ok: false, error: 'date 必须为 YYYY-MM-DD 格式' }, 400)
        }
        await env.SUBSCRIBERS.put(LAST_DAILY_DATE_KEY, date)
        return jsonResponse({ ok: true, lastDailySentDate: date })
      }

      return jsonResponse({ ok: false, error: 'Not found' }, 404)
    } catch (e) {
      const status = typeof e?.status === 'number' ? e.status : 500
      return jsonResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }, status)
    }
  },
}
