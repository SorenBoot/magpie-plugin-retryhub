import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { decide } from "./retry.mjs"
import { createUsage, inspectResponse } from "./stream.mjs"
import { createRecords } from "./records.mjs"

const actions = { retry: "等待后重试原目标", rotate: "冷却，待尝试下一目标", pause: "已暂停当前目标", return: "返回错误" }

function errorResponse(message, status = 503) {
  return Response.json({ error: { message, type: "retryhub_error" } }, { status })
}

function holdResponse(response, controller, release, tracker) {
  if (!response.body) {
    release()
    return new Response(null, response)
  }
  const reader = response.body.getReader()
  const signal = controller.signal
  let bodyController
  let finished = false
  const finish = failure => {
    finished = true
    signal.removeEventListener("abort", abort)
    release(failure)
  }
  const abort = () => {
    bodyController.error(signal.reason)
    void reader.cancel(signal.reason).catch(() => {})
    finish()
  }
  signal.addEventListener("abort", abort, { once: true })
  return new Response(new ReadableStream({
    start(stream) { bodyController = stream },
    async pull(stream) {
      try {
        const chunk = await reader.read()
        if (finished) return
        if (!chunk.done) {
          tracker?.write(chunk.value)
          return stream.enqueue(chunk.value)
        }
        stream.close()
        finish(tracker?.end())
      } catch (error) {
        if (finished) return
        stream.error(error)
        finish({ status: 502, code: "stream_error", message: error.message })
      }
    },
    cancel(reason) { controller.abort(reason) },
  }, { highWaterMark: 0 }), response)
}

