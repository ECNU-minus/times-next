<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { validate as isValidEmailSyntax } from 'email-validator'
import { Bell, Check, Clock, Loader2, Mail, ShieldCheck, Sparkles, Trash2, X } from 'lucide-vue-next'
import { CATEGORIES } from '../data/categories.ts'
import type { PushFrequency, Source } from '../types/notice.ts'
import { useStorage } from '../composables/useStorage.ts'

const props = defineProps<{
  open: boolean
  sources: Source[]
  followed: string[]
}>()

const emit = defineEmits<{
  close: []
}>()

const API_BASE = (import.meta.env.VITE_SUBSCRIPTION_API_URL || 'https://times-api.myecnu.org').replace(/\/+$/, '')
const STUDENT_DOMAIN = '@stu.ecnu.edu.cn'
const DEFAULT_SOURCE_IDS = ['bksy', 'cxcy-announcement', 'cxcy-contest']
const RESEND_COOLDOWN_SECONDS = 60

interface SavedSubPrefs {
  email: string
  frequency: PushFrequency
  sources: string[]
  keywordsText: string
  subscribedAt?: string
}

const savedPrefs = useStorage<SavedSubPrefs>('times:sub-prefs', {
  email: '',
  frequency: 'instant',
  sources: [],
  keywordsText: '',
})

const mode = ref<'subscribe' | 'unsubscribe'>('subscribe')
const savedEmail = savedPrefs.value.email.trim().toLowerCase()
const emailPrefix = ref(isValidStudentEmail(savedEmail) ? savedEmail.slice(0, -STUDENT_DOMAIN.length) : '')
const email = computed(() => `${emailPrefix.value.trim().toLowerCase()}${STUDENT_DOMAIN}`)
const emailError = ref('')
const frequency = ref<PushFrequency>(savedPrefs.value.frequency || 'instant')
const availableSourceIds = computed(() => new Set(props.sources.map((source) => source.id)))
const cachedSourceIds = filterAvailableSources(savedPrefs.value.sources)
if (cachedSourceIds.length !== savedPrefs.value.sources.length) {
  savedPrefs.value = { ...savedPrefs.value, sources: cachedSourceIds }
}
const selectedSources = ref(cachedSourceIds)
const keywordsText = ref(savedPrefs.value.keywordsText || '')

const code = ref('')
const codeExpiresAt = ref('')
const countdown = ref(0)
let timer: ReturnType<typeof setInterval> | null = null
const codeHint = computed(() => codeExpiresAt.value ? `验证码有效至 ${codeExpiresAt.value}` : '验证码 10 分钟内有效')

const sendingCode = ref(false)
const submitting = ref(false)
const feedback = ref<{ type: 'ok' | 'err'; text: string } | null>(null)

watch(email, () => {
  code.value = ''
  codeExpiresAt.value = ''
  feedback.value = null
})

onUnmounted(stopCountdown)

// 首次打开且尚未选择过订阅源时，默认同步「我的关注」或常用教务源
let hasOpened = false
watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return
    feedback.value = null
    if (!hasOpened && selectedSources.value.length === 0) {
      const followed = filterAvailableSources(props.followed)
      selectedSources.value = followed.length ? followed : filterAvailableSources(DEFAULT_SOURCE_IDS)
    }
    hasOpened = true
  },
  { immediate: true },
)

const selectedSet = computed(() => new Set(selectedSources.value))

const groupedSources = computed(() =>
  CATEGORIES.map((cat) => ({
    ...cat,
    items: props.sources.filter((s) => s.category === cat.id),
  })),
)

function filterAvailableSources(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => availableSourceIds.value.has(id)))]
}

function toggleSource(id: string) {
  if (selectedSet.value.has(id)) {
    selectedSources.value = selectedSources.value.filter((x) => x !== id)
  } else {
    selectedSources.value = [...selectedSources.value, id]
  }
}

function syncFromFollowed() {
  const followed = filterAvailableSources(props.followed)
  if (followed.length) selectedSources.value = followed
}

function selectAll() {
  selectedSources.value = props.sources.map((s) => s.id)
}

function clearAll() {
  selectedSources.value = []
}

function isValidStudentEmail(address: string): boolean {
  return address.endsWith(STUDENT_DOMAIN) && isValidEmailSyntax(address)
}

function handleEmailInput(event: Event) {
  const input = event.target as HTMLInputElement
  const trimmed = input.value.trim()
  const prefix = trimmed.toLowerCase().endsWith(STUDENT_DOMAIN) ? trimmed.slice(0, -STUDENT_DOMAIN.length) : input.value
  if (input.value !== prefix) input.value = prefix
  emailPrefix.value = prefix
  emailError.value = prefix.includes('@') ? '只需填写 @ 前的用户名部分，仅限 @stu.ecnu.edu.cn' : ''
}

