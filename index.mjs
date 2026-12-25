import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { createPool } from "./pool.mjs"
import { defaultInterval, defaultRules, upgradeRules } from "./retry.mjs"
import { modelMappings, reportedThinking, serve } from "./server.mjs"

const baseURL = "https://retryhub.invalid/v1"
const protocols = {
  responses: { npm: "@ai-sdk/openai", path: "/responses" },
  chat: { npm: "@ai-sdk/openai-compatible", path: "/chat/completions" },
  messages: { npm: "@ai-sdk/anthropic", path: "/messages" },
  gemini: { npm: "@ai-sdk/google" },
}
const placeholder = "retryhub-local"
const empty = { revision: "new", enabled: true, providers: [], rules: defaultRules, retryInterval: defaultInterval, maxWait: 0, maxRetries: 0 }
const encoder = new TextEncoder()
const addr = process.env.MAGPIE_ADDR
const gateway = `http://${addr}/v1`

function localGateway() {
  if (!/^(?:127(?:\.\d{1,3}){3}|localhost|\[::1\]):\d+$/i.test(addr)) throw new Error("未找到本机 Magpie 网关地址。")
  return gateway
}

async function accounts(models, signal) {
  const response = await fetch(`${localGateway()}/magpie/accounts?models=${models}`, { signal, redirect: "error" })
  if (!response.ok) throw new Error(`无法读取 Magpie 账号（HTTP ${response.status}）。`)
  const { data } = await response.json()
  return data.filter(account => account.on && !/^retryhub(?:-plugin)?$/i.test(account.provider) && account.models?.length)
}

async function catalog() {
  const available = await accounts("full", AbortSignal.timeout(15000))
  return available.map(account => ({
    provider: account.provider, pin: account.pin,
    label: `${account.providerName || account.provider} · ${account.label}`,
    models: account.models.filter(model => model.id.startsWith(`${account.provider}/`)).map(model => ({
      id: model.id, ...reportedThinking(model),
      image: model.modalities?.input?.includes("image") ?? false,
      context: model.context_window, output: model.max_output_tokens,
    })),
  })).filter(account => account.models.length)
}

async function availableTargets(provider, signal) {
  const available = await accounts("1", signal)
  const byPin = new Map(available.map(account => [account.pin, account]))
  return new Set(provider.keys.filter(key => {
    const account = byPin.get(key.pin)
    return account?.models.some(model => `${account.provider}/${model}` === key.model)
  }).map(key => key.id))
}

function knownEfforts(id) {
  const model = id.split("/").at(-1).toLowerCase()
  if (/^deepseek-(?:v4(?:\.\d+)?-(?:flash|pro)|flash)(?:-|$)/.test(model)) return ["low", "high", "max"]
  if (/^glm-5[.-][34](?:-|$)/.test(model)) return ["low", "high", "max"]
  if (/^glm-5[.-]2(?:-|$)/.test(model)) return ["high", "max"]
  if (/^gpt-6\b/.test(model)) return ["low", "medium", "high", "xhigh", "max"]
  if (/^gpt-5\b/.test(model)) return ["low", "medium", "high", "xhigh"]
  if (/^(?:o[134]|claude-opus-4[.-]5)(?:-|$)/.test(model)) return ["low", "medium", "high"]
  if (/^claude-(?:opus|sonnet)-4[.-]6\b/.test(model)) return ["low", "medium", "high", "max"]
  if (/^claude-(?:opus-4[.-][78]|(?:opus|sonnet|haiku|fable)-5)\b/.test(model)) return ["low", "medium", "high", "xhigh", "max"]
  if (/^gemini-3(?:\.[156])?-flash\b/.test(model)) return ["minimal", "low", "medium", "high"]
  if (/^gemini-3(?:\.\d+)?-(?:pro|flash)\b/.test(model)) return ["low", "medium", "high"]
  if (/^(?:deepseek-reasoner|glm-5(?:\.1)?|gemini-2\.5|claude-(?:sonnet|opus|haiku)-4)\b/.test(model)) return []
}

