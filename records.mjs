import { DatabaseSync } from "node:sqlite"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"

function day(date, offset = 0) {
  const local = new Date(date)
  local.setDate(local.getDate() + offset)
  return `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, "0")}-${String(local.getDate()).padStart(2, "0")}`
}

function hour(time) {
  const date = new Date(time)
  return `${day(date)} ${String(date.getHours()).padStart(2, "0")}`
}

function addDays(date, count) {
  const result = new Date(date)
  result.setDate(result.getDate() + count)
  return result
}

function addHours(date, count) {
  const result = new Date(date)
  result.setHours(result.getHours() + count)
  return result
}

function dateDistance(from, to) {
  return (Date.UTC(to.getFullYear(), to.getMonth(), to.getDate())
    - Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())) / 86400000
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("自定义日期格式无效。")
  const date = new Date(`${value}T00:00:00`)
  if (Number.isNaN(date.getTime()) || day(date) !== value) throw new Error("自定义日期格式无效。")
  return date
}

function resolveRange(query, now) {
  const options = typeof query === "string" ? { range: query } : query
  if (!options || typeof options.range !== "string") throw new Error("请选择统计时间范围。")
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  let from
  let to
  let hourly = false
  switch (options.range) {
    case "today":
      from = today
      to = addDays(today, 1)
      hourly = true
      break
    case "yesterday":
      from = addDays(today, -1)
      to = today
      hourly = true
      break
    case "24h": {
      const currentHour = new Date(today)
      currentHour.setHours(now.getHours())
      from = addHours(currentHour, -23)
      to = addHours(currentHour, 1)
      hourly = true
      break
    }
    case "week":
      from = addDays(today, -6)
      to = addDays(today, 1)
      break
    case "month":
      from = addDays(today, -29)
      to = addDays(today, 1)
      break
    case "last-month":
      from = new Date(today.getFullYear(), today.getMonth() - 1, 1)
      to = new Date(today.getFullYear(), today.getMonth(), 1)
      break
    case "year":
      from = new Date(today.getFullYear(), 0, 1)
      to = addDays(today, 1)
      break
    case "custom":
      from = validDate(options.from)
      to = addDays(validDate(options.to), 1)
      if (to <= from) throw new Error("自定义日期的结束日期不能早于开始日期。")
      break
    default:
      throw new Error("请选择统计时间范围。")
  }
  const buckets = hourly ? 24 : dateDistance(from, to)
  if (!Number.isSafeInteger(buckets) || buckets < 1 || buckets > 3650) throw new Error("统计时间范围不能超过 3650 天。")
  return {
    from: hourly ? hour(from) : day(from), to: hourly ? hour(to) : day(to),
    start: from, buckets, hourly, length: hourly ? 13 : 10,
  }
}

function csvRow(values) {
  return values.map(value => {
    const text = String(value).replaceAll('"', '""')
    return `"${/^\s*[=+@-]/.test(text) ? "'" : ""}${text}"`
  }).join(",") + "\r\n"
}

export function createRecords(directory, active = new Map()) {
  if (!directory) return openRecords(new DatabaseSync(":memory:"), directory, active)
  let database
  try {
    database = new DatabaseSync(join(directory, "retryhub.sqlite"))
    return openRecords(database, directory, active)
  } catch (error) {
    if (error.code !== "ERR_SQLITE_ERROR") throw error
    database?.close()
    return openRecords(new DatabaseSync(":memory:"), directory, active, "无法打开本地统计库。当前仅在内存中记录，重启后丢失。")
  }
}

