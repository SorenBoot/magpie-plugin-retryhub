import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { validateRules } from "./retry.mjs"

function identifier(value, used) {
  if (typeof value !== "string" || !/^[\w-]+$/.test(value) || used.has(value)) throw new Error("提供商或 Key ID 无效或重复。")
  used.add(value)
  return value
}

function nonnegative(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("等待秒数和重试次数须为非负整数。")
  return value
}

export function modelMappings(provider) {
  return Object.fromEntries(provider.models.map(alias => {
    const targets = provider.modelMap ? provider.modelMap[alias] : alias
    return [alias, Array.isArray(targets) ? targets : [targets]]
  }))
}

const effortName = /^[a-z][a-z0-9_-]{0,31}$/

export function reportedThinking(model) {
  const flag = model.reasoning ?? model.capabilities?.reasoning ?? model.thinking
  if (flag === false) return { reasoning: false, efforts: [] }
  const options = Array.isArray(model.reasoning_options) ? model.reasoning_options : []
  const sources = [model.reasoning_levels, model.supported_reasoning_levels, options.find(option => option.type === "effort")?.values]
  for (const levels of sources) {
    if (!Array.isArray(levels)) continue
    const names = levels.map(level => typeof level === "string" ? level : level?.effort)
    const efforts = names.filter(name => typeof name === "string").map(name => name.trim().toLowerCase()).filter(name => effortName.test(name))
    if (efforts.length) return { reasoning: true, efforts: [...new Set(efforts)] }
  }
  if (flag === true || options.some(option => option.type === "toggle") || model.supported_parameters?.includes("reasoning")) {
    return { reasoning: true, efforts: [] }
  }
}

