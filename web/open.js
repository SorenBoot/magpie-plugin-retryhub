magpie.ready.then(async () => {
  const address = magpie.service || `http://127.0.0.1:${Number((await magpie.options.get()).port) || 3478}/`
  location.replace(`${address}#${magpie.theme.dark ? "dark" : "light"}`)
}).catch(() => {
  document.body.textContent = "无法打开管理页，请检查 Magpie 插件状态。"
})
