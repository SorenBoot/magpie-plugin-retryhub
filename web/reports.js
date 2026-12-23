"use strict"

let historyPage = 1
let reportKey = ''
let targets = []
let sortField = 'calls'
let ascending = false

function localTime(time) {
  return new Date(time).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
}

function durationText(milliseconds) {
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`
  if (milliseconds < 60000) return `${(milliseconds / 1000).toFixed(1)} 秒`
  return `${Math.floor(milliseconds / 60000)} 分 ${Math.floor(milliseconds / 1000) % 60} 秒`
}

function percent(count, total) {
  return total ? `${(count * 100 / total).toFixed(1)}%` : '—'
}

function dateInputValue(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function metrics(id, values) {
  byId(id).replaceChildren(...values.map(([label, value, color = '']) => {
    const metric = element('div', 'metric')
    metric.append(element('span', 'muted', label), element('strong', color, value.toLocaleString('zh-CN')))
    return metric
  }))
}

function renderOverview(data) {
  const totals = data.totals
  const settled = totals.success + totals.failed
  metrics('client-counts', [
    ['客户端请求', totals.total], ['成功', totals.success, 'available'], ['失败', totals.failed, 'paused'],
    ['取消', totals.cancelled], ['最终成功率', percent(totals.success, settled), 'available'],
  ])
  metrics('call-counts', [
    ['上游调用', totals.calls], ['重试次数', totals.retries], ['429 限流', totals.limited, 'waiting'],
    ['重试后成功', totals.rescued], ['重试挽救率', percent(totals.rescued, totals.rescued + totals.failed)],
  ])
  renderTokenUsage(data.usage)
  const first = percent(totals.success - totals.rescued, settled)
  byId('retry-rates').textContent = settled
    ? `首次成功率 ${first}，重试使成功率提升 ${(totals.rescued * 100 / settled).toFixed(1)} 个百分点。`
    : '暂无已成功或失败的请求。'
  chart('requests-chart', data.trend, [['total', '请求'], ['success', '成功'], ['failed', '失败']])
  chart('retries-chart', data.trend, [['limited', '429 限流'], ['retries', '重试']])
  targets = data.targets
  renderQuality()
}

function renderTokenUsage(usage) {
  const row = byId('token-counts')
  if (!usage) {
    row.replaceChildren(element('span', 'wide muted', '当前服务未返回 Token 统计。请重启 Magpie 后重新打开插件页。'))
    return
  }
  const counts = [
    ['总 Token', usage.total], ['输入 Token', usage.input], ['输出 Token', usage.output], ['缓存命中 Token', usage.cached],
  ]
  metrics('token-counts', [
    ...counts.map(([label, count]) => [label, count?.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 2 }) ?? '—']),
    ['用量上报率', percent(usage.reported, usage.calls)],
  ])
  counts.forEach(([, count], index) => {
    row.children[index].title = `${count?.toLocaleString('zh-CN') ?? '—'} Token`
  })
  row.lastElementChild.title = `启用统计后，${usage.calls} 次上游调用中有 ${usage.reported} 次返回了用量。`
}

function chart(id, points, series) {
  const legend = element('div', 'legend')
  for (const [field, label] of series) legend.append(element('span', field, label))
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 392 144')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', `${series.map(entry => entry[1]).join('、')}趋势`)
  function draw(tag, attributes, text = '') {
    const node = document.createElementNS(svg.namespaceURI, tag)
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
    node.textContent = text
    svg.append(node)
    return node
  }
  const maximum = Math.max(1, ...points.flatMap(point => series.map(([field]) => point[field])))
  const ticks = Math.min(maximum, 4)
  const ceiling = Math.ceil(maximum / ticks) * ticks
  for (let index = 0; index <= ticks; index++) {
    const height = 116 - 104 * index / ticks
    draw('line', { x1: 44, x2: 390, y1: height, y2: height })
    draw('text', { x: 39, y: height + 4, 'text-anchor': 'end' }, ceiling * index / ticks)
  }
  const step = 346 / points.length
  const width = step * 0.82 / series.length
  points.forEach((point, index) => {
    const left = 44 + step * index
    const label = point.bucket.length === 13 ? `${point.bucket.slice(-2)}时` : point.bucket.slice(5).replace('-', '/')
    if (index % Math.ceil(points.length / 7) === 0) draw('text', { x: left + step / 2, y: 136, 'text-anchor': 'middle' }, label)
    series.forEach(([field], column) => {
      const height = point[field] * 104 / ceiling
      if (height) draw('rect', { x: left + step * 0.09 + column * width, y: 116 - height, height, width, class: field })
    })
    const hover = draw('rect', { x: left, y: 0, width: step, height: 117, class: 'hover' })
    hover.append(draw('title', {}, [label, ...series.map(([field, name]) => `${name} ${point[field]}`)].join(' · ')))
  })
  byId(id).replaceChildren(legend, svg)
}

function renderQuality() {
  const dimension = byId('dimension').value
  const groups = new Map()
  for (const target of targets) {
    const identity = { provider: target.providerId, key: target.keyId, model: target.model, alias: target.alias }[dimension]
    const name = dimension === 'key' ? `${target.provider} / ${target.label}` : target[dimension]
    if (!groups.has(identity)) groups.set(identity, { name, calls: 0, success: 0, limited: 0, cancelled: 0, elapsed: 0 })
    const row = groups.get(identity)
    for (const field of ['calls', 'success', 'limited', 'cancelled', 'elapsed']) row[field] += target[field]
  }
  const rows = Array.from(groups.values(), group => {
    const ended = group.calls - group.cancelled
    return {
      ...group, failed: ended - group.success - group.limited,
      rate: ended ? group.success / ended : null, average: ended ? group.elapsed / ended : null,
    }
  })
  rows.sort((left, right) => {
    if (left[sortField] === null) return right[sortField] === null ? 0 : 1
    if (right[sortField] === null) return -1
    const order = sortField === 'name' ? left.name.localeCompare(right.name, 'zh-CN') : left[sortField] - right[sortField]
    return ascending ? order : -order
  })
  const columns = {
    name: byId('dimension').selectedOptions[0].text.slice(1), calls: '调用次数', success: '成功', limited: '429',
    failed: '其他失败', cancelled: '取消', rate: '成功率', average: '平均耗时',
  }
  byId('quality-head').replaceChildren(...Object.entries(columns).map(([field, title]) => {
    const cell = element('th', '')
    const sorted = sortField === field
    if (sorted) cell.setAttribute('aria-sort', ascending ? 'ascending' : 'descending')
    cell.append(button(title + (sorted ? ascending ? ' ↑' : ' ↓' : ''), () => {
      ascending = sorted ? !ascending : field === 'name'
      sortField = field
      renderQuality()
      byId('quality-head').querySelector('[aria-sort] button').focus({ preventScroll: true })
    }))
    return cell
  }))
  byId('quality-rows').replaceChildren(...rows.map(group => {
    const row = element('tr', '')
    const values = { ...group, rate: percent(group.success, group.calls - group.cancelled), average: group.average === null ? '—' : durationText(group.average) }
    for (const field of Object.keys(columns)) row.append(element('td', '', values[field]))
    return row
  }))
  byId('no-calls').hidden = rows.length > 0
}

async function loadEvents(id, timeline, after) {
  const more = element('li', 'muted', '正在读取明细…')
  timeline.append(more)
  const retry = () => {
    more.remove()
    loadEvents(id, timeline, after)
  }
  try {
    const events = await request('events', 'POST', { id, after })
    for (const event of events.items) {
      const row = element('li', event.outcome || '')
      const attempt = event.number ? `第 ${event.number} 次${event.switched ? ' · 已切换目标' : ''}` : ''
      const target = [event.provider, event.key, event.targetModel].filter(Boolean).join(' / ')
      const duration = event.elapsed === undefined ? '' : durationText(event.elapsed)
      const title = [localTime(event.time), attempt, target, event.action, duration].filter(Boolean).join(' · ')
      const detail = [event.status, event.code, event.type, event.rule, event.waitReason, event.error].filter(Boolean).join(' · ')
      row.append(element('span', '', title))
      if (detail) row.append(element('p', 'muted', detail))
      timeline.insertBefore(row, more)
    }
    if (!events.next) return more.remove()
    more.replaceChildren(button('加载后续明细', () => {
      more.remove()
      loadEvents(id, timeline, events.next)
    }))
  } catch (error) {
    more.replaceChildren(error.message, button('重新加载', retry))
  }
}

async function loadReport() {
  if (!statusData) return
  const view = page
  if (view === 'overview') byId('get-started').hidden = config.providers.length > 0
  const query = view === 'overview' ? overviewQuery() : { page: historyPage, filter: byId('history-filter').value }
  if (!query) return
  const key = `${view}:${statusData.records.revision}:${JSON.stringify(query)}`
  if (reportKey === key) return
  reportKey = key
  try {
    const data = await request(view, 'POST', query)
    if (key !== reportKey) return
    message('report-error', '')
    if (view === 'overview') return renderOverview(data)
    historyPage = data.page
    byId('page-count').textContent = `共 ${data.total} 条 · 第 ${data.page} / ${data.pages} 页`
    byId('prev').disabled = data.page === 1
    byId('next').disabled = data.page === data.pages
    const list = byId('history-list')
    const existing = new Map(Array.from(list.querySelectorAll('details'), row => [row.dataset.id, row]))
    list.replaceChildren(...data.items.map(item => existing.get(item.id) ?? requestRow(item)))
    if (!data.total) list.append(element('p', 'empty', '暂无请求记录'))
  } catch (error) {
    if (key !== reportKey) return
    reportKey = ''
    message('report-error', error.message)
  }
}

function overviewQuery() {
  const range = byId('range').value
  if (range !== 'custom') return { range }
  const from = byId('range-from').value
  const to = byId('range-to').value
  if (!from || !to) {
    message('report-error', '请选择自定义统计的开始和结束日期。')
    return
  }
  if (from > to) {
    message('report-error', '自定义统计的结束日期不能早于开始日期。')
    return
  }
  return { range, from, to }
}

function renderRetention() {
  for (const [id, value] of [['detail-days', statusData.records.details], ['stat-days', statusData.records.stats]]) {
    const input = byId(id)
    if (input.defaultValue === String(value)) continue
    input.defaultValue = value
    input.value = value
  }
}

async function saveRecords(route, data) {
  const target = editor.open ? 'save-error' : 'error'
  message(target, '')
  saving = true
  byId('save').disabled = byId('save-retention').disabled = true
  try {
    statusData.records = await request(route, 'POST', data)
    editor.close()
    renderStatus()
    message('saved', route === 'clear' ? '已清空' : '已保存')
    if (route === 'clear') {
      byId('history-list').replaceChildren()
      historyPage = 1
    }
  } catch (error) {
    message(target, error.message)
  } finally {
    saving = false
    byId('save').disabled = byId('save-retention').disabled = false
  }
}

function setupReports() {
  byId('setup').onclick = () => showPage('providers')
  const range = byId('range')
  const customRange = byId('custom-range')
  const rangeFrom = byId('range-from')
  const rangeTo = byId('range-to')
  function updateRange() {
    const custom = range.value === 'custom'
    customRange.hidden = !custom
    if (!custom) return loadReport()
    const now = new Date()
    if (!rangeFrom.value) {
      const start = new Date(now)
      start.setDate(start.getDate() - 6)
      rangeFrom.value = dateInputValue(start)
    }
    if (!rangeTo.value) rangeTo.value = dateInputValue(now)
    loadReport()
  }
  range.onchange = updateRange
  rangeFrom.onchange = rangeTo.onchange = loadReport
  byId('dimension').onchange = renderQuality
  byId('history-filter').onchange = () => {
    historyPage = 1
    loadReport()
  }
  byId('prev').onclick = () => loadHistoryPage(historyPage - 1)
  byId('next').onclick = () => loadHistoryPage(historyPage + 1)
  function loadHistoryPage(number) {
    historyPage = number
    byId('prev').disabled = byId('next').disabled = true
    loadReport()
    byId('history').scrollIntoView()
  }
  byId('export').onclick = async () => {
    message('error', '')
    byId('export').disabled = true
    try {
      const result = await request('export', 'POST', {})
      const input = byId('export-path').querySelector('input')
      input.value = result.path
      byId('export-path').hidden = false
      input.select()
    } catch (error) {
      message('error', error.message)
    } finally {
      byId('export').disabled = false
    }
  }
  byId('retention').oninput = () => message('saved', '')
  byId('save-retention').onclick = () => {
    const details = byId('detail-days')
    const stats = byId('stat-days')
    if (!details.reportValidity() || !stats.reportValidity()) return
    saveRecords('retention', { details: details.valueAsNumber, stats: stats.valueAsNumber })
  }
  for (const scope of ['details', 'all']) {
    byId(`clear-${scope}`).onclick = () => {
      edit('确认清空数据？', 'clear-form', () => saveRecords('clear', { scope }))
      byId('clear-note').textContent = scope === 'all' ? '请求明细和汇总统计将全部删除，无法恢复。' : '请求明细将被删除，无法恢复。汇总统计不变。'
      byId('save').textContent = '确认清空'
      byId('cancel').focus()
    }
  }
}