async function configure(data, current, catalog) {
  const enabled = data.enabled ?? current.enabled
  if (typeof enabled !== "boolean") throw new Error("请选择助手启用状态。")
  if (!Number.isSafeInteger(data.retryInterval) || data.retryInterval < 1 || !Number.isSafeInteger(data.retryInterval * 1000)) {
    throw new Error("默认重试间隔至少为 1 秒，请填写整数。")
  }
  const used = new Set()
  const aliases = new Set()
  const existing = new Map(current.providers.filter(provider => provider.source === "magpie").flatMap(provider => provider.keys.map(key => [key.id, key])))
  const needsLookup = data.providers.some(provider => provider.source === "magpie" && provider.keys.some(key => {
    const old = existing.get(key.id)
    return !old || old.pin !== key.pin || old.model !== key.model
  }))
  const accounts = needsLookup ? await catalog() : []
  const providers = data.providers.map(provider => {
    const id = identifier(provider.id, used)
    const { rotation, concurrency, priority, enabled } = provider
    const protocol = provider.source === "magpie" ? "auto" : provider.protocol
    const retryInterval = provider.retryInterval ?? 0
    if (!provider.name.trim()) throw new Error("请填写名称。")
    if (!["auto", "responses", "chat", "messages", "gemini"].includes(protocol) || (protocol === "auto" && provider.source !== "magpie")) throw new Error("请选择接口协议。")
    if (!Number.isSafeInteger(retryInterval) || retryInterval < 0 || !Number.isSafeInteger(retryInterval * 1000)) throw new Error("组内重试间隔须为非负整数，0 表示跟随全局。")
    if (!["round-robin", "failover"].includes(rotation)) throw new Error("请选择调度方式。")
    if (typeof enabled !== "boolean" || !Number.isSafeInteger(priority) || !Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new Error("优先级必须是整数，并发数至少为 1。")
    }
    const common = {
      id, name: provider.name.trim(), protocol, priority, concurrency, enabled, rotation, retryInterval,
      ...(provider.rules !== undefined && { rules: validateRules(provider.rules) }),
    }
    if (provider.source === "magpie") {
      const alias = provider.models[0].trim()
      const groupAlias = `${provider.pool?.trim() || provider.name.trim()}\0${alias}`
      if (!/^[\w.-]+$/.test(alias) || aliases.has(groupAlias)) throw new Error("模型别名只能使用字母、数字、点、横线或下划线，且同一轮询组内不能重复。")
      aliases.add(groupAlias)
      if (!provider.keys.length) throw new Error("请至少选择一个 Magpie 账号或 Key。")
      const selected = new Set()
      const keys = provider.keys.map(key => {
        const keyId = identifier(key.id, used)
        if (selected.has(key.pin)) throw new Error("同一轮询组不能重复选择同一账号或 Key。")
        selected.add(key.pin)
        if (typeof key.enabled !== "boolean") throw new Error("请选择目标启用状态。")
        const target = { id: keyId, pin: key.pin, model: key.model, enabled: key.enabled, group: key.group.trim() }
        const old = existing.get(keyId)
        if (old && old.pin === key.pin && old.model === key.model) return { ...old, ...target }
        const account = accounts.find(item => item.pin === key.pin)
        const info = account?.models.find(model => model.id === key.model)
        if (!info) throw new Error("Magpie 中的账号或模型不可用，请重新选择。")
        return { ...target, label: account.label, info }
      })
      return { ...common, source: "magpie", models: [alias], pool: provider.pool?.trim() || provider.name.trim(), keys }
    }
    if (!URL.canParse(provider.baseUrl)) throw new Error("请填写完整的接口地址。")
    const url = new URL(provider.baseUrl)
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
      throw new Error("接口地址只支持 HTTP(S)，不能带账号、密码、查询参数或片段。")
    }
    const baseUrl = url.href.replace(/\/+$/, "")
    const models = provider.models.map(alias => alias.trim())
    if (!models.length || new Set(models).size !== models.length || models.some(alias => !/^[\w.-]+$/.test(alias))) throw new Error("请添加模型映射，调用名称只能使用字母、数字、点、横线或下划线。")
    const modelMap = modelMappings({ models, modelMap: provider.modelMap })
    const modelInfo = Object.create(null)
    const effortOverrides = Object.create(null)
    for (const alias of models) {
      const targets = modelMap[alias].map(model => typeof model === "string" ? model.trim() : "")
      if (!targets.length || targets.some(model => !model || /\s/.test(model))) throw new Error(`请为 ${alias} 填写不含空格的上游模型 ID。`)
      if (new Set(targets).size !== targets.length) throw new Error(`${alias} 下有重复的上游模型，请移除重复行。`)
      modelMap[alias] = targets
      for (const model of targets) {
        const mapping = `${alias}/${model}`
        const info = provider.modelInfo?.[model]
        const override = provider.effortOverrides?.[mapping]
        if (info && typeof info.reasoning !== "boolean") throw new Error(`${model} 的思考能力无效。`)
        for (const levels of [info?.efforts, override]) {
          if (levels === undefined) continue
          if (!Array.isArray(levels) || levels.some(level => typeof level !== "string" || !effortName.test(level))) throw new Error(`${model} 的思考档位无效。`)
        }
        if (info) modelInfo[model] = { reasoning: info.reasoning, efforts: [...new Set(info.efforts)] }
        if (override) effortOverrides[mapping] = [...new Set(override)]
      }
    }
    const saved = current.providers.find(item => item.id === id)
    if (!provider.keys.length) throw new Error("每个提供商至少需要一个 Key。")
    const secrets = new Set()
    const keys = provider.keys.map(key => {
      const keyId = identifier(key.id, used)
      const old = saved?.keys.find(item => item.id === keyId)
      if (old && !key.secret && saved.baseUrl !== baseUrl) throw new Error("修改接口地址后请重新输入 Key。")
      const secret = key.secret?.trim() || old?.secret
      if (!secret || !/^[\x21-\x7e]+$/.test(secret)) throw new Error("请填写有效的 API Key，不能含空格或换行。")
      if (secrets.has(secret)) throw new Error("同一提供商中不能重复添加相同的 Key。")
      secrets.add(secret)
      if (!key.label.trim() || typeof key.enabled !== "boolean") throw new Error("请填写 Key 名称和启用状态。")
      return { id: keyId, label: key.label.trim(), enabled: key.enabled, group: key.group.trim(), secret }
    })
    return { ...common, baseUrl, models, modelMap, pool: provider.pool.trim(), keys,
      ...(Object.keys(modelInfo).length && { modelInfo }), ...(Object.keys(effortOverrides).length && { effortOverrides }) }
  })
  return { revision: randomUUID(), enabled, providers, rules: validateRules(data.rules), retryInterval: data.retryInterval, maxWait: nonnegative(data.maxWait), maxRetries: nonnegative(data.maxRetries) }
}

