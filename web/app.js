"use strict"

const byId = id => document.getElementById(id)
const token = document.querySelector('meta[name="retryhub-token"]').content
const editor = byId('editor')
const pages = document.querySelectorAll('nav button')
const scheme = matchMedia('(prefers-color-scheme: dark)')
let config
let statusData
let page = 'overview'
let polling = false
let saving = false
const testing = new Set()
const testResults = new Map()
const testModels = new Map()

function setTheme() {
  const theme = location.hash.slice(1)
  document.documentElement.dataset.theme = ['light', 'dark'].includes(theme) ? theme : scheme.matches ? 'dark' : 'light'
}

function uid() {
  return crypto.getRandomValues(new Uint32Array(4)).join('-')
}

function element(tag, className, text = '') {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}

function button(text, onClick, className = '') {
  const control = element('button', className, text)
  control.onclick = onClick
  return control
}

function describe(title, detail) {
  const group = element('div', 'description')
  group.append(element('strong', '', title), element('div', 'muted', detail))
  return group
}

function message(target, text) {
  byId(target).textContent = text
  byId(target).hidden = !text
}

async function request(route, method = 'GET', data) {
  const headers = { 'X-RetryHub-Token': token }
  if (data) headers['Content-Type'] = 'application/json'
  const response = await fetch(`api/${route}`, { method, headers, body: JSON.stringify(data), cache: 'no-store' })
  if (!response.ok) throw new Error((await response.json()).error)
  return response.json()
}

async function change(route, data) {
  if (saving) return
  saving = true
  const target = editor.open ? 'save-error' : 'error'
  message(target, '')
  const surface = editor.open ? editor : document.querySelector('main')
  surface.inert = true
  try {
    if (route === 'config') {
      config = await request('config', 'PUT', data)
      editor.close()
      render()
    }
    if (route === 'enabled') {
      config = await request(route, 'POST', data)
      render()
    }
    if (!['config', 'enabled'].includes(route)) await request(route, 'POST', data)
    refresh()
  } catch (error) {
    message(target, error.message)
  } finally {
    surface.inert = false
    saving = false
  }
}

function edit(title, template, onSave, onDelete) {
  byId('heading').textContent = title
  byId('fields').replaceChildren(byId(template).content.cloneNode(true))
  const modifiesProvider = template === 'provider-form' ? Boolean(onDelete) : page === 'rules' && template !== 'limit-form' && scopeProvider()
  byId('change-note').hidden = !modifiesProvider || !statusData?.active.some(task => task.state !== '接收中')
  message('save-error', '')
  byId('save').textContent = '保存'
  byId('save').onclick = () => {
    if (template === 'provider-form' && !byId('manual').hidden) importKeys()
    for (const input of byId('fields').querySelectorAll('input,textarea,select')) {
      if (input.closest('[hidden]') || input.validity.valid) continue
      const advanced = input.closest('details')
      if (advanced) advanced.open = true
      input.reportValidity()
      return
    }
    onSave()
  }
  byId('remove').hidden = !onDelete
  byId('remove').textContent = '删除'
  byId('remove').onclick = () => {
    byId('remove').textContent = '确认删除'
    byId('remove').onclick = onDelete
  }
  editor.showModal()
  byId('fields').scrollTop = 0
}

function saveProviders(providers) {
  return change('config', { ...config, providers })
}

function addKey(key = {}) {
  const row = byId('key-row').content.firstElementChild.cloneNode(true)
  row.dataset.id = key.id || uid()
  const name = row.querySelector('.label')
  const names = new Set(Array.from(byId('key-list').querySelectorAll('.label'), input => input.value))
  let number = 1
  while (names.has(`Key ${number}`)) number++
  name.value = key.label || `Key ${number}`
  row.querySelector('.group').value = key.group ?? ''
  row.querySelector('.enabled').checked = key.enabled ?? true
  const secret = row.querySelector('.secret')
  secret.required = !key.id
  secret.classList.toggle('new', !key.id)
  if (key.id) secret.placeholder = `${key.hint} · 留空不换`
  if (key.secret) secret.value = key.secret
  row.querySelector('button').onclick = () => row.remove()
  byId('key-list').append(row)
  return secret
}

function importKeys() {
  const secrets = byId('batch-input').value.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (!secrets.length) return
  const unused = byId('key-list').querySelector('.secret.new:placeholder-shown')
  if (unused) unused.closest('.key-row').remove()
  for (const secret of secrets) addKey({ secret, group: byId('batch-group').value.trim() })
  byId('batch-input').value = ''
  byId('batch-area').hidden = true
}

