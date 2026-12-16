import { expect, test } from '@playwright/test'

test.use({ viewport: { width: 360, height: 740 } })

test('APK settings can import, group and enable local scripts and retain choices after reopening', async ({ page }) => {
  await page.route('**/*', (route) => {
    const { hostname } = new URL(route.request().url())
    return ['localhost', '127.0.0.1'].includes(hostname) ? route.continue() : route.abort()
  })
  await page.routeWebSocket(/.*/, socket => socket.close())
  await page.addInitScript(() => {
    if (window !== window.top) return
    localStorage.setItem('gameTokens', JSON.stringify([{
      id: 'script-test-account', name: '脚本测试账号', importMethod: 'bin', token: '',
    }]))
    localStorage.setItem('selectedTokenId', 'script-test-account')
    const scripts = [
      '// ==UserScript==\n// @name 界面验证脚本\n',
      '// @version 1.2.3\n// ==/UserScript==\nthrow new Error("never run on settings page")',
    ]
    let chunk = 0
    const methods = {
      App: ['getInfo', 'minimizeApp'],
      AndroidUi: ['setWindowSurface'],
      SystemBars: ['setStyle'],
      StatusBar: ['setStyle', 'setBackgroundColor', 'setOverlaysWebView'],
      Keyboard: ['hide', 'setResizeMode'],
      Network: ['getStatus'],
      ScriptFilePicker: ['pick', 'readChunk', 'finish'],
      CapacitorUpdater: ['notifyAppReady'],
      SplashScreen: ['hide'],
    }
    window.androidBridge = { postMessage() {} }
    window.scriptPickerCalls = []
    window.Capacitor = {
      PluginHeaders: Object.entries(methods).map(([name, calls]) => ({
        name,
        methods: [
          { name: 'addListener', rtype: 'callback' },
          { name: 'removeListener', rtype: 'promise' },
          ...calls.map(name => ({ name, rtype: 'promise' })),
        ],
      })),
      async nativePromise(plugin, method) {
        if (plugin === 'Network' && method === 'getStatus') return { connected: true, connectionType: 'wifi' }
        if (plugin !== 'ScriptFilePicker') return undefined
        window.scriptPickerCalls.push(method)
        if (method === 'pick') {
          chunk = 0
          return { files: [{ id: 'fixture', name: 'fixture.user.js' }] }
        }
        if (method === 'readChunk') {
          const data = btoa(String.fromCharCode(...new TextEncoder().encode(scripts[chunk++])))
          return { data, done: chunk === scripts.length }
        }
        return undefined
      },
      async nativeCallback() { return 'listener' },
    }
  })

  await page.goto('/mobile/profile')
  await page.getByRole('button', { name: '管理脚本' }).click()
  const drawer = page.locator('.n-drawer')
  await expect(drawer).toBeVisible()
  await drawer.getByRole('button', { name: '导入脚本' }).click()
  const script = drawer.locator('.script-row').filter({ hasText: '界面验证脚本' })
  await expect(script).toContainText('1.2.3')
  const enabled = script.getByRole('switch', { name: '启用 界面验证脚本' })
  await expect(enabled).toHaveAttribute('aria-checked', 'false')
  expect(await page.evaluate(() => window.scriptPickerCalls)).toEqual(['pick', 'readChunk', 'readChunk', 'finish'])

  await enabled.click()
  await page.getByRole('button', { name: '启用', exact: true }).click()
  await expect(enabled).toHaveAttribute('aria-checked', 'true')
  await drawer.getByRole('button', { name: '新建分组' }).click()
  await drawer.getByRole('textbox', { name: '分组名称' }).fill('显示调整')
  await drawer.getByRole('button', { name: '保存', exact: true }).click()
  await expect(drawer.getByText('显示调整', { exact: true })).toBeVisible()
  await drawer.getByRole('textbox', { name: '搜索脚本' }).fill('missing')
  await expect(drawer.getByText('没有找到匹配的脚本')).toBeVisible()
  await drawer.getByRole('textbox', { name: '搜索脚本' }).clear()
  await drawer.getByRole('switch', { name: '本地脚本总开关' }).click()
  await expect(drawer.getByRole('switch', { name: '本地脚本总开关' })).toHaveAttribute('aria-checked', 'false')

  await page.reload()
  await page.getByRole('button', { name: '管理脚本' }).click()
  await expect(drawer.getByRole('switch', { name: '本地脚本总开关' })).toHaveAttribute('aria-checked', 'false')
  await expect(drawer.getByRole('switch', { name: '启用 界面验证脚本' })).toHaveAttribute('aria-checked', 'true')
  await expect(drawer.getByText('显示调整', { exact: true })).toBeVisible()
  await expect(page.locator('.mobile-bottom-nav .nav-item')).toHaveCount(5)
  expect(await drawer.locator('.script-library').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
})