function routeThinking(route) {
  const targets = route.providers.flatMap(provider => {
    if (provider.source === "magpie") return provider.keys.filter(key => key.enabled).map(key => key.info)
    return provider.modelMap[route.model].map(model => {
      const override = provider.effortOverrides?.[`${route.model}/${model}`]
      if (override) return { reasoning: override.length > 0, efforts: override }
      const info = provider.modelInfo?.[model]
      if (info?.reasoning === false || info?.efforts.length) return info
      const efforts = knownEfforts(model)
      return { reasoning: info?.reasoning === true || efforts !== undefined, efforts: efforts ?? [] }
    })
  })
  if (!targets.every(info => info.reasoning)) return { reasoning: false, efforts: [] }
  const efforts = targets[0].efforts.filter(level => targets.every(info => info.efforts.includes(level)))
  return { reasoning: targets.length === 1 || efforts.length > 0, efforts }
}

function routesFor(config) {
  const routes = new Map()
  const groups = new Map()
  const reserved = new Set(config.providers.flatMap(provider => provider.models))
  const ordered = config.providers.toSorted((left, right) => Number(left.source === "magpie") - Number(right.source === "magpie"))
  for (const provider of ordered) {
    for (const model of provider.models) {
      const group = JSON.stringify([provider.pool || null, provider.pool ? null : provider.id, model])
      if (!groups.has(group)) {
        let alias = model
        if (routes.has(model)) {
          alias = `${model}--${provider.id}`
          while (reserved.has(alias) || routes.has(alias)) alias += "-"
        }
        const route = { alias, model, name: provider.pool || provider.name, providers: [] }
        routes.set(alias, route)
        groups.set(group, route)
      }
      if (provider.enabled && provider.keys.some(key => key.enabled)) groups.get(group).providers.push(provider)
    }
  }
  for (const [alias, route] of routes) {
    if (!route.providers.length) {
      routes.delete(alias)
      continue
    }
    route.providers.sort((left, right) => left.priority - right.priority)
    const supported = new Set(route.providers.filter(provider => provider.source !== "magpie").map(provider => provider.protocol))
    if (route.providers.some(provider => provider.source === "magpie")) {
      for (const protocol of Object.keys(protocols)) supported.add(protocol)
    }
    route.protocols = [...supported]
    route.protocol = route.protocols[0]
    route.thinking = routeThinking(route)
  }
  return routes
}

function modelEntry(route) {
  const provider = route.providers[0]
  const targets = provider.source === "magpie" ? provider.keys.filter(key => key.enabled).map(key => key.info) : []
  const { reasoning, efforts } = route.thinking
  return {
    id: route.alias, name: `${route.alias} · ${route.name}`,
    api: { id: route.alias, url: baseURL, npm: protocols[route.protocol].npm },
    also: route.protocols.slice(1).map(protocol => protocols[protocol].npm),
    capabilities: { reasoning, toolcall: true, temperature: !reasoning, input: { text: true, ...(targets.length && { image: targets.every(info => info.image) }) }, output: { text: true } },
    ...(targets.length && { limit: {
      context: Math.min(...targets.map(info => info.context ?? 0)), output: Math.min(...targets.map(info => info.output ?? 0)),
    } }),
    variants: Object.fromEntries(efforts.map(effort => [effort, { reasoningEffort: effort }])),
    reasoning, tool_call: true,
  }
}