function openRecords(db, directory, active, storageError = "") {
  db.exec(`
    PRAGMA busy_timeout=1500;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS retention (id INTEGER PRIMARY KEY, details INTEGER, stats INTEGER);
    INSERT OR IGNORE INTO retention VALUES (1,7,90);
    CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, finished INTEGER, result TEXT, data TEXT);
    CREATE INDEX IF NOT EXISTS recent ON requests(finished);
    CREATE INDEX IF NOT EXISTS filtered ON requests(result,finished);
    CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, request TEXT, time INTEGER, data TEXT);
    CREATE INDEX IF NOT EXISTS timeline ON events(request,seq);
    CREATE INDEX IF NOT EXISTS expired ON events(time);
    CREATE TABLE IF NOT EXISTS totals (hour TEXT PRIMARY KEY, success INTEGER, failed INTEGER, cancelled INTEGER, rescued INTEGER);
    CREATE TABLE IF NOT EXISTS token_usage (
      hour TEXT PRIMARY KEY, calls INTEGER, reported INTEGER, total INTEGER, input INTEGER, output INTEGER, cached INTEGER
    );
    CREATE TABLE IF NOT EXISTS targets (
      hour TEXT, providerId TEXT, provider TEXT, keyId TEXT, label TEXT, model TEXT, alias TEXT,
      calls INTEGER, success INTEGER, limited INTEGER, cancelled INTEGER, elapsed INTEGER, retries INTEGER,
      PRIMARY KEY(hour,providerId,keyId,model,alias)
    );
  `)
  const addEvent = db.prepare("INSERT INTO events(request,time,data) VALUES(?,?,?)")
  const addRequest = db.prepare("INSERT INTO requests VALUES(?,?,?,?)")
  const addTotal = db.prepare(`INSERT INTO totals VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET
    success=success+excluded.success, failed=failed+excluded.failed,
    cancelled=cancelled+excluded.cancelled, rescued=rescued+excluded.rescued`)
  const addCall = db.prepare(`INSERT INTO targets VALUES(?,?,?,?,?,?,?,1,?,?,?,?,?) ON CONFLICT DO UPDATE SET
    provider=excluded.provider, label=excluded.label, calls=calls+1, success=success+excluded.success,
    limited=limited+excluded.limited, cancelled=cancelled+excluded.cancelled,
    elapsed=elapsed+excluded.elapsed, retries=retries+excluded.retries`)
  const addUsage = db.prepare(`INSERT INTO token_usage VALUES(?,1,?,?,?,?,?) ON CONFLICT DO UPDATE SET
    calls=calls+1, reported=reported+excluded.reported,
    total=coalesce(total+excluded.total, total, excluded.total),
    input=coalesce(input+excluded.input, input, excluded.input),
    output=coalesce(output+excluded.output, output, excluded.output),
    cached=coalesce(cached+excluded.cached, cached, excluded.cached)`)
  const settings = db.prepare("SELECT details,stats FROM retention WHERE id=1")
  let lastDay
  let revision = 0
  let error = ""

  function purge(now) {
    const today = day(now)
    if (lastDay === today) return
    const limits = settings.get()
    const cutoff = new Date(`${day(now, 1 - limits.details)}T00:00:00`).getTime()
    const oldest = day(now, 1 - limits.stats)
    db.prepare("DELETE FROM requests WHERE finished < ?").run(cutoff)
    db.prepare(`DELETE FROM events WHERE time < ? AND request NOT IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM requests WHERE id=events.request)`).run(cutoff, JSON.stringify([...active.keys()]))
    db.prepare("DELETE FROM totals WHERE hour < ?").run(oldest)
    db.prepare("DELETE FROM targets WHERE hour < ?").run(oldest)
    db.prepare("DELETE FROM token_usage WHERE hour < ?").run(oldest)
    lastDay = today
    revision++
  }

  function transaction(write) {
    db.exec("BEGIN IMMEDIATE")
    try {
      write()
      db.exec("COMMIT")
      revision++
    } catch (cause) {
      db.exec("ROLLBACK")
      throw cause
    }
  }

  function overview(query) {
    const now = Date.now()
    purge(now)
    const period = resolveRange(query, new Date(now))
    const trend = Array.from({ length: period.buckets }, (_, index) => ({
      bucket: period.hourly ? hour(addHours(period.start, index)) : day(addDays(period.start, index)),
      success: 0, failed: 0, cancelled: 0, rescued: 0, calls: 0, retries: 0, limited: 0,
    }))
    const buckets = new Map(trend.map(point => [point.bucket, point]))
    for (const query of [
      "sum(success) success, sum(failed) failed, sum(cancelled) cancelled, sum(rescued) rescued FROM totals",
      "sum(calls) calls, sum(retries) retries, sum(limited) limited FROM targets",
    ]) {
      const rows = db.prepare(`SELECT substr(hour,1,?) bucket, ${query} WHERE hour>=? AND hour<? GROUP BY bucket`)
      for (const row of rows.iterate(period.length, period.from, period.to)) Object.assign(buckets.get(row.bucket), row)
    }
    const totals = {}
    for (const point of trend) {
      point.total = point.success + point.failed + point.cancelled
      for (const [key, value] of Object.entries(point)) if (key !== "bucket") totals[key] = (totals[key] ?? 0) + value
    }
    const targets = db.prepare(`SELECT providerId, provider, keyId, label, model, alias,
      sum(calls) calls, sum(success) success, sum(limited) limited, sum(cancelled) cancelled, sum(elapsed) elapsed
      FROM targets WHERE hour>=? AND hour<? GROUP BY providerId,provider,keyId,label,model,alias`).all(period.from, period.to)
    const usage = db.prepare(`SELECT coalesce(sum(calls),0) calls, coalesce(sum(reported),0) reported,
      sum(total) total, sum(input) input, sum(output) output, sum(cached) cached
      FROM token_usage WHERE hour>=? AND hour<?`).get(period.from, period.to)
    return { totals, trend, targets, usage }
  }

  function history(page, filter) {
    if (!Number.isSafeInteger(page) || page < 1 || !["all", "success", "failed", "cancelled", "test"].includes(filter)) throw new Error("请求记录筛选条件无效。")
    purge(Date.now())
    const where = filter === "all" ? "" : "WHERE result=?"
    const args = filter === "all" ? [] : [filter]
    const total = db.prepare(`SELECT count(*) total FROM requests ${where}`).get(...args).total
    const pages = Math.max(1, Math.ceil(total / 30))
    const current = Math.min(page, pages)
    const rows = db.prepare(`SELECT data FROM requests ${where} ORDER BY finished DESC,rowid DESC LIMIT 30 OFFSET ?`).all(...args, (current - 1) * 30)
    return { total, pages, page: current, items: rows.map(row => JSON.parse(row.data)) }
  }

  async function exportCsv() {
    purge(Date.now())
    const path = join(directory, `retryhub-${Date.now()}.csv`)
    const last = db.prepare("SELECT max(rowid) last FROM requests").get().last
    function* rows() {
      yield "\uFEFF" + csvRow(["开始时间(UTC)", "客户端", "调用名称", "提供商", "Key 名称", "实际模型", "尝试次数", "耗时(ms)", "结果", "状态码", "错误码", "管理页测试"])
      for (const row of db.prepare("SELECT data FROM requests WHERE rowid<=? ORDER BY finished DESC,rowid DESC").iterate(last)) {
        const item = JSON.parse(row.data)
        yield csvRow([new Date(item.startedAt).toISOString(), item.client, item.model, item.provider, item.key, item.targetModel,
          item.attempts, item.time - item.startedAt, item.action, item.status || "", item.code, item.test ? "是" : "否"])
      }
    }
    await writeFile(path, rows(), { flag: "wx", mode: 0o600 })
    return { path }
  }

  purge(Date.now())
  return {
    overview, history, exportCsv,
    status() {
      purge(Date.now())
      return { revision, error: error || storageError, ...settings.get() }
    },
    events(id, after) {
      if (typeof id !== "string" || !Number.isSafeInteger(after) || after < 0) throw new Error("无效的记录位置。")
      purge(Date.now())
      const rows = db.prepare("SELECT seq,data FROM events WHERE request=? AND seq>? ORDER BY seq LIMIT 101").all(id, after)
      return { items: rows.slice(0, 100).map(row => JSON.parse(row.data)), next: rows.length > 100 ? rows[99].seq : 0 }
    },
    record(task, event, result, usage) {
      const time = Date.now()
      try {
        purge(time)
        transaction(() => {
          addEvent.run(task.id, time, JSON.stringify(event))
          if (event.outcome && !task.test) {
            const cancelled = event.outcome === "cancelled"
            const bucket = hour(time)
            addCall.run(bucket, event.providerId, event.provider, task.keyId, task.key, task.targetModel, task.model,
              Number(event.outcome === "success"), Number(event.status === 429), Number(cancelled), cancelled ? 0 : event.elapsed, Number(task.attempts > 1))
            if (usage) addUsage.run(bucket, Number(usage.total !== null || usage.cached !== null), usage.total, usage.input, usage.output, usage.cached)
          }
          if (!result) return
          const action = { success: "成功", failed: "失败", cancelled: "已取消" }[result]
          addRequest.run(task.id, time, task.test ? "test" : result, JSON.stringify({ ...task, trace: undefined, time, action, result }))
          if (!task.test) addTotal.run(hour(time), Number(result === "success"), Number(result === "failed"), Number(result === "cancelled"), Number(result === "success" && task.attempts > 1))
        })
      } catch {
        error = "记录写入失败，统计可能不完整。请检查本机磁盘空间和目录权限。"
      }
    },
    retain({ details, stats }) {
      if (![details, stats].every(days => Number.isInteger(days) && days >= 1 && days <= 3650) || details > stats) throw new Error("保留天数须为 1 至 3650 的整数，明细不得超过统计。")
      transaction(() => {
        db.prepare("UPDATE retention SET details=?, stats=?").run(details, stats)
        lastDay = undefined
        purge(Date.now())
      })
    },
    clear(scope) {
      if (!["details", "all"].includes(scope)) throw new Error("请选择要清空的数据。")
      transaction(() => {
        db.exec("DELETE FROM events; DELETE FROM requests;")
        if (scope === "all") db.exec("DELETE FROM targets; DELETE FROM totals; DELETE FROM token_usage;")
      })
      error = ""
    },
  }
}
