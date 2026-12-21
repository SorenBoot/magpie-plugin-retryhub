import { isDeepStrictEqual } from "node:util"

export const defaultInterval = 5

function rule(id, field, value, action) {
  return { id, enabled: true, field, value, action, mode: "default", seconds: defaultInterval, cap: 300, sequence: [], jitter: false, maxRetries: 0 }
}

const quota = "insufficient_quota,quota_exceeded,insufficient_balance,billing_hard_limit_reached,usage_limit_reached,quota_exhausted"
const capacity = "overloaded_error,model_overloaded,server_overloaded,insufficient_capacity,model_capacity_exceeded,capacity_exhausted"
const limited = "rate_limit_exceeded,rate_limit_error,too_many_requests"

export const defaultRules = [
  rule("auth", "status", "401", "pause"),
  rule("invalid-request", "status", "400,403", "return"),
  rule("quota-code", "code", quota, "pause"),
  rule("quota-type", "type", quota, "pause"),
  rule("quota-message", "regex", "insufficient[ _](quota|balance)|exceeded your current quota|quota (exceeded|exhausted)|余额不足|(?:额度|配额)(?:不足|已用尽|已耗尽)", "pause"),
  rule("rate-limit", "status", "429", "rotate"),
  rule("rate-code", "code", limited, "rotate"),
  rule("rate-type", "type", limited, "rotate"),
  rule("upstream", "status", "502,503,504,529", "rotate"),
  rule("network", "network", "", "rotate"),
  rule("timeout", "status", "408", "retry"),
  rule("capacity-code", "code", capacity, "retry"),
  rule("capacity-type", "type", capacity, "retry"),
  rule("capacity-message", "regex", "model is (?:currently )?at capacity|model is overloaded|no available capacity", "retry"),
]

export function upgradeRules(rules) {
  return rules.map(entry => {
    const preset = defaultRules.find(item => item.id === entry.id)
    if (!preset) return entry
    const original = { ...preset, mode: "fixed", seconds: entry.id.startsWith("rate-") ? 15 : 5 }
    return isDeepStrictEqual(entry, original) ? preset : entry
  })
}

function positiveSeconds(value) {
  return Number.isFinite(value) && value >= 0.001 && value * 1000 <= Number.MAX_SAFE_INTEGER
}

export function validateRules(rules) {
  if (!Array.isArray(rules)) throw new Error("重试规则必须是数组")
  const ids = new Set()
  return rules.map((entry, index) => {
    const label = `第 ${index + 1} 条规则：`
    if (typeof entry?.id !== "string" || !entry.id.trim()) throw new Error(label + "缺少规则 ID")
    const id = entry.id.trim()
    if (ids.has(id)) throw new Error(label + "规则 ID 重复")
    ids.add(id)
    const { enabled, field, action, mode, seconds, cap, sequence, jitter, maxRetries } = entry
    if (typeof enabled !== "boolean" || typeof jitter !== "boolean") throw new Error(label + "启用和抖动选项必须是布尔值")
    if (!["status", "code", "type", "contains", "regex", "network"].includes(field)) throw new Error(label + "匹配字段无效")
    if (!["retry", "rotate", "pause", "return"].includes(action)) throw new Error(label + "处理动作无效")
    if (!["default", "fixed", "linear", "exponential", "sequence"].includes(mode)) throw new Error(label + "等待模式无效")
    if (!positiveSeconds(seconds) || !positiveSeconds(cap)) throw new Error(label + "间隔和上限必须至少为 0.001 秒")
    if (!Array.isArray(sequence) || !sequence.every(positiveSeconds) || (mode === "sequence" && !sequence.length)) {
      throw new Error(label + "等待序列须包含有效的正秒数")
    }
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw new Error(label + "重试次数必须是非负整数")
    if (typeof entry.value !== "string" || (field !== "network" && !entry.value.trim())) throw new Error(label + "请填写匹配值")
    let value = field === "network" ? "" : entry.value.trim()
    if (["status", "code", "type"].includes(field)) {
      const choices = value.split(",").map(item => item.trim())
      if (choices.includes("")) throw new Error(label + "逗号之间不能留空")
      if (field === "status" && choices.some(item => !/^[1-5]\d{2}$/.test(item))) throw new Error(label + "HTTP 状态码应为 100 至 599")
      value = choices.join(",")
    }
    if (field === "regex") {
      try {
        new RegExp(value, "i")
      } catch {
        throw new Error(label + "正则表达式无效")
      }
    }
    return { id, enabled, field, value, action, mode, seconds, cap, sequence: [...sequence], jitter, maxRetries }
  })
}

function matches(entry, failure) {
  if (!entry.enabled) return false
  if (entry.action === "pause" && entry.id.startsWith("quota-") && failure.status === 429
    && /\b(?:tpm|rpm)\b|(?:tokens?|requests?) per minute/i.test(failure.message)
    && defaultRules.some(rule => rule.id === entry.id && rule.field === entry.field && rule.value === entry.value)) return false
  if (entry.field === "network") return failure.status === 0
  if (entry.field === "contains") return failure.message.toLowerCase().includes(entry.value.toLowerCase())
  if (entry.field === "regex") return new RegExp(entry.value, "i").test(failure.message)
  return entry.value.toLowerCase().split(",").includes(String(failure[entry.field]).toLowerCase())
}

function interval(entry, count) {
  if (entry.mode === "sequence") return entry.sequence[Math.min(count, entry.sequence.length) - 1]
  if (entry.mode === "linear") return entry.seconds * count
  if (entry.mode === "exponential") return entry.seconds * 2 ** (count - 1)
  return entry.seconds
}

export function decide(rules, failure, count, retryInterval = defaultInterval) {
  const entry = rules.find(candidate => matches(candidate, failure))
  if (!entry || entry.action === "return" || (entry.maxRetries && count > entry.maxRetries)) {
    return { action: "return", delayMs: 0, ruleId: entry?.id ?? "" }
  }
  if (entry.action === "pause") {
    if (failure.retryAfterMs > 0 && ["quota-code", "quota-type", "quota-message"].includes(entry.id)) {
      return { action: "rotate", delayMs: Math.max(retryInterval * 1000, failure.retryAfterMs), ruleId: entry.id }
    }
    return { action: "pause", delayMs: 0, ruleId: entry.id }
  }
  const factor = entry.jitter ? 0.8 + Math.random() * 0.4 : 1
  const seconds = entry.mode === "default" ? retryInterval : Math.min(entry.cap, interval(entry, count) * factor)
  return { action: entry.action, delayMs: Math.max(failure.retryAfterMs, Math.round(seconds * 1000)), ruleId: entry.id }
}
