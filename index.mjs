import { readFileSync } from "node:fs"
import { createPool } from "./pool.mjs"
import { defaultInterval, defaultRules, upgradeRules } from "./retry.mjs"
import { serve } from "./server.mjs"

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

async function accounts(models, signal) {
  if (!/^(?:127(?:\.\d{1,3}){3}|localhost|\[::1\]):\d+$/i.test(addr)) throw new Error("未找到本机 Magpie 网关地址。")
  const response = await fetch(`${gateway}/magpie/accounts?models=${models}`, { signal, redirect: "error" })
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
      id: model.id, reasoning: model.reasoning, efforts: model.reasoning_levels ?? [],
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

function routesFor(config) {
  const routes = new Map()
  const groups = new Map()
  const reserved = new Set(config.providers.flatMap(provider => provider.models))
  function add(provider, model, protocol) {
    const group = JSON.stringify([provider.pool || null, provider.pool ? null : provider.id, model])
    if (!groups.has(group)) {
      let alias = model
      if (routes.has(model)) {
        alias = `${model}--${provider.id}`
        while (reserved.has(alias) || routes.has(alias)) alias += "-"
      }
      const route = { alias, model, protocol, name: provider.pool || provider.name, providers: [], protocols: new Set([protocol]) }
      routes.set(alias, route)
      groups.set(group, route)
    }
    const route = groups.get(group)
    route.protocols.add(protocol)
    if (route.protocols.size > 1) route.protocol = "auto"
    if (provider.enabled && provider.keys.some(key => key.enabled) && !route.providers.includes(provider)) route.providers.push(provider)
    return route
  }
  for (const provider of config.providers.filter(item => item.source !== "magpie")) {
    for (const model of provider.models) {
      add(provider, model, provider.protocol)
      if (!provider.pool) continue
      for (const managed of config.providers.filter(item => item.source === "magpie" && item.pool === provider.pool && item.models.includes(model))) add(managed, model, provider.protocol)
    }
  }
  for (const provider of config.providers.filter(item => item.source === "magpie")) {
    for (const model of provider.models) {
      if (provider.pool && config.providers.some(item => item.source !== "magpie" && item.pool === provider.pool && item.protocol !== "auto" && item.models.includes(model))) continue
      add(provider, model, provider.protocol)
    }
  }
  for (const [alias, route] of routes) {
    if (!route.providers.length) routes.delete(alias)
    route.providers.sort((left, right) => left.priority - right.priority)
  }
  return routes
}

function modelEntry(route) {
  const provider = route.providers[0]
  const targets = provider.source === "magpie" ? provider.keys.filter(key => key.enabled).map(key => key.info) : []
  const actualModel = provider.source === "magpie" ? route.model : provider.modelMap?.[route.model] ?? route.model
  const reasoning = targets.length ? targets.every(info => info.reasoning) : /^(?:gpt-5|o[134](?:-|$)|claude-(?:sonnet|opus|haiku)-4|deepseek-reasoner)/i.test(actualModel)
  const manualEfforts = reasoning && route.protocol !== "messages" ? ["low", "medium", "high", "xhigh"] : []
  const efforts = targets.length ? targets[0].efforts.filter(level => targets.every(info => info.efforts.includes(level))) : manualEfforts
  return {
    id: route.alias, name: `${route.alias} · ${route.name}`,
    api: { id: route.alias, url: baseURL, npm: protocols[route.protocol === "auto" ? "responses" : route.protocol].npm },
    ...(route.protocol === "auto" && { also: [protocols.chat.npm, protocols.messages.npm, protocols.gemini.npm] }),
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
  const pool = createPool(availableTargets)
  let config
  let routes = new Map()
  let getStored

  function install(next) {
    if (next.revision === config?.revision) return config
    const legacy = next.retryInterval === undefined
    const updated = {
      ...next, enabled: next.enabled ?? true, retryInterval: next.retryInterval ?? defaultInterval,
      rules: legacy ? upgradeRules(next.rules) : next.rules,
      providers: next.providers.map(provider => ({
        ...provider, protocol: provider.source === "magpie" ? "auto" : provider.protocol,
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

  function send(provider, key, payload, protocol, model, headers, signal) {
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
    const targetModel = managed ? key.model : model
    const { model: alias, stream, ...content } = payload
    const geminiPath = `/models/${targetModel.split("/").map(encodeURIComponent).join("/")}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`
    const url = protocol === "gemini" ? (managed ? `http://${addr}/v1beta` : provider.baseUrl) + geminiPath : (managed ? gateway : provider.baseUrl) + protocols[protocol].path
    return fetch(url, {
      method: "POST", headers: upstream, signal, redirect: "manual",
      body: JSON.stringify(protocol === "gemini" ? content : { ...payload, model: targetModel }),
    })
  }

  async function probe(data) {
    const current = await read()
    const provider = current.providers.find(item => item.id === data.providerId)
    const key = provider?.keys.find(item => item.id === data.keyId)
    if (!key) throw new Error("测试目标不存在，请刷新配置。")
    if (!provider.enabled || !key.enabled) return { ok: false, attempts: 0, error: "目标未启用，未发送测试。" }
    const protocol = provider.source === "magpie" ? "responses" : provider.protocol
    const alias = provider.models[0]
    const model = provider.source === "magpie" ? alias : provider.modelMap?.[alias] ?? alias
    const payloads = {
      responses: { model, input: "Reply OK.", max_output_tokens: 32 },
      chat: { model, messages: [{ role: "user", content: "Reply OK." }], max_tokens: 32 },
      messages: { model, messages: [{ role: "user", content: "Reply OK." }], max_tokens: 32 },
      gemini: { contents: [{ role: "user", parts: [{ text: "Reply OK." }] }], generationConfig: { maxOutputTokens: 32 } },
    }
    const result = await pool.run({ ...current, maxWait: 15 }, { alias, model, protocol, providers: [provider] }, payloads[protocol], new AbortController(),
      (target, selected, signal) => send(target, selected, payloads[protocol], protocol, model, new Headers(), signal),
      { test: true, keyId: key.id, client: "管理页单次测试", protocol, path: protocol === "gemini" ? "/models/{model}:generateContent" : protocols[protocol].path })
    const value = await result.json()
    return result.ok ? value : { ok: false, attempts: 0, error: value.error.message }
  }

  if (input.magpie) serve(Number(options.port ?? 3478), read, save, pool, catalog, probe)

  async function dispatch(target, init = {}) {
    const url = new URL(target instanceof Request ? target.url : target, baseURL + "/")
    const source = init.body ?? (target instanceof Request ? await target.text() : undefined)
    if (!source) return Response.json({ error: { message: "仅支持模型推理请求。" } }, { status: 400 })
    const payload = JSON.parse(typeof source === "string" ? source : new TextDecoder().decode(source))
    const current = await read()
    const gemini = url.pathname.match(/\/models\/(.+):(generateContent|streamGenerateContent)$/)
    const protocol = gemini ? "gemini" : Object.keys(protocols).find(name => protocols[name].path && url.pathname.replace(/\/+$/, "").endsWith(protocols[name].path))
    const route = routes.get(gemini ? decodeURIComponent(gemini[1]) : payload.model)
    if (!route || !protocol || !route.providers.some(provider => provider.source === "magpie" || provider.protocol === protocol)) {
      return Response.json({ error: { message: "模型或接口不匹配，请在 Magpie 刷新模型列表。" } }, { status: 400 })
    }
    if (gemini) payload.stream = gemini[2] === "streamGenerateContent"
    const headers = new Headers(init.headers ?? (target instanceof Request ? target.headers : undefined))
    const controller = new AbortController()
    const signal = init.signal ?? (target instanceof Request ? target.signal : undefined)
    if (signal?.aborted) throw signal.reason
    signal?.addEventListener("abort", () => controller.abort(signal.reason), { once: true })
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
    const client = callerName || callerAgent || (userAgent && !/^magpie(?:[\/\s]|$)/i.test(userAgent) ? userAgent : "未知客户端")
    const compatibleRoute = { ...route, providers: route.providers.filter(provider => provider.source === "magpie" || provider.protocol === protocol) }
    const pending = pool.run(current, compatibleRoute, payload, controller,
      (provider, key, requestSignal) => send(provider, key, payload, protocol, provider.source === "magpie" ? route.model : provider.modelMap?.[route.model] ?? route.model, headers, requestSignal),
      { client, userAgent, callerAgent, via: headers.get("X-Magpie-Caller-Via")?.split(",").map(caller).join(" → ") ?? "", protocol, path: url.pathname + url.search })
    return payload.stream ? withHeartbeat(pending, controller, protocol) : pending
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
        return Object.fromEntries(Array.from(routes, ([alias, route]) => [alias, modelEntry(route)]))
      },
    },
  }
}