export function createPool(availableTargets, directory) {
  const keys = new Map()
  const last = new Map()
  const lastModel = new Map()
  const tasks = new Map()
  const records = createRecords(directory, tasks)
  const waiting = new Set()
  const responses = new Map()
  let enabled = true

  function state(id) {
    if (!keys.has(id)) keys.set(id, { id, active: 0, paused: false, until: 0, sharedUntil: 0, cooldownSource: "" })
    return keys.get(id)
  }

  function wake() {
    for (const resume of waiting) resume()
  }

  function wait(signal, delay) {
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer)
        waiting.delete(finish)
        signal.removeEventListener("abort", finish)
        resolve()
      }
      const timer = setTimeout(finish, Number.isFinite(delay) ? Math.max(0, Math.min(delay, 2147483647)) : 2147483647)
      waiting.add(finish)
      signal.addEventListener("abort", finish, { once: true })
    })
  }

  function select(providers, pinned, available, cursor) {
    let until = Infinity
    let busy = false
    let reason = ""
    const now = Date.now()
    for (const provider of providers) {
      const after = cursor.get(provider.id) ?? (provider.rotation === "round-robin" ? last.get(provider.id) : undefined)
      const start = provider.keys.findIndex(key => key.id === after) + 1
      const full = provider.keys.reduce((sum, key) => sum + state(key.id).active, 0) >= provider.concurrency
      for (let offset = 0; offset < provider.keys.length; offset++) {
        const key = provider.keys[(start + offset) % provider.keys.length]
        if (!key.enabled || (pinned && key.id !== pinned) || (available && !available.has(key.id))) continue
        const slot = state(key.id)
        if (slot.paused) continue
        if (slot.until > now) {
          if (slot.until < until) {
            until = slot.until
            reason = slot.cooldownSource
          }
          continue
        }
        if (full) {
          busy = true
          continue
        }
        slot.active++
        return { provider, key, slot }
      }
    }
    return { until, busy, reason }
  }

  async function run(config, route, payload, controller, send, context = {}) {
    const managedProviders = route.providers.filter(provider => provider.source === "magpie")
    const managed = managedProviders.length > 0
    const origin = responses.get(payload.previous_response_id)
    const testing = Boolean(context.test || context.gatewayTest)
    const secrets = config.providers.flatMap(provider => provider.keys.map(key => key.secret)).filter(Boolean)
    const task = {
      id: randomUUID(), model: detail(route.alias ?? payload.model), client: detail(context.client ?? "未知客户端"),
      userAgent: detail(context.userAgent), callerAgent: detail(context.callerAgent), via: detail(context.via),
      protocol: context.protocol ?? route.protocol, path: detail(context.path), provider: "", key: "", targetModel: "",
      attempts: 0, startedAt: Date.now(), until: 0, state: "排队", status: 0, code: "", error: "", type: "",
      rule: "", waitReason: "", trace: [], test: testing,
    }
    let attempt
    let held
    let lastTarget
    if (context.gatewayTest) context.gatewayTest.task = task
    if (!enabled || config.enabled === false) return reject("无限轮询重试助手已停用，请在管理页启用后重新发送。", 400)
    if (!route.providers.length) {
      return reject(context.mismatch, 400)
    }
    if (payload.previous_response_id) {
      const compatible = origin ? origin.alias === route.alias && route.providers.some(provider =>
        provider.keys.some(key => key.enabled && key.id === origin.keyId && (provider.source === "magpie"
          ? key.model === origin.targetModel : provider.modelMap[route.model].includes(origin.targetModel))))
        : !managed && route.providers.length === 1 && route.providers[0].keys.filter(key => key.enabled).length === 1 && route.providers[0].modelMap[route.model].length === 1
      if (!compatible) {
        return reject("未找到上一条响应对应的账号、Key 或模型，请发送完整上下文重新开始。", 400)
      }
    }
    tasks.set(task.id, { task, controller, route })
    const counts = new Map()
    const cursor = new Map()
    const modelCursor = new Map()
    const deadline = config.maxWait ? task.startedAt + config.maxWait * 1000 : Infinity
    const timeout = new AbortController()
    const signal = config.maxWait ? AbortSignal.any([controller.signal, timeout.signal]) : controller.signal
    let timer
    function expire() {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return timeout.abort()
      timer = setTimeout(expire, Math.min(remaining, 2147483647))
    }
    if (config.maxWait) expire()
    let pinned = context.keyId ?? origin?.keyId
    function release() {
      if (!held) return
      held.active--
      held = undefined
      wake()
    }
    function record(action, outcome, final = false) {
      const time = Date.now()
      const { usage, ...details } = attempt ?? {}
      const event = attempt ? {
        ...details, action, outcome, time, elapsed: time - attempt.startedAt, status: task.status, code: task.code,
        error: task.error, type: task.type, rule: task.rule, waitReason: task.waitReason,
      } : { time, action, error: task.error }
      records.record(task, event, final ? outcome : undefined, usage?.totals())
      attempt = undefined
    }
    function finish(action, outcome) {
      task.state = action
      record(action, outcome, true)
      release()
      tasks.delete(task.id)
    }
    function reject(reason, status = 503) {
      task.status = status
      task.error = detail(reason)
      finish("请求失败", "failed")
      return errorResponse(task.error, status)
    }
    function cancel() {
      task.status = 499
      task.error = testing ? "测试已停止。" : "请求已停止。"
      finish("已停止", "cancelled")
    }
    function detail(value) {
      const text = secrets.reduce((message, secret) => message.replaceAll(secret, "[已隐藏]"), String(value ?? ""))
      return text.replace(/X-Magpie-Account: .*? rests until /g, "Magpie 指定账号冷却至 ").slice(0, 2000)
    }
    try {
      for (;;) {
        signal.throwIfAborted()
        const available = managed ? new Set(route.providers.filter(provider => provider.source !== "magpie").flatMap(provider => provider.keys.map(key => key.id))) : undefined
        for (const provider of managedProviders) {
          const accounts = await availableTargets(provider, signal).catch(() => null)
          signal.throwIfAborted()
          if (accounts === null) {
            return reject("无法读取本机 Magpie 账号，请检查网关状态。")
          }
          for (const key of provider.keys) state(key.id).unavailable = !accounts.has(key.id)
          for (const keyId of accounts) available.add(keyId)
        }
        signal.throwIfAborted()
        const choice = select(route.providers, pinned, available, cursor)
        if (!choice.key) {
          if (testing) {
            task.error = choice.reason || (choice.busy ? "目标正在使用，未发送测试。" : "目标已暂停、停用或不可用，未发送测试。")
            task.until = Number.isFinite(choice.until) ? choice.until : 0
            finish("测试未发送", "failed")
            return context.test ? Response.json({ ...task, ok: false }) : errorResponse(task.error, 400)
          }
          if (!choice.busy && !Number.isFinite(choice.until)) {
            return reject("没有可用的账号或 Key，请检查启用状态、模型和暂停状态。")
          }
          task.state = choice.busy ? "并发排队" : "冷却等待"
          task.until = Number.isFinite(choice.until) ? choice.until : 0
          task.waitReason = choice.busy ? "达到提供商并发上限" : choice.reason
          const startedAt = Date.now()
          await wait(signal, choice.until - startedAt)
          const time = Date.now()
          records.record(task, { time, action: task.state, elapsed: time - startedAt, waitReason: task.waitReason })
          continue
        }
        const { provider, key } = choice
        held = choice.slot
        const models = provider.source === "magpie" ? [key.model] : provider.modelMap[route.model]
        const modelId = `${provider.id}:${route.model}`
        const after = modelCursor.get(provider.id) ?? (provider.rotation === "round-robin" ? lastModel.get(modelId) : undefined)
        const targetModel = context.targetModel ?? origin?.targetModel ?? (pinned && lastTarget ? lastTarget : models[(models.indexOf(after) + 1) % models.length])
        if (!testing) {
          last.set(provider.id, key.id)
          lastModel.set(modelId, targetModel)
        }
        const switched = task.keyId && (task.keyId !== key.id || lastTarget !== targetModel)
        lastTarget = targetModel
        if (!task.keyId || switched) {
          task.trace.push(detail(`${provider.name} / ${key.label} / ${targetModel}`))
          if (task.trace.length > 20) task.trace.shift()
        }
        Object.assign(task, {
          provider: detail(provider.name), key: detail(key.label), keyId: key.id, targetModel: detail(targetModel),
          attempts: task.attempts + 1, state: "请求中", until: 0, waitReason: "", status: 0, code: "", type: "", error: "", rule: "",
        })
        const managedName = provider.source === "magpie" ? task.targetModel.split("/")[0] : ""
        attempt = {
          usage: createUsage(), startedAt: Date.now(), number: task.attempts, providerId: managedName ? `magpie:${managedName}` : provider.id,
          provider: managedName || task.provider, key: task.key, targetModel: task.targetModel, switched: Boolean(switched),
        }
        let responseId
        const inspected = await send(provider, key, signal, targetModel).then(response => inspectResponse(response, signal, id => {
          responseId = id
        }, testing, attempt.usage)).catch(error => {
          signal.throwIfAborted()
          return { response: errorResponse("上游网络连接失败。", 502), failure: { status: 0, code: "network", type: "", message: error.message, retryAfterMs: 0 } }
        })
        signal.throwIfAborted()
        const { response, failure } = inspected
        task.status = failure?.status ?? response.status
        task.code = detail(failure?.code)
        task.type = detail(failure?.type)
        task.error = failure?.rawBody ? `上游返回非结构化错误（HTTP ${task.status}）。` : detail(failure?.message)
        if (context.test || (context.gatewayTest && failure)) {
          finish(failure ? "测试失败" : "测试成功", failure ? "failed" : "success")
          await response.body?.cancel()
          return context.test ? Response.json({ ...task, ok: !failure }) : errorResponse(task.error, 400)
        }
        if (!failure) {
          task.state = "接收中"
          return holdResponse(response, controller, problem => {
            if (controller.signal.aborted) return cancel()
            if (problem) {
              task.status = problem.status
              task.code = detail(problem.code)
              task.type = detail(problem.type)
              task.error = detail(problem.message || "上游响应未完成。")
              return finish("响应中断", "failed")
            }
            if (responseId && !testing) {
              responses.set(responseId, { keyId: key.id, targetModel, alias: route.alias })
              if (responses.size > 4096) responses.delete(responses.keys().next().value)
            }
            finish("响应完成", "success")
          }, inspected.tracker)
        }
        if (failure.code === "empty_response") {
          finish("上游响应为空", "failed")
          await response.body?.cancel()
          return errorResponse(task.error, 502)
        }
        const rules = provider.rules ?? config.rules
        const retryInterval = provider.retryInterval || config.retryInterval
        const first = decide(rules, failure, 1, retryInterval)
        const counter = `${provider.id}:${first.ruleId}`
        const count = (counts.get(counter) ?? 0) + 1
        counts.set(counter, count)
        const decision = count === 1 ? first : decide(rules, failure, count, retryInterval)
        task.rule = detail(decision.ruleId || "未命中规则")
        if (decision.action === "pause") {
          held.paused = true
          if (failure.scope !== "account" && key.group && decision.ruleId.startsWith("quota-")) {
            for (const peer of provider.keys) if (peer.group === key.group) state(peer.id).paused = true
          }
        }
        const delay = failure.status === 429 ? Math.max(failure.retryAfterMs, decision.delayMs) : decision.delayMs
        if (delay > 0) {
          const until = Date.now() + delay
          const source = failure.retryAfterMs >= decision.delayMs && failure.retryAfterMs > 0 ? failure.cooldownSource : `规则 ${decision.ruleId}（${Math.ceil(delay / 1000)} 秒）`
          task.waitReason = detail(`${source} · ${failure.scope === "account" || !key.group ? "当前目标" : `额度组 ${key.group}`}`)
          task.until = until
          for (const peer of provider.keys) {
            if (peer.id !== key.id && (failure.scope === "account" || !key.group || peer.group !== key.group)) continue
            const slot = state(peer.id)
            if (until >= slot.until) {
              slot.until = until
              slot.cooldownSource = task.waitReason
            }
            if (failure.scope !== "account" && key.group && until >= slot.sharedUntil) {
              slot.sharedUntil = until
              slot.sharedSource = task.waitReason
            }
          }
        }
        pinned = decision.action === "retry" ? key.id : origin?.keyId
        if (decision.action === "rotate" || decision.action === "pause") {
          cursor.set(provider.id, key.id)
          modelCursor.set(provider.id, targetModel)
        }
        const exhausted = config.maxRetries && task.attempts > config.maxRetries
        const unavailable = decision.action === "pause" && (pinned || !route.providers.some(item => item.keys.some(peer => peer.enabled && !state(peer.id).paused && !state(peer.id).unavailable)))
        const action = exhausted ? "达到重试上限" : actions[decision.action]
        if (exhausted || unavailable || decision.action === "return") {
          if (!response.ok) return holdResponse(response, controller, () => controller.signal.aborted ? cancel() : finish(action, "failed"))
          finish(action, "failed")
          await response.body?.cancel()
          return errorResponse(task.error, failure.status)
        }
        record(action, "failed")
        release()
        await response.body?.cancel()
      }
    } catch (error) {
      if (timeout.signal.aborted) {
        task.status = 504
        task.error = context.test ? "单目标测试超过 15 秒，已停止；没有重试。" : "已达到最长等待时间。"
        finish("等待超时", "failed")
        if (context.test) return Response.json({ ...task, ok: false })
        return errorResponse(task.error, task.status)
      }
      if (signal.aborted) {
        cancel()
        if (context.test) return Response.json({ ...task, ok: false })
        return errorResponse(task.error, task.status)
      }
      task.error = detail(error.message)
      finish("请求异常", "failed")
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    run, records,
    status(config, withHistory = true) {
      return {
        enabled: config.enabled, revision: config.revision, records: records.status(),
        keys: config.providers.flatMap(provider => provider.keys.map(key => state(key.id))), active: Array.from(tasks.values(), entry => entry.task),
        ...(withHistory && { history: records.history(1, "all").items }),
      }
    },
    stop(id) {
      tasks.get(id)?.controller.abort()
    },
    resume(id) {
      if (!keys.has(id)) throw new Error("账号或 Key 不存在")
      state(id).paused = false
      wake()
    },
    configure(config, previous) {
      enabled = config.enabled !== false
      if (!enabled) for (const { controller } of tasks.values()) controller.abort(new Error("助手已停用。"))
      if (!previous) return
      const changed = new Set()
      const removed = new Set()
      for (const provider of previous.providers) {
        const next = config.providers.find(item => item.id === provider.id)
        if (isDeepStrictEqual(next, provider)) continue
        changed.add(provider.id)
        for (const model of Object.keys(provider.modelMap ?? {})) lastModel.delete(`${provider.id}:${model}`)
        if (!next) last.delete(provider.id)
        for (const key of provider.keys) {
          const replacement = next?.keys.find(item => item.id === key.id)
          if (replacement && replacement.secret === key.secret && next.baseUrl === provider.baseUrl && replacement.pin === key.pin && replacement.model === key.model) continue
          removed.add(key.id)
          keys.delete(key.id)
        }
        if (!next) continue
        const cooldowns = new Map()
        for (const key of next.keys) {
          if (!key.group) continue
          const slot = state(key.id)
          if (slot.sharedUntil > (cooldowns.get(key.group)?.until ?? 0)) cooldowns.set(key.group, { until: slot.sharedUntil, source: slot.sharedSource })
        }
        for (const key of next.keys) {
          const cooldown = cooldowns.get(key.group)
          if (!cooldown) continue
          const slot = state(key.id)
          slot.sharedUntil = cooldown.until
          slot.sharedSource = cooldown.source
          if (cooldown.until < slot.until) continue
          slot.until = cooldown.until
          slot.cooldownSource = cooldown.source
        }
      }
      for (const [id, origin] of responses) if (removed.has(origin.keyId)) responses.delete(id)
      for (const { controller, task, route } of tasks.values()) {
        if (task.state !== "接收中" && route.providers.some(provider => changed.has(provider.id))) controller.abort()
      }
    },
  }
}