function stopCountdown() {
  if (timer !== null) clearInterval(timer)
  timer = null
}

function startCountdown(seconds = RESEND_COOLDOWN_SECONDS) {
  stopCountdown()
  const deadline = Date.now() + seconds * 1000
  countdown.value = seconds
  timer = setInterval(() => {
    countdown.value = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    if (countdown.value === 0) stopCountdown()
  }, 1000)
}

async function handleSendCode() {
  feedback.value = null
  const cleanEmail = email.value
  if (!isValidStudentEmail(cleanEmail)) {
    emailError.value = '请输入有效的华东师大学生邮箱用户名'
    return
  }
  sendingCode.value = true
  try {
    const res = await fetch(`${API_BASE}/api/send-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail }),
    })
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('Retry-After'))
      startCountdown(Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : RESEND_COOLDOWN_SECONDS)
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `请求失败 (HTTP ${res.status})`)
    }
    const expiresAt = new Date(data.expiresAt)
    codeExpiresAt.value = Number.isFinite(expiresAt.getTime())
      ? expiresAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : ''
    code.value = ''
    startCountdown()
    feedback.value = { type: 'ok', text: `验证码已发送至 ${cleanEmail}，请查收邮件（含垃圾箱）` }
  } catch (e) {
    feedback.value = {
      type: 'err',
      text: e instanceof Error ? e.message : '发送验证码失败，请稍后重试',
    }
  } finally {
    sendingCode.value = false
  }
}

async function handleSubmit() {
  feedback.value = null
  const cleanEmail = email.value
  if (!isValidStudentEmail(cleanEmail)) {
    emailError.value = '请输入有效的华东师大学生邮箱用户名'
    return
  }
  const verificationCode = code.value.trim()
  if (!/^\d{6}$/.test(verificationCode)) {
    feedback.value = { type: 'err', text: '请输入邮件中的 6 位数字验证码' }
    return
  }

  const isSubscribe = mode.value === 'subscribe'
  if (isSubscribe && selectedSources.value.length === 0) {
    feedback.value = { type: 'err', text: '请至少勾选 1 个要订阅的通知来源' }
    return
  }

  const preferences = {
    email: cleanEmail,
    frequency: frequency.value,
    sources: [...selectedSources.value],
    keywordsText: keywordsText.value.trim(),
  }
  const verification = { email: cleanEmail, code: verificationCode }
  const payload = isSubscribe
    ? {
        ...verification,
        sources: preferences.sources,
        frequency: preferences.frequency,
        keywords: preferences.keywordsText.split(/[,，\s]+/).filter(Boolean),
      }
    : verification

  submitting.value = true
  try {
    const endpoint = isSubscribe ? '/api/subscribe' : '/api/unsubscribe'
    const res = await fetch(`${API_BASE}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `提交失败 (HTTP ${res.status})`)
    }

    if (isSubscribe) {
      savedPrefs.value = {
        ...preferences,
        subscribedAt: new Date().toISOString(),
      }
      feedback.value = {
        type: 'ok',
        text: `订阅成功！已为您订阅 ${preferences.sources.length} 个院系/部门通知。`,
      }
    } else {
      savedPrefs.value = {
        ...savedPrefs.value,
        subscribedAt: undefined,
      }
      feedback.value = { type: 'ok', text: `已成功退订 ${cleanEmail} 的所有邮件通知。` }
    }
    code.value = ''
    codeExpiresAt.value = ''
  } catch (e) {
    feedback.value = {
      type: 'err',
      text: e instanceof Error ? e.message : '操作失败，请稍后重试',
    }
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <Transition
    enter-active-class="transition duration-200 ease-out"
    enter-from-class="opacity-0"
    leave-active-class="transition duration-150 ease-in"
    leave-to-class="opacity-0"
  >
    <div
      v-if="open"
      class="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/40 p-4 backdrop-blur-[2px]"
      @click.self="emit('close')"
    >
      <div
        class="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-stone-200 bg-paper shadow-2xl dark:border-night-600 dark:bg-night-800"
      >
        <!-- 弹窗顶栏 -->
        <div class="flex items-center justify-between border-b border-stone-200/80 px-6 py-4 dark:border-night-600">
          <div class="flex items-center gap-2.5">
            <div class="flex h-8 w-8 items-center justify-center rounded-lg bg-ecnu-600/10 text-ecnu-600 dark:bg-ecnu-300/10 dark:text-ecnu-300">
              <Mail class="h-4 w-4" :stroke-width="2" />
            </div>
            <div>
              <h2 class="font-serif text-[17px] font-semibold text-stone-900 dark:text-stone-50">校内通知邮件订阅</h2>
              <p class="text-[11px] text-stone-400">免账号注册 · 按院系定向推送 · 随时一键退订</p>
            </div>
          </div>
          <button
            type="button"
            class="rounded-lg p-1.5 text-stone-400 transition hover:bg-stone-200/60 hover:text-stone-700 dark:hover:bg-night-700 dark:hover:text-stone-200"
            aria-label="关闭"
            @click="emit('close')"
          >
            <X class="h-5 w-5" />
          </button>
        </div>

        <!-- 模式切换 -->
        <div class="flex border-b border-stone-200/80 bg-stone-100/70 px-6 pt-2.5 dark:border-night-600 dark:bg-night/50">
          <button
            type="button"
            :disabled="submitting"
            class="border-b-2 px-4 pb-2.5 text-[13px] font-medium transition"
            :class="
              mode === 'subscribe'
                ? 'border-ecnu-600 text-ecnu-600 dark:border-ecnu-300 dark:text-ecnu-300'
                : 'border-transparent text-stone-500 hover:text-stone-800 dark:text-stone-400 dark:hover:text-stone-200'
            "
            @click="(mode = 'subscribe'), (feedback = null)"
          >
            新增 / 更新订阅
          </button>
          <button
            type="button"
            :disabled="submitting"
            class="border-b-2 px-4 pb-2.5 text-[13px] font-medium transition"
            :class="
              mode === 'unsubscribe'
                ? 'border-ecnu-600 text-ecnu-600 dark:border-ecnu-300 dark:text-ecnu-300'
                : 'border-transparent text-stone-500 hover:text-stone-800 dark:text-stone-400 dark:hover:text-stone-200'
            "
            @click="(mode = 'unsubscribe'), (feedback = null)"
          >
            取消订阅
          </button>
          <span
            v-if="savedPrefs.subscribedAt && mode === 'subscribe'"
            class="ml-auto inline-flex items-center gap-1 pb-2 text-[11px] text-emerald-700 dark:text-emerald-400"
          >
            <ShieldCheck class="h-3.5 w-3.5" /> 已保存本地订阅记录
          </span>
        </div>

        <!-- 内容区 -->
        <div class="flex-1 space-y-5 overflow-y-auto px-6 py-5 [scrollbar-width:thin]">
          <!-- 1. 邮箱与验证码 -->
          <div class="space-y-3">
            <label for="subscription-email" class="block text-xs font-medium text-stone-700 dark:text-stone-300">
              1. 接收邮箱（仅限华东师大学生邮箱）
            </label>
            <div class="flex flex-col gap-2 sm:flex-row">
              <div class="flex min-w-0 flex-1 items-center rounded-lg border border-stone-200 bg-white transition focus-within:border-ecnu-400 focus-within:ring-4 focus-within:ring-ecnu-100 dark:border-night-600 dark:bg-night dark:focus-within:border-ecnu-700 dark:focus-within:ring-ecnu-900/50">
                <input
                  id="subscription-email"
                  :value="emailPrefix"
                  type="text"
                  inputmode="email"
                  autocomplete="username"
                  autocapitalize="none"
                  :spellcheck="false"
                  :disabled="sendingCode || submitting"
                  :aria-invalid="!!emailError"
                  :aria-describedby="emailError ? 'subscription-email-domain subscription-email-error' : 'subscription-email-domain'"
                  placeholder="邮箱用户名"
                  class="w-0 min-w-0 flex-1 rounded-l-lg bg-transparent px-3.5 py-2 text-[13.5px] outline-none placeholder:text-stone-400"
                  @input="handleEmailInput"
                />
                <span id="subscription-email-domain" class="shrink-0 border-l border-stone-200 px-2.5 text-[13px] text-stone-500 dark:border-night-600 dark:text-stone-400">
                  {{ STUDENT_DOMAIN }}
                </span>
              </div>
              <button
                type="button"
                :disabled="sendingCode || submitting || countdown > 0 || !emailPrefix.trim()"
                class="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-stone-200 bg-white px-4 py-2 text-[13px] font-medium text-stone-700 transition hover:border-stone-300 hover:bg-stone-50 disabled:pointer-events-none disabled:opacity-50 dark:border-night-600 dark:bg-night-700 dark:text-stone-200"
                @click="handleSendCode"
              >
                <Loader2 v-if="sendingCode" class="h-3.5 w-3.5 animate-spin" />
                <span>{{ countdown > 0 ? `${countdown}s 后可重发` : '获取邮箱验证码' }}</span>
              </button>
            </div>
            <p v-if="emailError" id="subscription-email-error" role="alert" class="text-xs text-rose-700 dark:text-rose-300">{{ emailError }}</p>
            <div class="flex items-center gap-2">
              <input
                v-model="code"
                type="text"
                inputmode="numeric"
                autocomplete="one-time-code"
                maxlength="6"
                aria-label="6 位邮箱验证码"
                placeholder="输入邮件收到的 6 位数字验证码"
                class="w-full rounded-lg border border-stone-200 bg-white px-3.5 py-2 text-[13.5px] tracking-widest outline-none transition placeholder:tracking-normal placeholder:text-stone-400 focus:border-ecnu-400 focus:ring-4 focus:ring-ecnu-100 dark:focus:ring-ecnu-900/50 sm:max-w-xs dark:border-night-600 dark:bg-night dark:focus:border-ecnu-700"
              />
              <span class="text-[11px] text-stone-400">{{ codeHint }}</span>
            </div>
          </div>

          <template v-if="mode === 'subscribe'">
            <!-- 2. 推送频率 -->
            <div class="space-y-2.5">
              <label class="block text-xs font-medium text-stone-700 dark:text-stone-300">2. 选择推送方式</label>
              <div class="grid gap-2.5 sm:grid-cols-2">
                <button
                  type="button"
                  class="flex items-start gap-3 rounded-xl border p-3.5 text-left transition"
                  :class="
                    frequency === 'instant'
                      ? 'border-ecnu-600 bg-ecnu-600/[0.04] ring-1 ring-ecnu-600 dark:border-ecnu-400 dark:bg-ecnu-400/10 dark:ring-ecnu-400'
                      : 'border-stone-200 bg-white hover:border-stone-300 dark:border-night-600 dark:bg-night'
                  "
                  @click="frequency = 'instant'"
                >
                  <Bell
                    class="mt-0.5 h-4 w-4 shrink-0"
                    :class="frequency === 'instant' ? 'text-ecnu-600 dark:text-ecnu-300' : 'text-stone-400'"
                  />
                  <div>
                    <div class="text-[13px] font-medium text-stone-900 dark:text-stone-100">每 2 小时增量推送（推荐）</div>
                    <p class="mt-0.5 text-[11.5px] leading-relaxed text-stone-500 dark:text-stone-400">
                      每次抓取发现所选院系有新通知时立即发信，无新增绝不打扰
                    </p>
                  </div>
                </button>

                <button
                  type="button"
                  class="flex items-start gap-3 rounded-xl border p-3.5 text-left transition"
                  :class="
                    frequency === 'daily'
                      ? 'border-ecnu-600 bg-ecnu-600/[0.04] ring-1 ring-ecnu-600 dark:border-ecnu-400 dark:bg-ecnu-400/10 dark:ring-ecnu-400'
                      : 'border-stone-200 bg-white hover:border-stone-300 dark:border-night-600 dark:bg-night'
                  "
                  @click="frequency = 'daily'"
                >
                  <Clock
                    class="mt-0.5 h-4 w-4 shrink-0"
                    :class="frequency === 'daily' ? 'text-ecnu-600 dark:text-ecnu-300' : 'text-stone-400'"
                  />
                  <div>
                    <div class="text-[13px] font-medium text-stone-900 dark:text-stone-100">每日晚间汇总</div>
                    <p class="mt-0.5 text-[11.5px] leading-relaxed text-stone-500 dark:text-stone-400">
                      将过去 24 小时内所选院系的新通知汇总为一封邮件
                    </p>
                  </div>
                </button>
              </div>
            </div>

            <!-- 3. 订阅院系选择 -->
            <div class="space-y-2.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <label class="text-xs font-medium text-stone-700 dark:text-stone-300">
                  3. 选择要订阅的院系 / 部门（已选
                  <span class="font-semibold text-ecnu-600 dark:text-ecnu-300">{{ selectedSources.length }}</span>
                  / {{ sources.length }}）
                </label>
                <div class="flex items-center gap-2 text-xs">
                  <button
                    v-if="followed.length"
                    type="button"
                    class="inline-flex items-center gap-1 text-ecnu-600 hover:underline dark:text-ecnu-300"
                    @click="syncFromFollowed"
                  >
                    <Sparkles class="h-3 w-3" /> 同步「我的关注」({{ followed.length }})
                  </button>
                  <span v-if="followed.length" class="text-stone-300 dark:text-night-600">|</span>
                  <button type="button" class="text-stone-500 hover:text-stone-800 dark:hover:text-stone-200" @click="selectAll">
                    全选
                  </button>
                  <span class="text-stone-300 dark:text-night-600">|</span>
                  <button type="button" class="text-stone-500 hover:text-stone-800 dark:hover:text-stone-200" @click="clearAll">
                    清空
                  </button>
                </div>
              </div>

              <div class="max-h-56 space-y-3 overflow-y-auto rounded-xl border border-stone-200 bg-white p-3.5 dark:border-night-600 dark:bg-night">
                <div v-for="group in groupedSources" :key="group.id">
                  <div class="mb-1.5 text-[11px] font-medium text-stone-400">{{ group.label }}</div>
                  <div class="flex flex-wrap gap-1.5">
                    <button
                      v-for="s in group.items"
                      :key="s.id"
                      type="button"
                      class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] transition"
                      :class="
                        selectedSet.has(s.id)
                          ? 'border-ecnu-600/80 bg-ecnu-600 text-white dark:border-ecnu-400 dark:bg-ecnu-600'
                          : 'border-stone-200 bg-stone-50/70 text-stone-600 hover:border-stone-300 hover:text-stone-900 dark:border-night-600 dark:bg-night-800 dark:text-stone-300'
                      "
                      @click="toggleSource(s.id)"
                    >
                      <Check v-if="selectedSet.has(s.id)" class="h-3 w-3 stroke-[2.5]" />
                      <span>{{ s.name }}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <!-- 4. 关键词过滤（可选） -->
            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-stone-700 dark:text-stone-300">
                4. 关键词过滤（选填，多个词用空格分隔；留空则接收所选学院全部新通知）
              </label>
              <input
                v-model="keywordsText"
                type="text"
                placeholder="例如：奖学金 选课 保研 竞赛 讲座（留空代表不过滤）"
                class="w-full rounded-lg border border-stone-200 bg-white px-3.5 py-2 text-[13px] outline-none transition placeholder:text-stone-400 focus:border-ecnu-400 focus:ring-4 focus:ring-ecnu-100 dark:focus:ring-ecnu-900/50 dark:border-night-600 dark:bg-night dark:focus:border-ecnu-700"
              />
            </div>
          </template>

          <template v-else>
            <div class="rounded-xl border border-stone-200 bg-white p-4 text-[13px] leading-relaxed text-stone-600 dark:border-night-600 dark:bg-night dark:text-stone-300">
              <p>您可以通过以下两种方式随时取消订阅：</p>
              <ul class="mt-2 list-disc space-y-1 pl-5 text-xs text-stone-500 dark:text-stone-400">
                <li>直接点击任何一封推送邮件底部的<strong>「一键退订」</strong>链接（无需输入验证码）。</li>
                <li>或在上方输入您的订阅邮箱并获取验证码，点击下方「确认退订」按钮。</li>
              </ul>
            </div>
          </template>

          <!-- 提示反馈 -->
          <div
            v-if="feedback"
            class="rounded-xl px-4 py-2.5 text-[13px]"
            :class="
              feedback.type === 'ok'
                ? 'bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-800/50'
                : 'bg-rose-50 text-rose-700 ring-1 ring-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:ring-rose-800/50'
            "
          >
            {{ feedback.text }}
          </div>
        </div>

        <!-- 底部操作栏 -->
        <div class="flex items-center justify-between border-t border-stone-200/80 bg-stone-100/50 px-6 py-3.5 dark:border-night-600 dark:bg-night/50">
          <span class="text-[11px] text-stone-400">
            如修改已订阅的学院或频率，使用同一邮箱重新保存即可覆盖
          </span>
          <div class="flex items-center gap-2.5">
            <button
              type="button"
              class="rounded-lg px-3.5 py-2 text-[13px] text-stone-500 transition hover:bg-stone-200/60 hover:text-stone-800 dark:hover:bg-night-700 dark:hover:text-stone-200"
              @click="emit('close')"
            >
              关闭
            </button>
            <button
              type="button"
              :disabled="submitting || sendingCode"
              class="inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-[13px] font-medium text-white shadow-sm transition disabled:pointer-events-none disabled:opacity-50"
              :class="mode === 'subscribe' ? 'bg-ecnu-600 hover:bg-ecnu-700' : 'bg-rose-600 hover:bg-rose-700'"
              @click="handleSubmit"
            >
              <Loader2 v-if="submitting" class="h-4 w-4 animate-spin" />
              <Trash2 v-else-if="mode === 'unsubscribe'" class="h-3.5 w-3.5" />
              <Check v-else class="h-3.5 w-3.5" />
              <span>{{ mode === 'subscribe' ? '确认保存订阅' : '确认退订' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </Transition>
</template>