function readKey(row) {
  const secret = row.querySelector('.secret').value.trim()
  return {
    id: row.dataset.id,
    label: row.querySelector('.label').value.trim(),
    group: row.querySelector('.group').value.trim(),
    enabled: row.querySelector('.enabled').checked,
    ...(secret && { secret }),
  }
}

async function showTargets(keys) {
  const list = byId('target-list')
  const choices = byId('account-list')
  const search = byId('find-account')
  const save = byId('save')
  choices.textContent = '正在读取 Magpie 已启用的账号和 Key…'
  save.disabled = true
  const accounts = await request('accounts').catch(error => {
    choices.textContent = `读取失败：${error.message}`
    return []
  })
  if (!list.isConnected) return
  save.disabled = false
  const available = new Map(accounts.map(account => [account.pin, account]))
  const selected = new Map()
  const checks = new Map()

  function updateOrder() {
    for (const row of list.children) {
      row.querySelector('.up').disabled = row === list.firstElementChild
      row.querySelector('.down').disabled = row === list.lastElementChild
    }
  }

  function addTarget(account, key) {
    const row = byId('target-row').content.firstElementChild.cloneNode(true)
    const pin = account?.pin ?? key.pin
    const label = account?.label ?? key.label
    const model = row.querySelector('.model')
    const previous = list.lastElementChild?.querySelector('.model').value.split('/').slice(1).join('/')
    row.dataset.id = key?.id ?? uid()
    row.dataset.pin = pin
    row.querySelector('.enabled').checked = key?.enabled ?? true
    row.querySelector('.check span').textContent = label
    row.querySelector('.group').value = key?.group ?? ''
    for (const item of account?.models ?? []) {
      const match = key ? key.model === item.id : item.id === `${account.provider}/${previous}`
      model.add(new Option(item.id, item.id, false, match))
    }
    if (key && !account?.models.some(item => item.id === key.model)) {
      model.add(new Option(`${key.model}（Magpie 不可用）`, key.model, false, true))
      model.classList.add('waiting')
      model.onchange = () => model.classList.toggle('waiting', model.value === key.model)
    }
    const up = row.querySelector('.up')
    const down = row.querySelector('.down')
    up.setAttribute('aria-label', `上移 ${label}`)
    down.setAttribute('aria-label', `下移 ${label}`)
    up.onclick = () => { row.previousElementSibling.before(row); updateOrder() }
    down.onclick = () => { row.nextElementSibling.after(row); updateOrder() }
    row.querySelector('.delete').onclick = () => {
      row.remove()
      selected.delete(pin)
      if (checks.has(pin)) checks.get(pin).checked = false
      updateOrder()
    }
    list.append(row)
    selected.set(pin, row)
  }

  for (const key of keys) addTarget(available.get(key.pin), key)
  updateOrder()
  if (!accounts.length) {
    if (choices.textContent.startsWith('正在')) choices.textContent = '没有可用目标，请在 Magpie 中启用账号或 Key 并刷新模型。'
    return
  }
  choices.replaceChildren()
  for (const account of accounts) {
    const label = element('label', 'check')
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.checked = selected.has(account.pin)
    check.onchange = () => {
      if (!check.checked) return selected.get(account.pin).querySelector('.delete').click()
      addTarget(account)
      updateOrder()
    }
    label.append(check, element('span', '', account.label))
    checks.set(account.pin, check)
    choices.append(label)
  }
  search.oninput = () => {
    const query = search.value.trim().toLowerCase()
    for (const account of accounts) {
      const match = account.label.toLowerCase().includes(query) || account.models.some(model => model.id.toLowerCase().includes(query))
      checks.get(account.pin).parentElement.hidden = !match
    }
  }
}

