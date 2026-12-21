const prefixLimit = 64 * 1024
const usageLimit = 4 * 1024 * 1024
const responseEvents = ["response.created", "response.in_progress", "response.completed"]

function delay(value, unit = "seconds") {
  if (value == null) return 0
  const text = String(value).trim()
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const amount = Number(text)
    const absolute = unit === "reset" && amount >= 1e9
    const milliseconds = unit === "ms" || (absolute && amount >= 1e12) ? amount : amount * 1000
    const remaining = Math.ceil(milliseconds - (absolute ? Date.now() : 0))
    return Number.isSafeInteger(remaining) && remaining > 0 ? remaining : 0
  }
  if (/^(?:\d+(?:\.\d+)?(?:ms|[smhd]))+$/.test(text)) {
    const factors = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }
    let remaining = 0
    for (const [, amount, suffix] of text.matchAll(/(\d+(?:\.\d+)?)(ms|[smhd])/g)) remaining += Number(amount) * factors[suffix]
    return Number.isSafeInteger(Math.ceil(remaining)) ? Math.ceil(remaining) : 0
  }
  if (!/^[A-Za-z]{3},|^\d{4}-\d{2}-\d{2}/.test(text)) return 0
  return Math.max(0, Date.parse(text) - Date.now()) || 0
}

function failureFor(response, payload, text) {
  const headers = response.headers
  const error = payload?.response?.error ?? payload?.error ?? payload
  const code = error?.code ?? payload?.code
  const status = [error?.status, error?.status_code, error?.http_status, payload?.status, payload?.status_code, code]
    .find(value => /^[45]\d{2}$/.test(String(value)))
  const message = error?.message ?? payload?.message ?? (typeof error === "string" ? error : "")
  const rest = response.status === 429 && typeof message === "string" && message.startsWith("X-Magpie-Account:")
    ? message.match(/ rests until (\S+)/)?.[1] : undefined
  const timers = [
    { source: "Retry-After", milliseconds: delay(headers.get("retry-after")) },
    { source: "Retry-After-Ms", milliseconds: delay(headers.get("retry-after-ms"), "ms") },
    { source: "上游恢复时间", milliseconds: Math.max(
      delay(error?.retry_after_ms ?? payload?.retry_after_ms, "ms"), delay(error?.retry_after ?? payload?.retry_after),
      delay(error?.resets_in_seconds ?? error?.reset_after ?? payload?.reset_after),
      delay(error?.resets_at ?? error?.reset_at ?? error?.reset ?? payload?.reset_at ?? payload?.reset, "reset"),
    ) },
    ...["ratelimit-reset", "x-ratelimit-reset", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]
      .map(name => ({ source: name, milliseconds: delay(headers.get(name), "reset") })),
    { source: "Magpie 账号冷却", milliseconds: delay(rest) },
  ].sort((left, right) => right.milliseconds - left.milliseconds)
  return {
    status: response.ok ? Number(status ?? 502) : response.status,
    code: String(code ?? ""),
    type: String(error?.type ?? payload?.type ?? ""),
    message: String(message || (!payload && text.trim()) || response.statusText),
    rawBody: typeof payload === "string" || (!payload && Boolean(text.trim())),
    retryAfterMs: timers[0].milliseconds,
    cooldownSource: timers[0].milliseconds ? timers[0].source : "",
    scope: rest ? "account" : "group",
  }
}

function parse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function sumTokens(...values) {
  const reported = values.filter(value => value != null)
  return reported.length ? reported.reduce((sum, value) => sum + value, 0) : null
}

export function createUsage() {
  const counts = {}
  return {
    read(payload) {
      const usage = payload?.usageMetadata ?? payload?.usage ?? payload?.response?.usage ?? payload?.message?.usage
      if (!usage) return
      const fields = {
        prompt: usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount,
        completion: usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount,
        total: usage.total_tokens ?? usage.totalTokenCount,
        cached: usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens
          ?? usage.prompt_cache_hit_tokens ?? usage.cachedContentTokenCount,
        cacheRead: usage.cache_read_input_tokens,
        cacheWrite: usage.cache_creation_input_tokens,
        thoughts: usage.thoughtsTokenCount,
        toolInput: usage.toolUsePromptTokenCount,
      }
      for (const [name, value] of Object.entries(fields)) {
        if (Number.isSafeInteger(value) && value >= 0) counts[name] = value
      }
    },
    totals() {
      const input = sumTokens(counts.prompt, counts.cacheRead, counts.cacheWrite, counts.toolInput)
      const output = sumTokens(counts.completion, counts.thoughts)
      return { total: counts.total ?? sumTokens(input, output), input, output, cached: counts.cached ?? counts.cacheRead ?? null }
    },
  }
}