async function withHeartbeat(pending, controller, protocol) {
  let timer
  const delay = new Promise(resolve => { timer = setTimeout(resolve, 12000) })
  const response = await Promise.race([pending, delay]).finally(() => clearTimeout(timer))
  if (response) return response
  const signal = controller.signal
  const ping = encoder.encode(["chat", "gemini"].includes(protocol) ? ": ping\n\n" : 'event: ping\ndata: {"type":"ping"}\n\n')
  let reader
  const body = new ReadableStream({
    async start(stream) {
      const heartbeat = setInterval(() => stream.enqueue(ping), 12000)
      stream.enqueue(ping)
      try {
        const result = await pending
        if (result.ok && result.headers.get("content-type")?.includes("text/event-stream")) {
          signal.throwIfAborted()
          reader = result.body.getReader()
          return
        }
        const data = await result.json().catch(() => null)
        const error = data?.error ?? { type: "api_error", code: "retryhub_error", message: `上游未返回预期的事件流（HTTP ${result.status}）。` }
        const frame = { type: "error", error: { ...error, status: result.status } }
        if (protocol === "responses") Object.assign(frame, { code: error.code, message: error.message })
        stream.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify(frame)}\n\n`))
        stream.close()
      } catch (error) {
        stream.error(error)
      } finally {
        clearInterval(heartbeat)
      }
    },
    async pull(stream) {
      const chunk = await reader.read()
      if (chunk.done) return stream.close()
      stream.enqueue(chunk.value)
    },
    cancel(reason) { controller.abort(reason) },
  })
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
}

export const RetryHubPlugin = async (input, options = {}) => {
  const pool = createPool(availableTargets, input.directory)
  let config
  let routes = new Map()
  let getStored
  let listed = "[]"
  const gatewayTests = new Map()

  function routeSignature() {
    return JSON.stringify(Array.from(routes, ([alias, route]) => [alias, route.protocols, route.thinking]))
  }

  function routing() {
    return { needsRefresh: listed !== routeSignature(), aliases: [...routes.keys()] }
  }

  function install(next) {
    if (next.revision === config?.revision) return config
    const legacy = next.retryInterval === undefined
    const updated = {
      ...next, enabled: next.enabled ?? true, retryInterval: next.retryInterval ?? defaultInterval,
      rules: legacy ? upgradeRules(next.rules) : next.rules,
      providers: next.providers.map(provider => ({
        ...provider, protocol: provider.source === "magpie" ? "auto" : provider.protocol,
        ...(provider.source !== "magpie" && { modelMap: modelMappings(provider) }),
        retryInterval: provider.retryInterval ?? 0,
        ...(legacy && provider.rules && { rules: upgradeRules(provider.rules) }),
      })),
    }
    pool.configure(updated, config)
    config = updated
    routes = routesFor(config)
    return config
  }

  async function read() {
    if (getStored) install((await getStored())?.metadata?.config ?? empty)
    return config
  }

  async function save(next) {
    await input.client.auth.set({ path: { id: "retryhub" }, body: { type: "api", key: placeholder, metadata: { config: next } } })
    install(next)
  }

  function send(provider, key, payload, protocol, targetModel, headers, signal, effort) {
    const upstream = new Headers({ "content-type": "application/json" })
    for (const field of ["accept", "user-agent", "openai-beta", "anthropic-beta", "anthropic-version", "idempotency-key"]) {
      if (headers.has(field)) upstream.set(field, headers.get(field))
    }
    const managed = provider.source === "magpie"
    if (protocol === "messages" && !upstream.has("anthropic-version")) upstream.set("anthropic-version", "2023-06-01")
    if (managed) {
      upstream.set("X-Magpie-Account", key.pin.split("/").map(encodeURIComponent).join("/"))
      upstream.set("X-Magpie-Wait", "1")
    }
    if (!managed && protocol === "messages") upstream.set("x-api-key", key.secret)
    if (!managed && protocol === "gemini") upstream.set("x-goog-api-key", key.secret)
    if (!managed && !["messages", "gemini"].includes(protocol)) upstream.set("authorization", `Bearer ${key.secret}`)
    const { model: alias, stream, ...content } = payload
    const body = protocol === "gemini" ? content : { ...payload, model: targetModel }
    if (effort && protocol === "messages" && body.thinking?.type !== "disabled") {
      body.output_config = { effort, ...body.output_config }
      if (/(?:^|\/)(?:claude-(?:opus|sonnet|haiku|fable|mythos)-(?:4[.-][6-9]|[5-9])|glm-5[.-][23])\b/i.test(targetModel)) {
        const { budget_tokens, ...thinking } = body.thinking ?? {}
        body.thinking = { ...thinking, type: "adaptive" }
      }
    }
    if (effort && protocol === "gemini") {
      const { thinkingBudget, ...thinking } = body.generationConfig?.thinkingConfig ?? {}
      if (thinkingBudget !== 0 && !thinking.thinkingLevel) {
        body.generationConfig = { ...body.generationConfig, thinkingConfig: { ...thinking, thinkingLevel: effort.toUpperCase() } }
      }
    }
    const geminiPath = `/models/${targetModel.split("/").map(encodeURIComponent).join("/")}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`
    const url = protocol === "gemini" ? (managed ? `http://${addr}/v1beta` : provider.baseUrl) + geminiPath : (managed ? gateway : provider.baseUrl) + protocols[protocol].path
    return fetch(url, {
      method: "POST", headers: upstream, signal, redirect: "manual",
      body: JSON.stringify(body),
    })
  }

  async function probeGateway(alias, signal) {
    if (!routes.has(alias)) throw new Error("请选择已启用的调用名称。")
    const url = `${localGateway()}/chat/completions`
    const agent = `retryhubcheck${randomUUID().replaceAll("-", "")}`
    const check = { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) }
    gatewayTests.set(agent, check)
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "error", signal: check.signal,
        headers: { "content-type": "application/json", "user-agent": `${agent}/1.0`, "X-Magpie-Wait": "1" },
        body: JSON.stringify({ model: `retryhub/${alias}`, messages: [{ role: "user", content: "Reply OK." }], max_tokens: 32, stream: false }),
      })
      const result = await response.json().catch(() => null)
      const task = check.task
      if (!task) return { ok: false, attempts: 0, status: response.status, error: "请求未到达助手。请在 Magpie 获取模型并确认已开放该模型。" }
      if (task.error) return { ok: false, ...task }
      const ok = response.ok && Boolean(result?.choices?.[0]?.message?.content?.trim())
      return { ...task, status: response.status, ok, error: ok ? "" : "网关未返回可见文本，请检查上游输出和模型设置。" }
    } catch {
      return { ok: false, attempts: check.task?.attempts ?? 0, error: check.signal.aborted ? "网关测试已停止或超过 15 秒。" : "无法连接本机 Magpie 网关。" }
    } finally {
      gatewayTests.delete(agent)
    }
  }

  async function probe(data, signal) {
    const current = await read()
    if (!current.enabled) return { ok: false, attempts: 0, error: "助手已停用，未发送测试。" }
    if (data.gateway) return probeGateway(data.alias, signal)
    const provider = current.providers.find(item => item.id === data.providerId)
    const key = provider?.keys.find(item => item.id === data.keyId)
    if (!key) throw new Error("测试目标不存在，请刷新配置。")
    if (!provider.enabled || !key.enabled) return { ok: false, attempts: 0, error: "目标未启用，未发送测试。" }
    const protocol = provider.source === "magpie" ? "responses" : provider.protocol
    const alias = data.alias ?? provider.models[0]
    if (!provider.models.includes(alias)) throw new Error("测试模型不存在，请刷新配置。")
    const models = provider.source === "magpie" ? [key.model] : provider.modelMap[alias]
    const model = data.targetModel ?? models[0]
    if (!models.includes(model)) throw new Error("上游模型不在选定的映射中。")
    const payloads = {
      responses: { model, input: "Reply OK.", max_output_tokens: 32 },
      chat: { model, messages: [{ role: "user", content: "Reply OK." }], max_tokens: 32 },
      messages: { model, messages: [{ role: "user", content: "Reply OK." }], max_tokens: 32 },
      gemini: { contents: [{ role: "user", parts: [{ text: "Reply OK." }] }], generationConfig: { maxOutputTokens: 32 } },
    }
    const controller = new AbortController()
    signal.addEventListener("abort", () => controller.abort(), { once: true })
    const result = await pool.run({ ...current, maxWait: 15 }, { alias, model: alias, protocol, providers: [provider] }, payloads[protocol], controller,
      (target, selected, requestSignal, targetModel) => send(target, selected, payloads[protocol], protocol, targetModel, new Headers(), requestSignal),
      { test: true, keyId: key.id, targetModel: model, client: "管理页单次测试", protocol, path: protocol === "gemini" ? "/models/{model}:generateContent" : protocols[protocol].path })
    const value = await result.json()
    return result.ok ? value : { ok: false, attempts: 0, error: value.error.message }
  }

  if (input.magpie) serve(Number(options.port ?? 3478), read, save, pool, catalog, probe, routing)

  async function dispatch(target, init = {}) {
    const url = new URL(target instanceof Request ? target.url : target, baseURL + "/")
    const source = init.body ?? (target instanceof Request ? await target.text() : undefined)
    if (!source) return Response.json({ error: { message: "仅支持模型推理请求。" } }, { status: 400 })
    const payload = JSON.parse(typeof source === "string" ? source : new TextDecoder().decode(source))
    const current = await read()
    const gemini = url.pathname.match(/\/models\/(.+):(generateContent|streamGenerateContent)$/)
    const protocol = gemini ? "gemini" : Object.keys(protocols).find(name => protocols[name].path && url.pathname.replace(/\/+$/, "").endsWith(protocols[name].path))
    const alias = gemini ? decodeURIComponent(gemini[1]) : payload.model
    const route = routes.get(alias)
    if (gemini) payload.stream = gemini[2] === "streamGenerateContent"
    const headers = new Headers(init.headers ?? (target instanceof Request ? target.headers : undefined))
    const requested = headers.get("X-Magpie-Effort")
    const effort = requested !== "none" && route?.thinking.efforts.includes(requested) ? requested : undefined
    const controller = new AbortController()
    function caller(value) {
      try {
        return decodeURIComponent(value ?? "")
      } catch {
        return value
      }
    }
    const callerAgent = caller(headers.get("X-Magpie-Caller-Agent"))
    const callerName = caller(headers.get("X-Magpie-Caller-Name"))
    const userAgent = headers.get("user-agent") ?? ""
    const agent = callerAgent.toLowerCase().split("/")[0]
    const gatewayTest = gatewayTests.get(agent)
    if (/^retryhubcheck[0-9a-f]{32}$/.test(agent) && (!gatewayTest || gatewayTest.task)) {
      return Response.json({ error: { message: "网关测试已结束，不重复发送。" } }, { status: 400 })
    }
    for (const signal of [init.signal ?? (target instanceof Request ? target.signal : undefined), gatewayTest?.signal]) {
      signal?.throwIfAborted()
      signal?.addEventListener("abort", () => controller.abort(signal.reason), { once: true })
    }
    const client = callerName || callerAgent || (userAgent && !/^magpie(?:[\/\s]|$)/i.test(userAgent) ? userAgent : "未知客户端")
    const providers = route?.protocols.includes(protocol) ? route.providers.filter(provider => provider.source === "magpie" || provider.protocol === protocol) : []
    const mismatch = providers.length ? "" : `${route ? `收到 ${protocol ?? "未知接口"}，此模型支持 ${route.protocols.join("、")}` : "调用名称不存在或未启用"}。请在 Magpie 提供商中为无限轮询重试助手重新获取模型。`
    const compatibleRoute = { ...route, alias, providers }
    const pending = pool.run(gatewayTest ? { ...current, maxWait: 0 } : current, compatibleRoute, payload, controller,
      (provider, key, requestSignal, targetModel) => send(provider, key, payload, protocol, targetModel, headers, requestSignal, effort),
      { gatewayTest, mismatch, client: gatewayTest ? "管理页网关测试" : client, userAgent, callerAgent, via: headers.get("X-Magpie-Caller-Via")?.split(",").map(caller).join(" → ") ?? "", protocol, path: url.pathname })
    const response = await (payload.stream ? withHeartbeat(pending, controller, protocol) : pending)
    if (!response.ok) response.headers.set("X-Magpie-Provider", "retryhub")
    return response
  }

  return {
    async config(settings) {
      settings.provider ??= {}
      settings.provider.retryhub = { name: "无限轮询重试助手", npm: protocols.responses.npm, api: baseURL, models: {} }
    },
    auth: {
      provider: "retryhub",
      single: true,
      icon: `data:image/svg+xml;base64,${readFileSync(new URL("./web/icon.svg", import.meta.url)).toString("base64")}`,
      methods: [{
        type: "api", keyless: true, label: "启用无限轮询重试助手（在插件页设置轮询组或 Key）",
        async authorize() {
          const current = await read()
          if (!current) return { type: "failed", error: "请先刷新 Magpie 提供商列表。" }
          return { type: "success", key: placeholder, metadata: { config: current } }
        },
      }],
      async loader(getAuth) {
        getStored = getAuth
        await read()
        return { apiKey: placeholder, baseURL, fetch: dispatch }
      },
      async usage(getAuth) {
        getStored = getAuth
        const current = await read()
        const providers = current.providers.filter(provider => provider.enabled)
        const keys = providers.flatMap(provider => provider.keys).filter(key => key.enabled)
        return { plan: `${current.enabled ? "已启用" : "已停用"} · ${providers.length} 组 · ${keys.length} 个账号或 Key` }
      },
    },
    provider: {
      id: "retryhub",
      async models(provider, { auth }) {
        install(auth?.metadata?.config ?? empty)
        listed = routeSignature()
        return Object.fromEntries(Array.from(routes, ([alias, route]) => [alias, modelEntry(route)]))
      },
    },
  }
}