function editProvider(provider, managed = provider?.source === 'magpie') {
  const current = provider || { id: uid(), protocol: 'responses', models: [], concurrency: 4, priority: 1, rotation: 'round-robin', enabled: true }
  const title = managed ? '轮询组' : '提供商'
  const reported = new Map(Object.entries(current.modelInfo ?? {}))
  edit((provider ? '编辑' : '添加') + title, 'provider-form', () => {
    const keys = managed ? Array.from(byId('target-list').children, row => ({
      id: row.dataset.id, pin: row.dataset.pin, model: row.querySelector('.model').value,
      enabled: row.querySelector('.enabled').checked, group: row.querySelector('.group').value.trim(),
    })) : Array.from(byId('key-list').children, readKey)
    if (!keys.length) return message('save-error', managed ? '请从 Magpie 至少选择一个目标。' : '请添加至少一个 Key。')
    const modelMap = Object.create(null)
    const modelInfo = Object.create(null)
    const effortOverrides = Object.create(null)
    for (const row of byId('model-map').children) {
      const alias = row.querySelector('.mapping-alias').value.trim()
      const model = row.querySelector('.mapping-model').value.trim()
      if (!alias || !model) return message('save-error', '请填写调用名称和上游模型 ID。')
      modelMap[alias] ??= []
      if (modelMap[alias].includes(model)) return message('save-error', `重复映射：${alias} → ${model}。请移除重复行。`)
      modelMap[alias].push(model)
      if (reported.has(model)) modelInfo[model] = reported.get(model)
      const mode = row.querySelector('.thinking-mode').value
      if (mode === 'auto') continue
      const levels = mode === 'off' ? [] : Array.from(row.querySelectorAll('.efforts input:checked'), input => input.value)
      if (mode === 'manual' && !levels.length) {
        row.querySelector('.efforts input').focus()
        row.oninput = () => message('save-error', '')
        return message('save-error', `请为 ${alias} → ${model} 至少选择一个思考档位。`)
      }
      effortOverrides[`${alias}/${model}`] = levels
    }
    if (!managed && !Object.keys(modelMap).length) return message('save-error', '请添加至少一条模型映射。')
    const updated = {
      ...current, keys,
      name: byId('name').value.trim(),
      protocol: managed ? 'auto' : byId('protocol').value,
      retryInterval: Number(byId('group-interval').value),
      rotation: byId('rotation').value,
      concurrency: byId('concurrency').valueAsNumber,
      enabled: byId('enabled').checked,
      ...(managed ? { source: 'magpie', models: [byId('alias').value.trim()], pool: byId('name').value.trim() } : {
        baseUrl: byId('base-url').value.trim(),
        modelMap, models: Object.keys(modelMap), modelInfo, effortOverrides,
        pool: byId('pool').value.trim(), priority: byId('priority').valueAsNumber,
      }),
    }
    saveProviders(provider ? config.providers.map(item => item === provider ? updated : item) : [...config.providers, updated])
  }, provider && (() => saveProviders(config.providers.filter(item => item !== provider))))
  byId('enabled').checked = current.enabled
  byId('base-url').value = current.baseUrl || ''
  byId('pool-options').replaceChildren(...Array.from(new Set(config.providers.map(item => item.pool || (item.source === 'magpie' ? item.name : '')).filter(Boolean)), pool => new Option(pool, pool)))
  byId('group-interval').placeholder = `跟随全局（${config.retryInterval} 秒）`
  byId('group-interval').value = current.retryInterval || ''
  for (const field of ['name', 'protocol', 'rotation', 'concurrency', 'pool', 'priority']) byId(field).value = current[field] ?? ''
  if (managed) {
    byId('manual').hidden = true
    byId('targets').hidden = false
    byId('discovery').hidden = true
    byId('pool-note').hidden = true
    byId('protocol-note').hidden = false
    for (const field of ['protocol', 'base-url', 'pool', 'priority']) byId(field).parentElement.hidden = true
    byId('models-label').hidden = true
    byId('name').placeholder = '轮询组名称'
    const alias = byId('alias')
    alias.parentElement.hidden = false
    alias.value = current.models[0] ?? ''
    alias.oninput = () => { byId('alias-note').textContent = `调用模型：retryhub/${alias.value.trim() || 'gpt-main'}` }
    alias.oninput()
    return showTargets(current.keys ?? [])
  }
  for (const alias of current.models) {
    for (const model of current.modelMap[alias]) mappingRow(alias, model, reported, current.effortOverrides?.[`${alias}/${model}`])
  }
  byId('discovery').hidden = false
  const address = byId('base-url')
  const refreshThinking = () => {
    for (const model of byId('model-map').querySelectorAll('.mapping-model')) model.oninput()
  }
  address.addEventListener('input', () => {
    reported.clear()
    refreshThinking()
    byId('model-picker-label').hidden = true
    byId('add-model').hidden = true
    message('discover-result', '')
  })
  if (provider) {
    const existing = provider.keys.map(addKey)
    byId('url-note').hidden = false
    byId('replace-note').hidden = false
    byId('base-url').oninput = () => {
      const changed = byId('base-url').value.trim().replace(/\/+$/, '') !== provider.baseUrl.replace(/\/+$/, '')
      byId('replace-note').hidden = changed
      byId('url-note').classList.toggle('waiting', changed)
      existing.forEach((secret, index) => {
        secret.required = changed
        secret.placeholder = changed ? '重新输入 Key' : `${provider.keys[index].hint} · 留空不换`
      })
    }
  }
  if (!provider) addKey()
  byId('add-key').onclick = () => addKey().focus()
  byId('add-mapping').onclick = event => {
    event.preventDefault()
    mappingRow('', '', reported).querySelector('.mapping-alias').focus()
  }
  byId('batch').onclick = () => {
    byId('batch-area').hidden = !byId('batch-area').hidden
    if (byId('batch-area').hidden) byId('batch-input').value = ''
    if (!byId('batch-area').hidden) byId('batch-input').focus()
  }
  byId('batch-apply').onclick = importKeys
  const discover = byId('discover')
  discover.onclick = async () => {
    const result = byId('discover-result')
    message('discover-result', '')
    const key = byId('key-list').firstElementChild
    const baseUrl = address.value.trim()
    if (!baseUrl || !key || !key.querySelector('.secret').validity.valid) return message('discover-result', '请先填写接口地址和一个 API Key。')
    const secret = key.querySelector('.secret').value.trim()
    discover.disabled = true
    result.textContent = '正在读取模型列表…'
    result.hidden = false
    try {
      const found = await request('discover', 'POST', { baseUrl, secret, providerId: current.id, keyId: key.dataset.id, protocol: byId('protocol').value })
      if (!result.isConnected || address.value.trim() !== baseUrl) return
      if (!found.ok) return message('discover-result', found.error)
      reported.clear()
      for (const [model, info] of Object.entries(found.modelInfo)) reported.set(model, info)
      refreshThinking()
      const choices = byId('model-picker')
      choices.replaceChildren(...found.models.map(model => new Option(model, model)))
      byId('model-picker-label').hidden = !found.models.length
      byId('add-model').hidden = !found.models.length
      if (found.protocol === 'gemini') byId('protocol').value = 'gemini'
      const format = { gemini: 'Gemini', messages: 'Messages', 'openai-compatible': 'OpenAI 兼容' }[found.protocol]
      result.textContent = `已读取 ${found.models.length} 个模型（${format}列表）。保存后点「测试」验证推理协议。`
    } catch (error) {
      if (result.isConnected && address.value.trim() === baseUrl) message('discover-result', error.message)
    } finally {
      discover.disabled = false
    }
  }
  byId('add-model').onclick = () => {
    const model = byId('model-picker').value
    if (!Array.from(byId('model-map').children).some(row => row.querySelector('.mapping-model').value.trim() === model)) mappingRow(model, model, reported)
  }
}