function hasOutput(payload) {
  if (payload?.type === "response.output_item.added" && /_call$/.test(payload.item?.type)) return true
  if (payload?.type === "content_block_start" && (payload.content_block?.type === "tool_use" || payload.content_block?.text)) return true
  const output = payload?.response?.output ?? payload?.output
  if (Array.isArray(output) && output.some(item => item.text || item.encrypted_content || /_call$/.test(item.type) || hasOutput(item))) return true
  const content = payload?.message?.content ?? payload?.content
  if (typeof content === "string" && content.length) return true
  if (Array.isArray(content) && content.some(part => part.text || part.thinking || part.type === "tool_use" || part.type === "image")) return true
  if (payload?.output_text?.length || payload?.summary?.some(part => part.text)) return true
  if (payload?.candidates?.some(candidate => candidate.content?.parts?.some(part => part.text || part.functionCall || part.inlineData))) return true
  if (payload?.delta && (typeof payload.delta === "string" || payload.delta.text || payload.delta.thinking || payload.delta.partial_json)) return true
  if (!Array.isArray(payload?.choices)) return false
  return payload.choices.some(choice => {
    if (choice?.text) return true
    return Object.entries(choice?.delta ?? choice?.message ?? {}).some(([field, value]) => {
      if (field === "role" || value == null || value === "") return false
      return !Array.isArray(value) || value.length > 0
    })
  })
}

function isFailure(payload, event) {
  return payload?.error || payload?.response?.error || payload?.status === "failed"
    || payload?.success === false || /^[45]\d{2}$/.test(payload?.code) || payload?.response?.status === "failed"
    || ["error", "response.failed", "response.incomplete"].some(name => name === payload?.type || name === event)
}

function inspectFrame(response, payload, text, event, remember) {
  const type = payload?.type ?? event
  if (responseEvents.includes(type)) remember(payload?.response?.id ?? payload?.id)
  if (event === undefined && payload?.object === "response") remember(payload.id)
  if (response.ok && hasOutput(payload)) return { output: true }
  if (!response.ok || isFailure(payload, event)) {
    return { failure: failureFor(response, payload, text) }
  }
}

function eventData(frame) {
  const lines = frame.split(/\r?\n/)
  const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim() ?? ""
  const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
  return { event, data }
}

export function trackStream(response, usage = createUsage()) {
  const decoder = new TextDecoder()
  let pending = ""
  let complete = false
  let failure
  function inspect(frame) {
    const { event, data } = eventData(frame)
    if (data.trim() === "[DONE]") {
      complete = true
      return
    }
    const payload = parse(data)
    usage.read(payload)
    const type = payload?.type ?? event
    if (isFailure(payload, event)) {
      failure = failureFor(response, payload, "")
      return
    }
    if (type === "response.completed" || type === "message_stop"
      || (Array.isArray(payload?.choices) && payload.choices.some(choice => choice?.finish_reason))
      || (Array.isArray(payload?.candidates) && payload.candidates.some(candidate => candidate?.finishReason))) complete = true
  }
  return {
    write(chunk) {
      const text = decoder.decode(chunk, { stream: true })
      pending += text
      if (!text.includes("\n") && pending.length <= usageLimit) return
      const frames = pending.split(/\r?\n\r?\n/)
      pending = frames.pop().slice(-usageLimit)
      for (const frame of frames) inspect(frame)
    },
    end() {
      if (pending) inspect(pending + decoder.decode())
      if (failure) return failure
      if (!complete) return { status: 502, code: "incomplete_stream", message: "事件流在结束标记前断开。" }
    },
  }
}