function masked(config) {
  return {
    ...config,
    providers: config.providers.map(provider => provider.source === "magpie" ? provider : ({
      ...provider,
      keys: provider.keys.map(({ secret, ...key }) => ({ ...key, hint: secret.length > 8 ? `••••${secret.slice(-4)}` : "••••" })),
    })),
  }
}

export function serve(port, read, save, pool, catalog, probe, routing) {
  const token = randomUUID()
  const files = new Map([
    ["/", ["app.html", "text/html"]], ["/app.js", ["app.js", "text/javascript"]],
    ["/reports.js", ["reports.js", "text/javascript"]],
    ["/style.css", ["style.css", "text/css"]], ["/icon.svg", ["icon.svg", "image/svg+xml"]],
  ])
  let saving = false
  let waitingForPort = false
  let retryTimer
  const server = createServer(async (request, response) => {
    function json(status, data) {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
      response.end(JSON.stringify(data))
    }
    const path = request.url
    response.setHeader("Cache-Control", "no-store")
    response.setHeader("X-Content-Type-Options", "nosniff")
    if (request.headers.host !== `127.0.0.1:${port}`) return json(403, { error: "访问地址无效。" })
    if (request.method === "GET" && files.has(path)) {
      const [file, type] = files.get(path)
      response.setHeader("Content-Type", `${type}; charset=utf-8`)
      response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'")
      return response.end(readFileSync(new URL(`./web/${file}`, import.meta.url), "utf8").replace("__RETRYHUB_TOKEN__", token))
    }
    if (request.headers.origin === "null") response.setHeader("Access-Control-Allow-Origin", "null")
    if (request.method === "OPTIONS") {
      response.setHeader("Access-Control-Allow-Methods", "GET, PUT, POST")
      response.setHeader("Access-Control-Allow-Headers", "X-RetryHub-Token, Content-Type")
      response.writeHead(204)
      return response.end()
    }
    if (request.headers["x-retryhub-token"] !== token) return json(403, { error: "管理页已过期，请刷新。" })
    try {
      if (request.method !== "GET" && !request.headers["content-type"]?.startsWith("application/json")) return json(415, { error: "请提交 JSON 数据。" })
      const parts = []
      let size = 0
      for await (const part of request) {
        size += part.length
        if (size > 1048576) return json(413, { error: "配置文件超过 1 MB。" })
        parts.push(part)
      }
      const config = await read()
      if (!config) return json(503, { error: "请先在 Magpie 的提供商列表中刷新模型，再重新打开本页。" })
      if (request.method === "GET" && path === "/api/config") return json(200, masked(config))
      if (request.method === "GET" && path === "/api/accounts") return json(200, await catalog())
      if (request.method === "GET" && (path === "/api/status" || path === "/api/status?brief=1")) {
        return json(200, { ...pool.status(config, path === "/api/status"), ...routing() })
      }
      const data = JSON.parse(Buffer.concat(parts).toString("utf8"))
      if (request.method === "POST") {
        const records = pool.records
        if (path === "/api/overview") return json(200, records.overview(data))
        if (path === "/api/history") return json(200, records.history(data.page, data.filter))
        if (path === "/api/events") return json(200, records.events(data.id, data.after))
        if (path === "/api/export") return json(200, await records.exportCsv())
        if (path === "/api/retention" || path === "/api/clear") {
          if (path === "/api/retention") records.retain(data)
          if (path === "/api/clear") records.clear(data.scope)
          return json(200, records.status())
        }
      }
      if (request.method === "POST" && path === "/api/discover") {
        if (typeof data.baseUrl !== "string" || typeof data.secret !== "string") return json(400, { error: "请填写接口地址和 API Key。" })
        const url = new URL(data.baseUrl)
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) return json(400, { error: "接口地址只支持 HTTP(S)，不能带账号、密码、查询参数或片段。" })
        const baseUrl = url.href.replace(/\/+$/, "")
        const gemini = /\/v1beta$/.test(baseUrl) || data.protocol === "gemini"
        const messages = !gemini && data.protocol === "messages"
        const headers = {}
        const saved = config.providers.find(item => item.id === data.providerId && item.baseUrl === baseUrl)
        const secret = data.secret || saved?.keys.find(key => key.id === data.keyId)?.secret
        if (!secret) return json(400, { error: "请填写当前接口地址的 API Key。" })
        if (!gemini && !messages) headers.authorization = `Bearer ${secret}`
        if (gemini) headers["x-goog-api-key"] = secret
        if (messages) Object.assign(headers, { "x-api-key": secret, "anthropic-version": "2023-06-01" })
        const endpoint = `${baseUrl}/models`
        const response = await fetch(endpoint, {
          headers,
          signal: AbortSignal.timeout(12000), redirect: "error",
        })
        if (!response.ok) return json(200, { ok: false, error: `获取模型失败（HTTP ${response.status}）。请核对地址、Key 和服务商模型列表接口。` })
        const body = await response.json()
        const models = new Set()
        const modelInfo = Object.create(null)
        for (const model of body.data ?? body.models ?? []) {
          const id = gemini ? model.name?.replace(/^models\//, "") : model.id ?? model.name
          if (!id) continue
          models.add(id)
          const info = reportedThinking(model)
          if (info) modelInfo[id] = info
        }
        if (!models.size) return json(200, { ok: false, error: "接口可访问，但没有返回可选模型。" })
        return json(200, { ok: true, protocol: gemini ? "gemini" : messages ? "messages" : "openai-compatible", models: [...models], modelInfo })
      }
      if (request.method === "POST" && path === "/api/enabled") {
        if (saving) return json(409, { error: "正在保存配置，请稍后重试。" })
        if (typeof data.enabled !== "boolean") return json(400, { error: "请选择助手启用状态。" })
        saving = true
        try {
          const next = { ...config, enabled: data.enabled, revision: randomUUID() }
          await save(next).catch(() => { throw new Error("Magpie 未能保存启用状态。") })
          return json(200, masked(next))
        } finally {
          saving = false
        }
      }
      if (request.method === "PUT" && path === "/api/config") {
        if (saving || data.revision !== config.revision) return json(409, { error: "配置已变更，请刷新后重试。" })
        saving = true
        try {
          const next = await configure(data, config, catalog)
          await save(next).catch(() => { throw new Error("Magpie 未能保存配置。") })
          return json(200, masked(next))
        } finally {
          saving = false
        }
      }
      if (request.method === "POST" && path === "/api/stop") {
        pool.stop(data.id)
        return json(200, { ok: true })
      }
      if (request.method === "POST" && path === "/api/resume") {
        pool.resume(data.id)
        return json(200, { ok: true })
      }
      if (request.method === "POST" && path === "/api/test") {
        if (!data.gateway && (typeof data.providerId !== "string" || typeof data.keyId !== "string")) return json(400, { error: "请选择测试目标。" })
        const controller = new AbortController()
        response.once("close", () => { if (!response.writableEnded) controller.abort() })
        return json(200, await probe(data, controller.signal))
      }
      return json(404, { error: "未知操作。" })
    } catch (error) {
      return json(400, { error: error instanceof SyntaxError || error instanceof TypeError ? "配置格式错误。" : error.message })
    }
  })
  server.on("error", error => {
    if (error.code !== "EADDRINUSE") {
      console.error(`无限轮询重试助手：管理端口 ${port} 启动失败（${error.code}）。`)
      return
    }
    if (!waitingForPort) console.error(`无限轮询重试助手：管理端口 ${port} 暂被占用，释放后将自动启动。`)
    waitingForPort = true
    retryTimer = setTimeout(() => server.listen(port, "127.0.0.1").unref(), 1000)
    retryTimer.unref()
  })
  server.on("listening", () => {
    if (!waitingForPort) return
    waitingForPort = false
    console.info(`无限轮询重试助手：管理端口 ${port} 已恢复。`)
  })
  server.on("close", () => clearTimeout(retryTimer))
  server.listen(port, "127.0.0.1").unref()
  return server
}