function mappingRow(alias, model, reported, override) {
  const row = byId('mapping-row').content.firstElementChild.cloneNode(true)
  row.querySelector('.mapping-alias').value = alias
  const modelInput = row.querySelector('.mapping-model')
  modelInput.value = model
  row.querySelector('button').onclick = () => row.remove()
  const mode = row.querySelector('.thinking-mode')
  const choices = row.querySelector('.efforts')
  const note = row.querySelector('.thinking-note')
  if (override) mode.value = override.length ? 'manual' : 'off'
  mode.onchange = () => {
    choices.hidden = mode.value !== 'manual'
    note.hidden = mode.value !== 'auto'
  }
  modelInput.oninput = () => {
    const info = reported.get(modelInput.value.trim())
    note.textContent = info?.efforts.length ? `上游档位：${info.efforts.join('、')}` : '未上报档位，按模型 ID 识别'
    if (info?.reasoning === false) note.textContent = '上游标记为不支持思考'
    const selected = choices.childElementCount ? Array.from(choices.querySelectorAll(':checked'), input => input.value) : override ?? []
    const levels = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', ...info?.efforts ?? [], ...selected])
    choices.replaceChildren(...Array.from(levels, level => {
      const label = element('label', 'check')
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.value = level
      input.checked = selected.includes(level)
      label.append(input, level)
      return label
    }))
  }
  modelInput.oninput()
  mode.onchange()
  byId('model-map').append(row)
  return row
}