function trackJson(usage) {
  const chunks = []
  let bytes = 0
  return {
    write(chunk) {
      bytes += chunk.byteLength
      if (bytes <= usageLimit) chunks.push(chunk)
    },
    end() {
      if (bytes <= usageLimit) usage.read(parse(Buffer.concat(chunks).toString("utf8")))
    },
  }
}

async function inspectPrefix(response, reader, signal, remember, chunks, requireOutput, usage) {
  const decoder = new TextDecoder()
  let events = /text\/event-stream/i.test(response.headers.get("content-type"))
  let text = ""
  let bytes = 0
  let finished = false
  prefix: while (bytes < prefixLimit) {
    const { value, done } = await reader.read()
    finished = done
    signal?.throwIfAborted()
    if (!done && !value.byteLength) continue
    if (!done) chunks.push(value)
    const part = value?.subarray(0, prefixLimit - bytes)
    bytes += part?.byteLength ?? 0
    const decoded = decoder.decode(part, { stream: !done })
    text += decoded
    if (!events && /^\s*(?:data:|event:|:)/.test(text)) events = true
    if (!events) {
      if (!done && !decoded.trimEnd().endsWith("}")) continue
      const payload = parse(text)
      if (!done && payload === undefined) continue
      usage.read(payload)
      const result = inspectFrame(response, payload, text, undefined, remember)
      if (result) return { finished: done, result }
      break
    }
    if (done) text += "\n\n"
    if (!done && !decoded.includes("\n")) continue
    let boundary
    while ((boundary = text.match(/\r?\n\r?\n/))) {
      const { event, data } = eventData(text.slice(0, boundary.index))
      text = text.slice(boundary.index + boundary[0].length)
      if (!event && !data) continue
      if (data.trim() === "[DONE]") break prefix
      const payload = parse(data)
      usage.read(payload)
      const result = inspectFrame(response, payload, data, event, remember)
      if (result) return { finished: done, result: { ...result, events: true } }
    }
    if (done) break
  }
  if (response.ok && !requireOutput && bytes >= prefixLimit) {
    return { finished, result: events ? { events } : { tracker: trackJson(usage) } }
  }
  const failure = !response.ok ? failureFor(response, undefined, text) : {
    status: 502, code: "empty_response", type: "retryhub_error", message: "上游未返回可识别的模型输出。", retryAfterMs: 0,
  }
  return { finished, result: { failure } }
}

export async function inspectResponse(response, signal, onResponseId, requireOutput = false, usage = createUsage()) {
  if (!response.body) {
    signal?.throwIfAborted()
    if (response.ok) return { response, failure: { status: 502, code: "empty_response", type: "retryhub_error", message: "上游返回空响应。", retryAfterMs: 0 } }
    return { response, failure: failureFor(response, undefined, "") }
  }
  const reader = response.body.getReader()
  let released = false
  let controller
  const release = () => {
    signal?.removeEventListener("abort", abort)
    released = true
    reader.releaseLock()
  }
  const cancel = reason => {
    if (released) return
    void reader.cancel(reason).catch(() => {})
    release()
  }
  const abort = () => {
    controller?.error(signal.reason)
    cancel(signal.reason)
  }
  signal?.addEventListener("abort", abort, { once: true })
  let remembered = false
  const remember = id => {
    if (remembered || typeof id !== "string" || !id) return
    remembered = true
    onResponseId?.(id)
  }
  const chunks = []
  try {
    signal?.throwIfAborted()
    const { finished, result } = await inspectPrefix(response, reader, signal, remember, chunks, requireOutput, usage)
    signal?.throwIfAborted()
    if (result.events && !result.failure) result.tracker = trackStream(response, usage)
    const body = new ReadableStream({
      start(streamController) {
        controller = streamController
        for (const chunk of chunks) controller.enqueue(chunk)
        chunks.length = 0
        if (!finished) return
        release()
        controller.close()
      },
      async pull() {
        try {
          const { value, done } = await reader.read()
          if (released) return
          if (!done) return controller.enqueue(value)
          release()
          controller.close()
        } catch (error) {
          if (released) return
          release()
          controller.error(error)
        }
      },
      cancel,
    })
    const replay = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
    for (const name of ["url", "redirected", "type"]) Object.defineProperty(replay, name, { value: response[name] })
    return { response: replay, ...result }
  } catch (error) {
    cancel(error)
    throw error
  }
}