function providerPanel(provider) {
  const panel = element('article', 'panel')
  const header = element('div', 'row provider')
  const mode = provider.rotation === 'round-robin' ? '每次轮换' : '失败切换'
  const protocol = { auto: '自动协议', responses: 'Responses', chat: 'Chat Completions', messages: 'Messages', gemini: 'Gemini' }[provider.protocol]
  const detail = [protocol, mode, provider.retryInterval ? `重试间隔 ${provider.retryInterval} 秒` : `跟随全局 ${config.retryInterval} 秒`, `并发 ${provider.concurrency}`]
  if (provider.pool) detail.push(`池：${provider.pool} · 优先级 ${provider.priority}`)
  const info = describe(provider.enabled ? provider.name : `${provider.name}（未启用）`, detail.join(' · '))
  const mappings = provider.source === 'magpie' ? [] : provider.models.flatMap(alias => provider.modelMap[alias].map(targetModel => ({ alias, targetModel })))
  const choices = mappings.map(item => `${item.alias} → ${item.targetModel}`)
  info.append(element('div', 'models', choices.length ? choices.join('、') : `retryhub/${provider.models[0]}`))
  const selector = element('select', 'test-model')
  if (mappings.length > 1) {
    const label = element('label', 'muted', '单 Key 测试模型')
    selector.append(...choices.map(choice => new Option(choice, choice)))
    if (choices.includes(testModels.get(provider.id))) selector.value = testModels.get(provider.id)
    selector.onchange = () => testModels.set(provider.id, selector.value)
    label.append(selector)
    info.append(label)
  }
  const actions = element('div', 'actions')
  actions.append(button('规则', () => showPage('rules', provider.id)), button('编辑', () => editProvider(provider)))
  header.append(info, actions)
  panel.append(header)
  for (const key of provider.keys) {
    const row = element('div', 'row key')
    row.dataset.id = key.id
    const label = element('div', 'key-label', key.label)
    label.append(element('code', '', key.model ?? key.hint))
    const state = element('div', 'state', '读取中…')
    if (!provider.enabled || !key.enabled) state.textContent = '未启用'
    const resume = button('恢复', () => change('resume', { id: key.id }), 'resume')
    resume.title = '解除暂停，不清除上游冷却时间'
    resume.hidden = true
    const controls = element('div', 'actions')
    const test = button(testing.has(key.id) ? '测试中…' : '测试', () => testTarget(provider, key, mappings[selector.selectedIndex]), 'test')
    test.disabled = testing.has(key.id) || !config.enabled || !provider.enabled || !key.enabled
    test.title = '只发送一次小请求，最多等待 15 秒，不重试'
    controls.append(test, resume)
    row.append(label, element('span', 'muted', key.group ? `额度组：${key.group}` : '独立额度'), state, controls)
    const result = element('div', 'test-result', testResults.get(key.id) ?? '')
    result.hidden = !result.textContent
    result.setAttribute('role', 'status')
    row.append(result)
    panel.append(row)
  }
  return panel
}

async function testTarget(provider, key, mapping) {
  testing.add(key.id)
  testResults.set(key.id, '正在测试，最多等待 15 秒；不会重试。')
  renderProviders()
  renderStatus()
  try {
    const result = await request('test', 'POST', { providerId: provider.id, keyId: key.id, ...mapping })
    const details = [result.targetModel, result.status && `HTTP ${result.status}`, result.code, result.error].filter(Boolean).join(' · ')
    testResults.set(key.id, result.ok ? `测试成功 · ${result.targetModel}` : `测试未成功${details ? ` · ${details}` : ''}`)
  } catch (error) {
    testResults.set(key.id, `测试未成功 · ${error.message}`)
  } finally {
    testing.delete(key.id)
    if (page === 'providers') {
      renderProviders()
      renderStatus()
    }
  }
}

async function testGateway() {
  const selector = byId('gateway-alias')
  const alias = selector.value
  selector.disabled = true
  byId('gateway-test').disabled = true
  message('gateway-result', `正在通过 Magpie 测试 retryhub/${alias}，最多等待 15 秒。`)
  try {
    const result = await request('test', 'POST', { gateway: true, alias })
    const details = [result.ok ? '网关测试成功' : '网关测试未成功', `retryhub/${alias}`, result.provider, result.key, result.targetModel, result.status && `HTTP ${result.status}`, result.error]
    message('gateway-result', details.filter(Boolean).join(' · '))
  } catch (error) {
    message('gateway-result', `网关测试未成功 · ${error.message}`)
  } finally {
    selector.disabled = false
    byId('gateway-test').disabled = !config.enabled
  }
}

function renderProviders() {
  byId('provider-list').replaceChildren(...config.providers.map(providerPanel))
  if (!config.providers.length) {
    const empty = describe('还没有轮询组', '选择 Magpie 已有的账号和 Key，或手动添加提供商。')
    empty.classList.add('panel', 'empty')
    byId('provider-list').append(empty)
  }
}

function editLimits() {
  edit('重试设置', 'limit-form', () => change('config', {
    ...config, retryInterval: byId('retry-interval').valueAsNumber, maxRetries: byId('max-retries').valueAsNumber, maxWait: byId('max-wait').valueAsNumber,
  }))
  byId('retry-interval').value = config.retryInterval
  byId('max-retries').value = config.maxRetries
  byId('max-wait').value = config.maxWait
}

function scopeProvider() {
  return config.providers.find(provider => provider.id === byId('scope').value)
}

function saveRules(rules) {
  const scope = scopeProvider()
  if (!scope) return change('config', { ...config, rules })
  return saveProviders(config.providers.map(provider => provider === scope ? { ...provider, rules } : provider))
}

function switchScope() {
  if (!scopeProvider().rules) return saveRules(config.rules)
  edit('恢复全局规则', 'inherit-form', () => saveRules(undefined))
  byId('save').textContent = '确认恢复'
}

function ruleOptions() {
  const network = byId('field').value === 'network'
  const action = byId('action').value
  const noWait = action === 'pause' || action === 'return'
  const useDefault = byId('mode').value === 'default'
  const sequence = byId('mode').value === 'sequence'
  byId('value').parentElement.hidden = network
  byId('value').placeholder = ['status', 'code', 'type'].includes(byId('field').value) ? '多个值用逗号分隔' : '匹配错误消息，不区分大小写'
  byId('mode').parentElement.hidden = noWait
  for (const field of ['cap', 'jitter']) byId(field).parentElement.hidden = noWait || useDefault
  byId('seconds').parentElement.hidden = noWait || sequence || useDefault
  byId('sequence').parentElement.hidden = noWait || !sequence
  byId('max-retries').parentElement.hidden = action === 'return'
  byId('time-note').hidden = noWait
}

function editRule(rules, rule) {
  const current = rule || { id: uid(), enabled: true, field: 'status', value: '', action: 'rotate', mode: 'default', seconds: config.retryInterval, cap: 300, sequence: [], jitter: false, maxRetries: 0 }
  edit(rule ? '编辑规则' : '添加规则', 'rule-form', () => {
    const field = byId('field').value
    const value = byId('value').value.trim()
    const action = byId('action').value
    const waits = action === 'retry' || action === 'rotate'
    const mode = waits ? byId('mode').value : current.mode
    const updated = {
      id: current.id,
      enabled: byId('enabled').checked,
      field, action, mode,
      value: ['status', 'code', 'type'].includes(field) ? value.replaceAll('，', ',') : value,
      seconds: waits && mode !== 'sequence' && mode !== 'default' ? byId('seconds').valueAsNumber : current.seconds,
      cap: waits && mode !== 'default' ? byId('cap').valueAsNumber : current.cap,
      sequence: waits && mode === 'sequence' ? byId('sequence').value.split(/[,，\s]+/).filter(Boolean).map(Number) : current.sequence,
      jitter: waits ? byId('jitter').checked : current.jitter,
      maxRetries: action === 'return' ? current.maxRetries : byId('max-retries').valueAsNumber,
    }
    saveRules(rule ? rules.map(item => item === rule ? updated : item) : [...rules, updated])
  }, rule && (() => saveRules(rules.filter(item => item !== rule))))
  for (const field of ['field', 'value', 'action', 'mode', 'seconds', 'cap']) byId(field).value = current[field]
  byId('mode').querySelector('[value="default"]').textContent = `跟随默认间隔（${scopeProvider()?.retryInterval || config.retryInterval} 秒）`
  for (const field of ['enabled', 'jitter']) byId(field).checked = current[field]
  for (const field of ['field', 'action', 'mode']) byId(field).onchange = ruleOptions
  byId('sequence').value = current.sequence.join(', ')
  byId('max-retries').value = current.maxRetries
  ruleOptions()
}

function ruleRow(rule, index, rules, inherited) {
  const row = element('div', 'row rule')
  const field = byId('rule-form').content.querySelector(`#field option[value="${rule.field}"]`).textContent
  const details = [byId('rule-form').content.querySelector(`#action option[value="${rule.action}"]`).textContent]
  if (['retry', 'rotate'].includes(rule.action)) {
    const mode = byId('rule-form').content.querySelector(`#mode option[value="${rule.mode}"]`).textContent
    const duration = rule.mode === 'sequence' ? rule.sequence.join(' → ') : rule.seconds
    details.push(`${mode} ${rule.mode === 'default' ? scopeProvider()?.retryInterval || config.retryInterval : duration} 秒`)
  }
  if (rule.action !== 'return') details.push(rule.maxRetries ? `最多 ${rule.maxRetries} 次` : '次数不限')
  const title = rule.value ? `${field}：${rule.value}` : field
  const info = describe(rule.enabled ? title : `已停用 · ${title}`, details.join(' · '))
  info.title = title
  if (!rule.enabled) info.classList.add('muted')
  row.append(info)
  if (inherited) return row
  const actions = element('div', 'actions')
  for (const offset of [-1, 1]) {
    const next = index + offset
    const move = button(offset < 0 ? '↑' : '↓', () => {
      const updated = [...rules]
      updated.splice(index, 1)
      updated.splice(next, 0, rule)
      saveRules(updated)
    }, 'arrow')
    move.disabled = next < 0 || next >= rules.length
    move.title = offset < 0 ? '上移' : '下移'
    move.setAttribute('aria-label', `${move.title}第 ${index + 1} 条规则`)
    actions.append(move)
  }
  actions.append(button('编辑', () => editRule(rules, rule)))
  row.append(actions)
  return row
}

function renderRules(scope) {
  byId('limits').textContent = [`默认每 ${config.retryInterval} 秒重试`, config.maxWait ? `最多等待 ${config.maxWait} 秒` : '等待时长不限', config.maxRetries ? `最多重试 ${config.maxRetries} 次` : '重试次数不限'].join(' · ')
  const options = config.providers.map(provider => new Option(provider.name, provider.id, false, provider.id === scope))
  byId('scope').replaceChildren(new Option('全局规则', ''), ...options)
  const provider = scopeProvider()
  const inherited = Boolean(provider && !provider.rules)
  const rules = provider?.rules || config.rules
  byId('inherit').hidden = !provider
  byId('inherit').textContent = inherited ? '复制为独立规则' : '恢复全局规则'
  byId('add-rule').hidden = inherited
  byId('add-rule').onclick = () => editRule(rules)
  const effect = provider ? '修改独立规则会停止相关的待响应请求。' : '全局规则仅对新请求生效。'
  byId('rule-note').textContent = (inherited ? '正在使用全局规则。' : '') + '从上到下匹配，首条命中即生效；未命中直接返回。' + effect
  byId('rule-list').replaceChildren(...rules.map((rule, index) => ruleRow(rule, index, rules, inherited)))
  if (!rules.length) byId('rule-list').append(element('p', 'empty', '未设置规则，错误会原样返回。'))
}

function secondsLeft(until) {
  return Math.max(0, Math.ceil((until - Date.now()) / 1000))
}

function renderKeyStates() {
  const keys = new Map(statusData.keys.map(key => [key.id, key]))
  for (const row of byId('provider-list').querySelectorAll('.key')) {
    const state = row.querySelector('.state')
    const key = keys.get(row.dataset.id)
    if (!key || state.textContent === '未启用') continue
    const left = secondsLeft(key.until)
    const label = key.unavailable ? 'Magpie 不可用' : key.paused ? '已暂停' : left ? `冷却 ${left} 秒` : '可用'
    state.textContent = key.active ? `${label} · 使用中 ${key.active}` : label
    state.className = `state ${key.unavailable || key.paused ? 'paused' : left ? 'waiting' : 'available'}`
    state.title = left ? key.cooldownSource : ''
    row.querySelector('.resume').hidden = !key.paused
    row.querySelector('.test').disabled = !config.enabled || testing.has(row.dataset.id) || key.unavailable || key.paused || Boolean(left)
  }
}

function requestRow(item) {
  const row = element('details', 'row request')
  row.dataset.id = item.id
  const header = element('summary', 'request-head')
  const result = [item.status, item.code].filter(Boolean).join(' · ')
  const source = [item.provider, item.key, result].filter(Boolean).join(' · ')
  const info = describe(`${item.model} · ${item.client}`, source)
  if (page === 'history') {
    const clock = element('time', 'muted', localTime(item.time))
    clock.title = new Date(item.time).toLocaleString('zh-CN')
    const target = [item.provider, item.key, item.targetModel].filter(Boolean).join(' / ')
    info.lastChild.textContent = target || '未发送上游'
    const outcome = element('span', `outcome ${item.result}`, item.test ? `测试 · ${item.action}` : item.action)
    header.append(clock, info, element('span', 'muted', `${item.attempts} 次 · ${durationText(item.time - item.startedAt)}`), outcome)
    row.ontoggle = () => {
      if (!row.open) return
      row.ontoggle = null
      const timeline = element('ol', 'timeline')
      row.append(timeline)
      loadEvents(item.id, timeline, 0)
    }
  }
  if (page === 'active') {
    const left = secondsLeft(item.until)
    const duration = Math.floor((Date.now() - item.startedAt) / 1000)
    const progress = describe(left ? `${item.state} · ${left} 秒` : item.state, `已尝试 ${item.attempts} 次 · ${duration} 秒`)
    const stop = button('停止', () => change('stop', { id: item.id }), 'danger')
    stop.dataset.id = item.id
    header.append(info, progress, stop)
  }
  const detail = element('dl', 'request-detail')
  const fields = [
    ['客户端', item.client], ['客户端标识', item.callerAgent],
    [/^magpie(?:[\/\s]|$)/i.test(item.userAgent) ? '网关 UA（非原始客户端 UA）' : '收到的 UA', item.userAgent],
    ['转发链路', item.via], ['插件入口', `${item.protocol} · ${item.path}`], ['实际模型', item.targetModel],
    ['状态码', item.status], ['错误类型', item.type], ['错误码', item.code], ['错误详情', item.error], ['命中规则', item.rule],
    ['等待来源', item.waitReason], ['目标轨迹', page === 'active' && item.trace.join(' → ')],
  ]
  for (const [label, value] of fields) {
    if (!value) continue
    detail.append(element('dt', '', label), element('dd', '', value))
  }
  row.append(header, detail)
  return row
}

function renderPower() {
  byId('power-state').textContent = config.enabled ? '助手已启用' : '助手已停用'
  byId('power-state').className = config.enabled ? 'available' : 'paused'
  byId('power-toggle').disabled = false
  byId('power-toggle').textContent = config.enabled ? '停用助手' : '启用助手'
  byId('power-toggle').className = config.enabled ? 'danger' : 'primary'
  byId('power-note').hidden = config.enabled
}

function renderStatus() {
  if (!statusData) return
  renderPower()
  byId('count').textContent = statusData.active.length ? ` ${statusData.active.length}` : ''
  message('records-error', statusData.records.error)
  if (page === 'overview' || page === 'history') return loadReport()
  if (page === 'settings') return renderRetention()
  if (page === 'providers') {
    byId('refresh-note').hidden = !statusData.needsRefresh
    const selector = byId('gateway-alias')
    const aliases = statusData.aliases
    byId('gateway').hidden = !aliases.length
    if (selector.options.length !== aliases.length || aliases.some((alias, index) => selector.options[index].value !== alias)) {
      const selected = selector.value
      selector.replaceChildren(...aliases.map(alias => new Option(`retryhub/${alias}`, alias)))
      if (aliases.includes(selected)) selector.value = selected
    }
    byId('gateway-test').disabled = !config.enabled || selector.disabled
    return renderKeyStates()
  }
  if (page === 'rules') return
  const list = byId(`${page}-list`)
  const expanded = new Set(Array.from(list.querySelectorAll('details[open]'), row => row.dataset.id))
  const selected = document.activeElement.dataset.id
  list.replaceChildren(...statusData[page].map(requestRow))
  for (const row of list.querySelectorAll('details')) row.open = expanded.has(row.dataset.id)
  if (selected) Array.from(list.querySelectorAll('button')).find(control => control.dataset.id === selected)?.focus({ preventScroll: true })
  if (!list.childElementCount) list.append(element('p', 'empty', '当前没有运行中的请求'))
}

function render(scope = byId('scope').value) {
  byId('loading').hidden = true
  renderPower()
  for (const tab of pages) {
    const active = page === tab.dataset.page
    tab.setAttribute('aria-pressed', String(active))
    byId(tab.dataset.page).hidden = !active
  }
  if (page === 'providers') renderProviders()
  if (page === 'rules') renderRules(scope)
  renderStatus()
}

function showPage(next, scope = '') {
  if (!config) return
  reportKey = ''
  page = next
  message('report-error', '')
  message('saved', '')
  message('error', '')
  render(scope)
}

async function refresh() {
  if (polling || document.hidden) return
  polling = true
  try {
    if (!config) {
      config = await request('config')
      render()
    }
    const next = await request('status?brief=1')
    if (next.revision !== config.revision && !saving) {
      config.enabled = next.enabled
      if (!editor.open) {
        config = await request('config')
        render()
      }
    }
    statusData = next
    message('offline', '')
    renderStatus()
  } catch (error) {
    message('offline', `刷新失败，正在重连：${error.message}`)
  } finally {
    polling = false
  }
}

editor.onclose = () => {
  byId('fields').replaceChildren()
  byId('save').disabled = false
  byId('save').onclick = null
  byId('remove').onclick = null
}
editor.oncancel = event => { if (saving) event.preventDefault() }
byId('cancel').onclick = () => editor.close()
byId('add-provider').onclick = () => editProvider()
byId('gateway-test').onclick = testGateway
byId('gateway-alias').onchange = () => message('gateway-result', '')
byId('add-group').onclick = () => editProvider(undefined, true)
byId('edit-limits').onclick = editLimits
byId('scope').onchange = () => renderRules(byId('scope').value)
byId('inherit').onclick = switchScope
byId('power-toggle').onclick = () => change('enabled', { enabled: !config.enabled })
for (const tab of pages) tab.onclick = () => showPage(tab.dataset.page)
window.addEventListener('hashchange', setTheme)
scheme.addEventListener('change', setTheme)
document.addEventListener('visibilitychange', refresh)
setupReports()
setTheme()
refresh()
setInterval(refresh, 1500)
