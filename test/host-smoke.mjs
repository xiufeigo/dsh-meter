import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { PassThrough, Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { apply, internals } from '../index.js'

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-meter-host-test-'))
const dataDir = path.join(tempRoot, 'meter-data')
const edgeUserDataDir = path.join(tempRoot, 'edge-user-data')
fs.mkdirSync(edgeUserDataDir, { recursive: true })

const origFetch = globalThis.fetch
const origWebSocket = globalThis.WebSocket

function makeMockHarness ({ providersInherited, providersOverride, envCreds = {} }) {
  const routes = new Map()
  const disposers = []
  const credMap = new Map(Object.entries(envCreds))

  const ctx = {
    get (name) {
      if (name === 'configEditor') {
        return {
          configuration: () => [{
            entry: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' },
            inherited: { providers: providersInherited },
            override: { providers: providersOverride },
          }],
        }
      }
      if (name === 'credentials') {
        return {
          resolve: async (nameOrRef) => {
            const k = String(nameOrRef)
            const v = credMap.get(k)
            return typeof v === 'string' && v.length > 0 ? { value: v } : null
          },
          // The real seam refuses an empty value ("an empty stored value is
          // absent") and makes removal `unset`. A mock that let `set('')`
          // through is what let the clear-account bug pass the suite.
          set: async (nameOrRef, val) => {
            const value = String(val)
            if (value.length === 0) throw new Error(`credentials-local: an empty value cannot be stored for "${String(nameOrRef)}"; use unset`)
            credMap.set(String(nameOrRef), value)
          },
          unset: async (nameOrRef) => { credMap.delete(String(nameOrRef)) },
          describe: async (nameOrRef) => ({ key: String(nameOrRef), present: credMap.has(String(nameOrRef)) }),
        }
      }
      return undefined
    },
    effect (fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return cleanup
    },
    inject (deps, cb) {
      if (deps.includes('webServer')) {
        cb({
          webServer: {
            register (spec) {
              routes.set(spec.path, spec.handler)
              return () => routes.delete(spec.path)
            },
          },
        })
      }
    },
  }

  async function invoke (routePath, { method = 'GET', query = '', body = undefined, crossSite = false } = {}) {
    const handler = routes.get(routePath)
    assert.ok(handler, `expected route ${routePath} to be registered`)
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8')
    const req = Readable.from(payload.length > 0 ? [payload] : [])
    req.method = method
    req.url = `${routePath}${query}`
    req.headers = { 'sec-fetch-site': crossSite ? 'cross-site' : 'same-origin' }

    let statusCode = 200
    let headers = {}
    let rawBody = ''
    const res = {
      writeHead (code, hdrs = {}) { statusCode = code; headers = hdrs },
      end (chunk = '') { rawBody += String(chunk) },
    }
    await handler(req, res)
    let json = null
    try { json = rawBody.length > 0 ? JSON.parse(rawBody) : null } catch { json = null }
    return { statusCode, headers, rawBody, json }
  }

  function dispose () {
    for (const d of disposers) {
      try { d() } catch { /* ignore */ }
    }
  }

  return { ctx, routes, credMap, invoke, dispose }
}

function makeMockFetch (handler) {
  return async (url, init = {}) => {
    const result = await handler(String(url), init)
    const status = result?.status ?? 404
    const bodyText = typeof result?.body === 'string'
      ? result.body
      : JSON.stringify(result?.data ?? null)
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null, getSetCookie: () => result?.setCookies ?? [] },
      async text () { return bodyText },
    }
  }
}

let wsConnections = 0
function makeMockWebSocketClass (cookiesByContext) {
  return class MockWebSocket {
    constructor (url) {
      wsConnections += 1
      this.url = url
      this.listeners = new Map()
      queueMicrotask(() => this.#emit('open', {}))
    }

    addEventListener (type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }

    #emit (type, event) {
      for (const fn of this.listeners.get(type) ?? []) fn(event)
    }

    send (raw) {
      const req = JSON.parse(raw)
      queueMicrotask(() => {
        if (req.method === 'Storage.getCookies') {
          const ctxId = req.params?.browserContextId ?? 'default'
          const cookies = cookiesByContext[ctxId] ?? []
          this.#emit('message', { data: JSON.stringify({ id: req.id, result: { cookies } }) })
        } else if (req.method === 'Target.getTargets') {
          const targetInfos = Object.keys(cookiesByContext)
            .filter((k) => k !== 'default')
            .map((browserContextId, i) => ({ targetId: `t${i}`, browserContextId }))
          this.#emit('message', { data: JSON.stringify({ id: req.id, result: { targetInfos } }) })
        } else {
          this.#emit('message', { data: JSON.stringify({ id: req.id, result: {} }) })
        }
      })
    }

    close () {}
  }
}

/** A JWT-shaped StepFun access token that retires `secondsFromNow`. */
function fakeJwt (secondsFromNow, sub = 'user-1') {
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, exp: Math.floor(Date.now() / 1000) + secondsFromNow })}.sig`
}

try {
  // ── 0. pure helpers ───────────────────────────────────────────────────
  {
    const cookies = [
      { name: 'serviceToken', value: 'mi-wide', domain: '.mi.com', path: '/' },
      { name: 'userId', value: '1', domain: '.account.xiaomi.com', path: '/' },
      { name: 'mimo-mi-st_serviceToken', value: 'console', domain: 'mimo.mi.com', path: '/' },
      { name: 'mimo-mi-st_serviceToken', value: 'wide', domain: '.mimo.mi.com', path: '/' },
      { name: 'pref', value: 'x', domain: 'mimo.mi.com', path: '/api/' },
      { name: 'v1', value: 'y', domain: 'mimo.mi.com', path: '/api/v1' },
      { name: 'consoleOnly', value: 'z', domain: 'mimo.mi.com', path: '/console' },
      { name: 'unrelated', value: 'y', domain: 'example.com', path: '/' },
    ]
    // Seeding a profile keeps every related cookie, one per (domain, path, name).
    // The console moved to mimo.mi.com, so the wide `.mi.com` cookie is now a
    // parent-domain cookie of the API host — RFC 6265 sends it, and so does
    // this filter; it just ranks below the host's own cookie.
    const all = internals.pickConsoleCookies(cookies, internals.LOGIN_TARGETS.mimo.domains)
    assert.equal(all.length, 7)
    assert.equal(all.filter((c) => c.name === 'mimo-mi-st_serviceToken').length, 2)
    // The API host only ever sees what a browser would send it for its usage
    // endpoints (/api/v1/…): host-only and domain cookies that match, longer
    // paths first; a cookie scoped to another path stays home. `.mi.com` is a
    // parent of mimo.mi.com, so its serviceToken qualifies — the account-host
    // userId does not.
    const header = internals.consoleCookieHeader('mimo', cookies)
    assert.equal(header, 'v1=y; pref=x; mimo-mi-st_serviceToken=console; serviceToken=mi-wide; mimo-mi-st_serviceToken=wide')
    assert.ok(!header.includes('userId'), 'account.xiaomi.com cookies never reach the console API host')
    assert.ok(internals.mimoCookieUsable(header), 'the filtered header carries a serviceToken')
    assert.equal(internals.consoleCookieHeader('stepfun', [
      { name: 'Oasis-Token', value: 'sso', domain: 'account.stepfun.com', path: '/' },
      { name: 'Oasis-Token', value: 'api', domain: 'platform.stepfun.com', path: '/' },
      { name: 'Oasis-Webid', value: 'w', domain: '.stepfun.com', path: '/' },
    ]), 'Oasis-Token=api; Oasis-Webid=w')
    assert.equal(internals.cookieDomainMatches('.xiaomi.com', 'mimo.mi.com'), false)
    assert.equal(internals.cookieDomainMatches('.mimo.mi.com', 'mimo.mi.com'), true)
    assert.equal(internals.cookieDomainMatches('mimo.mi.com', 'mimo.mi.com'), true)
    assert.equal(internals.cookieDomainMatches('mimo.mi.com', 'sub.mimo.mi.com'), false)
    // Both cookie spellings must count as a usable MiMo session: the console
    // issues `mimo-mi-st_serviceToken` today, older profiles hold the
    // `api-platform_serviceToken` the previous console host set.
    assert.equal(internals.mimoCookieUsable('mimo-mi-st_serviceToken=abc'), true)
    assert.equal(internals.mimoCookieUsable('api-platform_serviceToken=abc'), true)
    assert.equal(internals.mimoCookieUsable('userId=1'), false)
    assert.equal(internals.mimoCookieUsable(''), false)

    // The console host migration itself: these are the values the plugin uses.
    assert.equal(internals.MIMO_API_ORIGIN, 'https://mimo.mi.com/api/v1')
    assert.ok(internals.LOGIN_TARGETS.mimo.loginUrl.startsWith('https://mimo.mi.com/'),
      'the login window must open the live console, not the retired platform.xiaomimimo.com origin')
    assert.equal(internals.LOGIN_TARGETS.mimo.apiHost, 'mimo.mi.com')
    assert.ok(internals.LOGIN_TARGETS.mimo.domains.includes('mimo.mi.com'))
    assert.ok(internals.LOGIN_TARGETS.mimo.domains.includes('xiaomi.com'),
      'the SSO leg still runs on xiaomi.com; its cookies seed the profile')
    assert.equal(internals.CONSOLE_TARGETS.mimo.loginUrl, internals.LOGIN_TARGETS.mimo.loginUrl)

    // The parser against a real MiMo payload captured from mimo.mi.com: an
    // annual Lite plan 4.45% through its month, resetting 2027-10-23.
    const realUsage = {
      code: 0,
      message: '',
      data: {
        monthUsage: { percent: 0.0445, items: [{ name: 'month_total_token', used: 2189836084, limit: 49200000000, percent: 0.0445 }] },
        usage: { percent: 0.04, items: [{ name: 'plan_total_token', used: 2189836084, limit: 49200000000, percent: 0.04 }] },
      },
    }
    const realDetail = { code: 0, data: { planCode: 'lite:year', planName: 'Lite', currentPeriodEnd: '2027-10-23 23:59:59', expired: false } }
    const mimoWindows = internals.parseMimoRaw(realUsage, realDetail)
    assert.equal(mimoWindows.length, 1)
    assert.equal(mimoWindows[0].key, '1y', 'a :year plan reports its annual window, not a 30-day one')
    assert.equal(mimoWindows[0].percent, 4, 'the console 0..1 fraction becomes a percentage')
    assert.equal(mimoWindows[0].resetsAt, '2027-10-23T15:59:59.000Z', 'the console reports Beijing time and was read as such')

    // JWT expiry drives StepFun's proactive renewal.
    const jwt = fakeJwt(600)
    assert.ok(Math.abs(internals.jwtExpiryMs(jwt) - (Date.now() + 600_000)) < 2_000)
    assert.equal(internals.jwtExpiryMs('not-a-jwt'), null)
    assert.equal(internals.cookieValueOf('a=1; Oasis-Token=ey.abc.sig; b=2', 'Oasis-Token'), 'ey.abc.sig')
    assert.ok(Math.abs(internals.stepfunTokenExpiryMs(`Oasis-Token=${jwt}`) - (Date.now() + 600_000)) < 2_000)
  // The server's cookie shape: "<access>...<refresh>"; the access part dates it.
  assert.ok(Math.abs(internals.stepfunTokenExpiryMs(`INGRESSCOOKIE=x; Oasis-Webid=w; Oasis-Token=${jwt}...rt-refresh`) - (Date.now() + 600_000)) < 2_000)
    assert.equal(internals.stepfunAccessToken({ accessToken: { raw: 'r', duration: 90 } }).raw, 'r')
    assert.equal(internals.stepfunAccessToken({ access_token: { raw: 'r' } }).duration, null)
    assert.equal(internals.passportErrorMessage({ code: 'unauthenticated', message: 'wrong password' }), 'wrong password')
    assert.equal(internals.passportErrorMessage({ details: [{ code: 1, message: 'no such user' }] }), 'no such user')
    assert.deepEqual(internals.parseSetCookies({ getSetCookie: () => ['INGRESSCOOKIE=ing-1; Path=/; HttpOnly', 'Oasis-Token=a=b=c; Secure', 'broken'] }), [
      { name: 'INGRESSCOOKIE', value: 'ing-1' },
      { name: 'Oasis-Token', value: 'a=b=c' },
    ])
    assert.deepEqual(internals.parseSetCookies({ get: () => 'Oasis-Webid=w1; Path=/' }), [{ name: 'Oasis-Webid', value: 'w1' }])
    // A runtime without getSetCookie() joins cookies with commas; an Expires
    // date contains one too and must stay inside its cookie.
    assert.deepEqual(internals.parseSetCookies({ get: () => 'A=1; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT, B=x=y; Path=/, C=3' }), [
      { name: 'A', value: '1' },
      { name: 'B', value: 'x=y' },
      { name: 'C', value: '3' },
    ])
    assert.deepEqual(internals.parseSetCookies(undefined), [])
    assert.equal(internals.maskAccount('13812345678'), '138****78')
    assert.equal(internals.maskAccount('someone@example.com'), 's***@example.com')

    // ── Command Code ──────────────────────────────────────────────────
    // A real `/v1/billing/credits` + `/v1/billing/subscriptions` +
    // `/v1/usage/summary` capture from a live GOAT plan. The three details
    // that are easy to get wrong all show up here: `resetAt` is epoch ms (not
    // seconds, not ISO), `monthlyCredits` is what is LEFT, and the plan's
    // allotment is not in the payload at all — only `spent + left` knows it.
    const ccCredits = {
      credits: { belowThreshold: false, creditThreshold: 0, monthlyCredits: 44.9738402248, purchasedCredits: 0, freeCredits: 0 },
      windowLimits: {
        limited: true,
        exceeded: null,
        fiveHour: { used: 0.1084921488, cap: 14, exceeded: false, resetAt: 1796761462082 },
        weekly: { used: 0.6482284788, cap: 35, exceeded: false, resetAt: 1797299509030 },
      },
      sandboxAccess: true,
    }
    const ccSubscription = {
      success: true,
      data: { status: 'active', currentPeriodEnd: '2026-12-30T14:20:39.000Z', planId: 'individual-goat' },
    }
    const ccUsage = { totalCredits: 41.21915328299999, periodBasis: 'billing-period' }
    // The capture is replayed at a fixed instant just before its 5-hour reset,
    // so the window is still live however long after capture the suite runs.
    const ccAt = Date.parse('2026-12-08T12:00:00.000Z')
    const ccWindows = internals.parseCommandCodeRaw(ccCredits, ccSubscription, ccAt, { ok: true, data: ccUsage })
    assert.deepEqual(ccWindows.map((w) => w.key), ['5h', '7d', '30d', 'plan'])
    // 0.108 / 14 credits = 0.8% used, and `resetAt` was read as milliseconds.
    assert.equal(ccWindows[0].percent, 0.8)
    assert.equal(ccWindows[0].resetsAt, new Date(1796761462082).toISOString())
    assert.equal(ccWindows[1].percent, 1.9)
    assert.equal(ccWindows[1].resetsAt, new Date(1797299509030).toISOString())
    // 41.22 spent of the 86.19 this account's month actually holds = 47.8% used,
    // and the bucket refills at the billing-period boundary.
    assert.equal(ccWindows[2].percent, 47.8)
    assert.equal(ccWindows[2].resetsAt, '2026-12-30T14:20:39.000Z')
    assert.equal(ccWindows[2].detail, '$44.97', 'the row keeps the money the console headlines')
    assert.equal(ccWindows[3].text, 'GOAT')
    // Never report the month as 100% used just because the share is unknown:
    // without the spend summary the amount is still the honest reading.
    const ccNoUsage = internals.parseCommandCodeRaw(ccCredits, ccSubscription, ccAt)
    const ccMonthNoUsage = ccNoUsage.find((w) => w.key === '30d')
    assert.ok(ccMonthNoUsage.percent !== null, 'the CLI plan table still yields a percentage')
    assert.ok(ccMonthNoUsage.percent < 100)
    // A window whose reset has already passed has rolled over: the bucket is
    // empty again, and the server's stale `used` must not read as "full".
    const rolled = internals.commandCodeWindow('5h', { used: 13.9, cap: 14, exceeded: false, resetAt: ccAt - 60_000 }, ccAt)
    assert.equal(rolled.percent, 0, 'a past resetAt means the window rolled over')
    assert.equal(rolled.resetsAt, null, 'a rolled-over window has no countdown to show')
    // The server's own flag is authoritative.
    const blocked = internals.commandCodeWindow('5h', { used: 1, cap: 14, exceeded: true, resetAt: ccAt + 60_000 }, ccAt)
    assert.equal(blocked.percent, 100)
    assert.equal(blocked.exceeded, true)
    // `limited: false` is a plan without rolling windows, not an exhausted one.
    const unlimited = internals.parseCommandCodeRaw(
      { ...ccCredits, windowLimits: { limited: false, exceeded: null } },
      ccSubscription,
      ccAt,
      { ok: true, data: ccUsage },
    )
    assert.deepEqual(unlimited.map((w) => w.key), ['30d', 'plan'], 'no rolling rows on an unlimited plan')
    // A top-level `exceeded` names the window the server is blocking on.
    const ccBlocked = internals.parseCommandCodeRaw(
      { ...ccCredits, windowLimits: { ...ccCredits.windowLimits, exceeded: 'weekly' } },
      ccSubscription,
      ccAt,
      { ok: true, data: ccUsage },
    )
    assert.equal(ccBlocked.find((w) => w.key === '7d').percent, 100)
    // Plan ids come from the CLI's table, normalized (`_` → `-`) and matched
    // longest-first so `-pro-v1` never collapses into `-pro`.
    assert.deepEqual(internals.commandCodePlan('individual_goat'), { id: 'individual-goat', label: 'GOAT', credits: 70 })
    assert.equal(internals.commandCodePlan('individual-pro-v1').credits, 80)
    assert.equal(internals.commandCodePlan('some-new-plan').credits, null)
    assert.equal(internals.commandCodePlan(''), null)
    // The model route points at `…/provider/v1`; the CLI endpoints live on the
    // bare origin, and an unknown shape falls back to the public one.
    assert.equal(internals.commandCodeOrigin({ baseURL: 'https://api.commandcode.ai/provider/v1' }), 'https://api.commandcode.ai')
    assert.equal(internals.commandCodeOrigin({}), internals.COMMANDCODE_DEFAULT_ORIGIN)
    // A relay in front of the models is not the billing host: the CLI endpoints
    // only exist on Command Code's own origin, so a proxy baseURL falls back.
    assert.equal(internals.commandCodeOrigin({ baseURL: 'https://relay.example.com/v1' }), internals.COMMANDCODE_DEFAULT_ORIGIN)
    assert.equal(internals.commandCodeHeaders('user_x').authorization, 'Bearer user_x')

    // ── Command Code detection: the baseURL is the identity ───────────
    // Command Code ships in no provider catalog; every such row is one the
    // user added by hand, so the id is free-form and cannot be trusted. The
    // deployment host is what decides — under any provider id, and with or
    // without a scheme.
    for (const id of ['commandcode', 'cc', 'my-cc', 'whatever']) {
      assert.equal(internals.detectFamily(id, 'https://api.commandcode.ai/provider/v1'), 'commandcode', id)
    }
    assert.equal(internals.detectFamily('whatever', 'api.commandcode.ai/provider/v1'), 'commandcode', 'a scheme is optional')
    assert.equal(internals.detectFamily('whatever', 'https://staging-api.commandcode.ai/provider/v1'), 'commandcode', 'subdomains are Command Code too')
    assert.equal(internals.detectFamily('whatever', 'https://commandcode.ai/v1'), 'commandcode')
    assert.equal(internals.isCommandCodeUrl('https://api.commandcode.ai/provider/v1'), true)
    assert.equal(internals.isCommandCodeUrl('https://notcommandcode.ai/v1'), false, 'a lookalike host is not Command Code')
    assert.equal(internals.isCommandCodeUrl('https://api.commandcode.ai.evil.com/v1'), false, 'a suffixed lookalike is not Command Code')
    assert.equal(internals.isCommandCodeUrl(''), false)
    // A Command Code key can only answer Command Code, so the credential name
    // resolves a hand-named row whose baseURL is a plain relay.
    assert.equal(internals.detectFamily('my-relay', 'https://relay.example.com/v1', { apiKeyEnv: 'COMMANDCODE_API_KEY' }), 'commandcode')
    // The id the user typed still works for a blank row, but never overrides a
    // URL that clearly belongs to another first-party vendor.
    assert.equal(internals.detectFamily('command-code', ''), 'commandcode')
    assert.equal(internals.detectFamily('CommandCode', ''), 'commandcode')
    assert.equal(internals.detectFamily('commandcode', 'https://api.openai.com/v1'), null, 'an OpenAI URL is not Command Code')
    assert.equal(internals.detectFamily('commandcode', 'https://api.deepseek.com'), null)
    // And the other families keep their own detection.
    assert.equal(internals.detectFamily('openai', 'https://api.openai.com/v1'), null)
    assert.equal(internals.detectFamily('kimi-coding', 'https://api.kimi.com/coding/v1'), 'kimi')
    assert.equal(internals.detectFamily('minimax', 'https://api.minimaxi.com/v1'), 'minimax')

    const autofill = internals.loginAutofillExpression('u', 'p')
    assert.ok(autofill.includes('"u"') && autofill.includes('"p"') && autofill.startsWith('(') && autofill.endsWith(')'))

    // Xiaomi shows the SMS step only after the password, and the words 「非本机」
    // on a password page must not block the submit. The code is typed into the
    // dialog afterwards; it must not land in the account field.
    const loginPage = (command, username, password, code, options, spec) => {
      const nodes = (spec.nodes ?? []).map((partial) => {
        const node = {
          tag: partial.tag ?? 'input',
          id: partial.id ?? '',
          className: partial.className ?? '',
          type: partial.type ?? (partial.tag === 'button' ? 'submit' : ''),
          name: partial.name ?? '',
          placeholder: partial.placeholder ?? '',
          autocomplete: partial.autocomplete ?? '',
          role: partial.role ?? '',
          text: partial.text ?? '',
          value: partial.value ?? '',
          maxLength: partial.maxLength ?? -1,
          disabled: partial.disabled === true,
          checked: partial.checked === true,
          visible: partial.visible !== false,
          children: [],
          clicked: 0,
        }
        node.offsetWidth = node.visible ? 12 : 0
        node.offsetHeight = node.visible ? 12 : 0
        node.textContent = node.text
        node.innerText = node.text
        node.getAttribute = (attr) => {
          if (attr === 'maxlength') return node.maxLength > 0 ? String(node.maxLength) : null
          if (attr === 'autocomplete') return node.autocomplete || null
          if (attr === 'placeholder') return node.placeholder || null
          if (attr === 'name') return node.name || null
          if (attr === 'type') return node.type || null
          return null
        }
        node.dispatchEvent = () => {}
        node.click = () => { node.clicked += 1 }
        node.closest = () => null
        node.parentElement = { textContent: node.text }
        return node
      })
      const matchAttr = (node, raw) => {
        const insensitive = /\si$/i.test(raw)
        const body = raw.replace(/\s+i$/i, '')
        const parsed = /^([^*=]+)(\*=|=)"?([^"\]]*)"?$/.exec(body)
        if (parsed === null) return false
        const actual = parsed[1] === 'role' ? node.role : (node.getAttribute(parsed[1]) ?? '')
        const left = insensitive ? String(actual).toLowerCase() : String(actual)
        const right = insensitive ? parsed[3].toLowerCase() : parsed[3]
        return parsed[2] === '=' ? left === right : left.includes(right)
      }
      const matches = (node, sel) => {
        const selector = sel.trim()
        if (selector.length === 0) return false
        let rest = selector
        let tag = null
        if (selector[0] !== '#' && selector[0] !== '.' && selector[0] !== '[') {
          const tagMatch = /^([a-z]+)/i.exec(selector)
          if (tagMatch !== null) { tag = tagMatch[1].toLowerCase(); rest = selector.slice(tag.length) }
        }
        if (tag !== null && node.tag !== tag) return false
        if (tag === null && rest.length === 0) return false
        const parts = [...rest.matchAll(/#([^\s#.[]+)|\.([^\s#.[]+)|\[([^\]]+)\]/g)]
        if (tag === null && parts.length === 0) return false
        for (const part of parts) {
          if (part[1] !== undefined && node.id !== part[1]) return false
          if (part[2] !== undefined && !node.className.split(/\s+/).includes(part[2])) return false
          if (part[3] !== undefined && !matchAttr(node, part[3])) return false
        }
        return true
      }
      const document = {
        body: { innerText: spec.text ?? '', textContent: spec.text ?? '' },
        querySelectorAll (selector) {
          const alts = String(selector).split(',')
          return nodes.filter((node) => alts.some((alt) => matches(node, alt)))
        },
      }
      const expression = internals.loginPageExpression(command, username, password, code, options)
      const value = vm.runInNewContext(expression, { document, Event: class Event {} })
      return { value, nodes }
    }
    const account = { name: 'account', placeholder: '手机号' }
    const password = { type: 'password' }
    const loginButton = { tag: 'button', id: 'login-button', text: '登录' }
    const passwordPage = { nodes: [account, password, loginButton], text: '非本机登录需要验证' }
    const submitted = loginPage('act', 'u', 'p', '', { allowSubmit: true }, passwordPage)
    assert.equal(submitted.value, 'submitted')
    assert.equal(submitted.nodes[0].value, 'u')
    assert.equal(submitted.nodes[1].value, 'p')
    assert.equal(submitted.nodes[2].clicked, 1)
    const held = loginPage('act', 'u', 'p', '', { allowSubmit: false }, passwordPage)
    assert.equal(held.value, 'holding')
    assert.equal(held.nodes[2].clicked, 0)
    const captchaPage = loginPage('act', 'u', 'p', '', { allowSubmit: true }, {
      nodes: [account, password, { placeholder: '验证码', name: 'captcha' }, loginButton],
    })
    assert.equal(captchaPage.value, 'captcha')
    assert.equal(captchaPage.nodes[3].clicked, 0)
    assert.equal(captchaPage.nodes[2].value, '')
    const verifyPage = {
      text: '检测到非本机登录，请进行短信验证',
      nodes: [
        { placeholder: '请输入验证码' },
        { tag: 'button', text: '获取验证码' },
        { tag: 'button', text: '确定' },
        { tag: 'span', text: '密码登录' },
      ],
    }
    assert.equal(loginPage('probe', '', '', '', {}, verifyPage).value, 'verify')
    const sent = loginPage('act', 'u', 'p', '', { allowSendCode: true }, verifyPage)
    assert.equal(sent.value, 'verify-sent')
    assert.equal(sent.nodes[1].clicked, 1)
    assert.equal(sent.nodes[2].clicked, 0)
    assert.equal(sent.nodes[3].clicked, 0)
    const waitingCode = loginPage('act', 'u', 'p', '', { allowSendCode: false }, verifyPage)
    assert.equal(waitingCode.value, 'verify')
    assert.equal(waitingCode.nodes[1].clicked, 0)
    const applied = loginPage('code', '', '', '123456', {}, verifyPage)
    assert.equal(applied.value, 'applied')
    assert.equal(applied.nodes[0].value, '123456')
    assert.equal(applied.nodes[2].clicked, 1)
    assert.equal(applied.nodes[1].clicked, 0)
    const missing = loginPage('code', '', '', '123456', {}, passwordPage)
    assert.equal(missing.value, 'missing')
    assert.equal(missing.nodes[0].value, '')
    const digits = loginPage('code', '', '', '654321', {}, {
      nodes: [
        { maxLength: 1 }, { maxLength: 1 }, { maxLength: 1 },
        { maxLength: 1 }, { maxLength: 1 }, { maxLength: 1 },
        { tag: 'button', text: '确定' },
      ],
    })
    assert.equal(digits.value, 'applied')
    assert.deepEqual(digits.nodes.slice(0, 6).map((node) => node.value), ['6', '5', '4', '3', '2', '1'])
    assert.equal(loginPage('probe', '', '', '', {}, { text: '请拖动滑块完成验证', nodes: [] }).value, 'challenge')
  }

  // ── shared mock HTTP upstream ─────────────────────────────────────────
  const fetchCalls = []
  const passportCalls = []
  const refreshCalls = []
  let plainProxyBillingReady = false
  let stepfunTokenSeconds = 1800
  // Command Code answers on `/v1/*`; `/alpha/*` is the old spelling of the same
  // route. `ccAlphaOnly` models a gateway that only knows the older one.
  let ccAlphaOnly = false
  const ccCalls = []
  const CC_KEY = 'user_cc_test_key'
  globalThis.fetch = makeMockFetch(async (url, init) => {
    fetchCalls.push({ url, auth: init?.headers?.authorization ?? '' })
    const cookie = String(init?.headers?.cookie ?? '')

    if (url.startsWith('https://api.commandcode.ai/')) {
      ccCalls.push({ url, headers: init?.headers })
      if (init?.headers?.authorization !== `Bearer ${CC_KEY}`) {
        return { status: 401, data: { success: false, error: { code: 'UNAUTHORIZED', status: 401, message: "Invalid 'Authorization' header or token." } } }
      }
      const path = url.replace('https://api.commandcode.ai', '')
      const onAlpha = path.startsWith('/alpha/')
      if (ccAlphaOnly ? !onAlpha : onAlpha) {
        return { status: 404, data: { success: false, status: 404, message: '404 Not found. Check the docs for available routes.' } }
      }
      const route = path.replace(/^\/alpha/, '/v1')
      if (route === '/v1/billing/credits') {
        // Reset instants are relative to now: a fixed capture timestamp would
        // read as "the window already rolled over" once the clock passed it.
        const now = Date.now()
        return {
          status: 200,
          data: {
            credits: { monthlyCredits: 44.9738402248, purchasedCredits: 0, freeCredits: 0, belowThreshold: false, creditThreshold: 0 },
            windowLimits: {
              limited: true,
              exceeded: null,
              fiveHour: { used: 0.1084921488, cap: 14, exceeded: false, resetAt: now + 4 * 3600e3 },
              weekly: { used: 0.6482284788, cap: 35, exceeded: false, resetAt: now + 6 * 86400e3 },
            },
          },
        }
      }
      if (route === '/v1/billing/subscriptions') {
        return {
          status: 200,
          data: { success: true, data: { status: 'active', currentPeriodEnd: '2026-12-30T14:20:39.000Z', planId: 'individual-goat' } },
        }
      }
      if (route === '/v1/usage/summary') {
        return { status: 200, data: { totalCredits: 41.21915328299999, periodBasis: 'billing-period' } }
      }
      return { status: 404, data: {} }
    }

    if (url === 'https://platform.stepfun.com/') {
      return { status: 200, body: '<html>console</html>', setCookies: ['INGRESSCOOKIE=ing-1; Path=/; HttpOnly'] }
    }
    if (url === 'https://platform.stepfun.com/passport/proto.api.passport.v1.PassportService/RegisterDevice') {
      passportCalls.push({ method: 'RegisterDevice', body: init?.body, headers: init?.headers })
      assert.equal(init?.headers?.['oasis-appid'], '10300')
      // A fresh browser has no web id yet: the console sends none here.
      assert.equal(init?.headers?.['oasis-webid'], undefined)
      assert.ok(String(init?.headers?.cookie ?? '').includes('INGRESSCOOKIE=ing-1'))
      return {
        status: 200,
        // The server hands out the device's own cookies — HttpOnly, and its
        // Oasis-Token is the combined "<access>...<refresh>"; a browser keeps them.
        setCookies: ['Oasis-Webid=dev-server-1; Path=/; Max-Age=25920000; HttpOnly', 'Oasis-Token=anon-token...rt-anon; Path=/; Max-Age=25920000; HttpOnly'],
        data: { accessToken: { raw: 'anon-token', duration: 3600, mode: 'ANONYMOUS' }, refreshToken: { raw: 'rt-anon' }, device: { deviceID: 'dev-server-1' } },
      }
    }
    if (url === 'https://platform.stepfun.com/passport/proto.api.passport.v1.PassportService/SignInByPassword') {
      const body = JSON.parse(String(init?.body ?? '{}'))
      passportCalls.push({ method: 'SignInByPassword', body, cookie, headers: init?.headers })
      // Mirror the console: the server's cookies travel as they are, with
      // the device id as web id — and no Oasis-Token header, which the live
      // service rejects with "token is illegal" for the anonymous token.
      assert.equal(init?.headers?.['oasis-token'], undefined)
      assert.equal(init?.headers?.['oasis-webid'], 'dev-server-1')
      assert.ok(cookie.includes('Oasis-Webid=dev-server-1') && cookie.includes('Oasis-Token=anon-token...rt-anon') && cookie.includes('INGRESSCOOKIE=ing-1'), cookie)
      if (body.username !== 'user@example.com' || body.password !== 'secret') {
        return { status: 400, data: { code: 'invalid_argument', message: 'password is wrong' } }
      }
      return {
        status: 200,
        setCookies: [`Oasis-Token=${fakeJwt(stepfunTokenSeconds)}...rt; Path=/; Max-Age=25920000; HttpOnly`],
        data: { accessToken: { raw: fakeJwt(stepfunTokenSeconds), duration: stepfunTokenSeconds, mode: 'SIGN_IN' }, refreshToken: { raw: 'rt' } },
      }
    }
    if (url === 'https://platform.stepfun.com/passport/proto.api.passport.v1.PassportService/RefreshToken') {
      refreshCalls.push({ body: init?.body, headers: init?.headers, cookie })
      // The console's own renewal: an empty body plus the server's combined
      // cookie; a retired refresh is declined, a bare JWT is not a session.
      assert.equal(init?.headers?.['oasis-token'], undefined)
      assert.equal(init?.headers?.['oasis-webid'], 'w')
      assert.equal(init.body, '{}')
      const token = decodeURIComponent(/Oasis-Token=([^;]+)/.exec(cookie)?.[1] ?? '')
      let sub = ''
      try {
        sub = String(JSON.parse(Buffer.from(token.split('...')[0].split('.')[1], 'base64url').toString('utf8')).sub ?? '')
      } catch { sub = '' }
      if (!token.includes('...') || sub.startsWith('retired')) {
        return { status: 401, data: { code: 'unauthenticated', message: 'token is illegal' } }
      }
      const jwt = fakeJwt(stepfunTokenSeconds, sub || 'user-1')
      return {
        status: 200,
        setCookies: [`Oasis-Token=${jwt}...rt-new; Path=/; Max-Age=25920000; HttpOnly`, 'Oasis-Webid=dev-server-1; Path=/; HttpOnly'],
        data: { accessToken: { raw: jwt, duration: stepfunTokenSeconds, mode: 2 }, refreshToken: { raw: 'rt-new' } },
      }
    }
    if (url === 'https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit') {
      // Live rule: the Oasis-Token cookie must be the server's combined
      // "<access>...<refresh>"; a bare access JWT is an illegal token.
      const token = decodeURIComponent(/Oasis-Token=([^;]+)/.exec(cookie)?.[1] ?? '')
      const combined = token.includes('...')
      const access = combined ? token.slice(0, token.indexOf('...')) : token
      let retired = false
      try {
        retired = String(JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8')).sub ?? '').startsWith('retired')
      } catch { retired = false }
      if (!retired && (cookie.includes('sessionid=fresh-from-edge') || combined)) {
        return {
          status: 200,
          data: {
            plan_credit_rate_limit: {
              subscription_credit_left_rate: 0.75,
              subscription_credit_reset_time: '2027-01-01T00:00:00Z',
            },
          },
        }
      }
      return { status: 401, data: { error: 'token is expired' } }
    }
    if (url === 'https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/GetStepPlanStatus') {
      return { status: 200, data: {} }
    }
    if (url === 'https://mimo.mi.com/api/v1/tokenPlan/usage') {
      // A browser sends mimo.mi.com only its own `mimo-mi-st_serviceToken` —
      // neither account.xiaomi.com's userId nor mi.com's serviceToken reach it.
      if (cookie.includes('mimo-mi-st_serviceToken=edge-mimo-token') && !cookie.includes('userId=42') && !cookie.includes('mi-com-token')) {
        return { status: 200, data: { data: { usage: { percent: 0.2 } } } }
      }
      return { status: 401, data: { message: 'unauthorized' } }
    }
    if (url === 'https://mimo.mi.com/api/v1/tokenPlan/detail') {
      return { status: 200, data: { data: { planCode: 'monthly', currentPeriodEnd: '2026-12-31 23:59:59' } } }
    }

    // Sub2API custom domain (gw-alpha)
    if (url === 'https://gw-alpha.example.com/v1/usage' && init?.headers?.authorization === 'Bearer sk-d1-from-inherited') {
      const today = new Date().toISOString().slice(0, 10)
      return {
        status: 200,
        data: {
          unit: 'USD',
          subscription: { daily_usage_usd: 1, daily_limit_usd: 10 },
          balance: 8.5,
          daily_usage: [{ date: today, actual_cost: 1.2 }],
        },
      }
    }

    // New API custom domain (gw-beta)
    if (url === 'https://gw-beta.example.com/api/status') {
      return {
        status: 200,
        data: {
          success: true,
          data: { system_name: 'New API', quota_per_unit: 500_000, display_in_currency: true },
        },
      }
    }
    if (url === 'https://gw-beta.example.com/api/usage/token/' && init?.headers?.authorization === 'Bearer sk-relay-literal') {
      return {
        status: 200,
        data: {
          code: true,
          message: 'ok',
          data: {
            object: 'token_usage',
            name: 'Relay Key',
            total_granted: 1_000_000,
            total_used: 250_000,
            total_available: 750_000,
            unlimited_quota: false,
            expires_at: 1_900_000_000,
          },
        },
      }
    }

    // Plain proxy reassigned manually to New API (billing fallback test)
    if (plainProxyBillingReady && url === 'https://plain-proxy.example.com/api/usage/token/' && init?.headers?.authorization === 'Bearer sk-plain-secret') {
      return {
        status: 200,
        data: {
          code: true,
          data: { object: 'token_usage', unlimited_quota: true, total_used: 150_000 },
        },
      }
    }
    if (plainProxyBillingReady && url === 'https://plain-proxy.example.com/v1/dashboard/billing/subscription' && init?.headers?.authorization === 'Bearer sk-plain-secret') {
      return {
        status: 200,
        data: { object: 'billing_subscription', hard_limit_usd: 20, soft_limit_usd: 20 },
      }
    }
    if (plainProxyBillingReady && url.startsWith('https://plain-proxy.example.com/v1/dashboard/billing/usage') && init?.headers?.authorization === 'Bearer sk-plain-secret') {
      return {
        status: 200,
        data: { object: 'list', total_usage: 500 },
      }
    }

    return { status: 404, data: {} }
  })

  const providersInherited = {
    openai: { baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' },
    minimax: { baseURL: 'https://api.minimaxi.com/v1', apiKeyEnv: 'MINIMAX_API_KEY' },
    d1studio: { baseURL: 'https://old.example.com/v1', apiKeyEnv: 'D1_KEY' },
    myrelay: { baseURL: 'https://gw-beta.example.com/v1', apiKey: 'sk-relay-literal' },
    custom_plain: { baseURL: 'https://plain-proxy.example.com/v1', apiKeyEnv: 'PLAIN_KEY' },
    commandcode: { baseURL: 'https://api.commandcode.ai/provider/v1', apiKeyEnv: 'COMMANDCODE_API_KEY' },
    'command-code-unkeyed': { baseURL: 'https://api.commandcode.ai/provider/v1', apiKeyEnv: 'NO_SUCH_KEY' },
    // The point of the URL-based detection: a hand-added row can carry any id
    // at all, and the baseURL alone must be enough.
    'cc-handmade': { baseURL: 'https://api.commandcode.ai/provider/v1', apiKeyEnv: 'COMMANDCODE_API_KEY' },
  }
  // Override only replaces baseURL on d1studio to confirm apiKeyEnv is preserved by deep merge.
  const providersOverride = {
    d1studio: { baseURL: 'https://gw-alpha.example.com/v1' },
  }

  const h1 = makeMockHarness({
    providersInherited,
    providersOverride,
    envCreds: {
      D1_KEY: 'sk-d1-from-inherited',
      PLAIN_KEY: 'sk-plain-secret',
      STEPFUN_COOKIE: 'Oasis-Webid=old; sessionid=expired',
      COMMANDCODE_API_KEY: CC_KEY,
    },
  })

  const testConfig = { dataDir, edgeUserDataDir, disableAutoKeepAlive: true, disableAutoLoginWindow: true }
  apply(h1.ctx, testConfig)

  const noLoginCode = await h1.invoke('/plugins/dsh-meter/login/code', {
    method: 'POST',
    query: '?family=mimo',
    body: { code: '123456' },
  })
  assert.equal(noLoginCode.json.status, 'error')
  assert.ok(noLoginCode.json.message.includes('没有正在进行的登录'))

  // ── 1. An expired console cookie is reported, never auto-synced from Edge ──
  const noPortRes = await h1.invoke('/plugins/dsh-meter/login/sync-edge', {
    method: 'POST',
    query: '?family=stepfun',
  })
  assert.equal(noPortRes.json.status, 'no-port-file')
  assert.ok(noPortRes.json.message.includes('edge://inspect/#remote-debugging'))

  fs.writeFileSync(path.join(edgeUserDataDir, 'DevToolsActivePort'), '9222\n/devtools/browser/edge-test\n', 'utf8')
  globalThis.WebSocket = makeMockWebSocketClass({
    default: [
      { name: 'Oasis-Webid', value: 'w1', domain: '.stepfun.com', path: '/', expires: -1 },
      { name: 'sessionid', value: 'fresh-from-edge', domain: 'platform.stepfun.com', path: '/', expires: -1 },
    ],
    'edge-profile-2': [
      { name: 'passToken', value: 'sso-pass-token', domain: '.account.xiaomi.com', path: '/', expires: -1 },
      { name: 'userId', value: '42', domain: '.account.xiaomi.com', path: '/', expires: -1 },
      { name: 'mimo-mi-st_serviceToken', value: 'edge-mimo-token', domain: 'mimo.mi.com', path: '/', expires: -1 },
      // A service token left on the retired console origin: mimo.mi.com is not
      // a subdomain of xiaomimimo.com, so it must never reach the API host.
      { name: 'api-platform_serviceToken', value: 'old-host-token', domain: '.xiaomimimo.com', path: '/', expires: -1 },
    ],
  })

  // The port file is live now, yet a stale cookie must not open a WebSocket:
  // Edge authorises remote debugging per connection, so it is manual-only.
  const expiredQuota = await h1.invoke('/plugins/dsh-meter/quota', {
    query: '?provider=stepfun&model=step-5',
  })
  assert.equal(expiredQuota.json.status, 'no-credential')
  assert.equal(expiredQuota.json.expired, true)
  assert.equal(wsConnections, 0, 'quota recovery must never connect to Edge on its own')

  // The user presses the button: explicit Edge sync binds.
  const stepfunSync = await h1.invoke('/plugins/dsh-meter/login/sync-edge', {
    method: 'POST',
    query: '?family=stepfun',
  })
  assert.equal(stepfunSync.json.status, 'ok')
  assert.equal(stepfunSync.json.via, 'direct')
  assert.equal(wsConnections, 1)
  const stepfunQuota = await h1.invoke('/plugins/dsh-meter/quota', {
    query: '?provider=stepfun&model=step-5',
  })
  assert.equal(stepfunQuota.json.status, 'ok')
  assert.equal(stepfunQuota.json.windows[0].key, '30d')
  assert.equal(stepfunQuota.json.windows[0].percent, 25)
  assert.ok(h1.credMap.get('STEPFUN_COOKIE').includes('sessionid=fresh-from-edge'))

  // Explicit Edge sync for MiMo keeps account.xiaomi.com SSO cookies in the
  // jar (for re-seeding a profile) while the header only carries the API host's.
  const mimoSync = await h1.invoke('/plugins/dsh-meter/login/sync-edge', {
    method: 'POST',
    query: '?family=mimo',
  })
  assert.equal(mimoSync.json.status, 'ok')
  assert.equal(mimoSync.json.browser, 'Microsoft Edge')
  const mimoJar = JSON.parse(fs.readFileSync(path.join(dataDir, 'browser-profiles', 'mimo', '.dsh-jar.json'), 'utf8'))
  assert.ok(mimoJar.some((c) => c.domain.includes('xiaomi.com') && c.name === 'passToken'))
  assert.equal(h1.credMap.get('MIMO_COOKIE'), 'mimo-mi-st_serviceToken=edge-mimo-token')

  // ── 1b. Username + password: StepFun signs in over HTTP, no Edge at all ──
  const accountBefore = await h1.invoke('/plugins/dsh-meter/account', { query: '?family=stepfun' })
  assert.equal(accountBefore.json.configured, false)
  assert.equal(accountBefore.json.mode, 'http')

  const badLogin = await h1.invoke('/plugins/dsh-meter/account', {
    method: 'POST', query: '?family=stepfun', body: { username: 'user@example.com', password: 'wrong' },
  })
  assert.equal(badLogin.json.status, 'error')
  assert.ok(badLogin.json.message.includes('password is wrong'))

  const accountRes = await h1.invoke('/plugins/dsh-meter/account', {
    method: 'POST', query: '?family=stepfun', body: { username: 'user@example.com', password: 'secret' },
  })
  assert.equal(accountRes.json.status, 'ok')
  assert.equal(accountRes.json.bound, true)
  assert.equal(accountRes.json.usernameMasked, 'u***@example.com')
  assert.ok(accountRes.json.expiresAt > Date.now())
  assert.equal(JSON.stringify(accountRes.json).includes('secret'), false, 'the password never echoes back')
  assert.equal(h1.credMap.get('STEPFUN_PASSWORD'), 'secret')
  // The bound header is one browser session exactly as the server left it:
  // ingress cookie, the server's device id as web id, and its combined
  // "<access>...<refresh>" Oasis-Token cookie — never the bare access JWT,
  // which the live usage API rejects as an illegal token.
  const boundHeader = h1.credMap.get('STEPFUN_COOKIE')
  assert.match(boundHeader, /^INGRESSCOOKIE=ing-1; Oasis-Webid=dev-server-1; Oasis-Token=ey[\w-]+\.[\w-]+\.[\w-]+\.\.\.rt$/, boundHeader)
  assert.ok(!boundHeader.includes('srv-web') && !boundHeader.includes('srv-anon'), boundHeader)
  // RegisterDevice was sent with the empty body the console sends, and the
  // sign-in carried the server's own cookies (never the raw anonymous JWT).
  const register = passportCalls.find((c) => c.method === 'RegisterDevice')
  assert.equal(register.body, '{}')
  const signIn = passportCalls.find((c) => c.method === 'SignInByPassword')
  assert.ok(signIn.cookie.includes('Oasis-Token=anon-token...rt-anon'))
  assert.ok(!/Oasis-Token=anon-token(;|$)/.test(signIn.cookie))
  const wsAfterLogin = wsConnections
  const signIns = () => passportCalls.filter((c) => c.method === 'SignInByPassword').length

  // `/raw` shows what the console answered — never the cookies it set in reply.
  for (const query of ['?family=stepfun&provider=stepfun', '?family=mimo&provider=xiaomi-token-plan-cn']) {
    const raw = await h1.invoke('/plugins/dsh-meter/raw', { query })
    assert.equal(raw.statusCode, 200, `${query}: ${raw.rawBody}`)
    assert.equal(raw.rawBody.includes('setCookies'), false, `${query}: /raw must not expose upstream Set-Cookie values`)
    assert.equal(raw.rawBody.includes('Oasis-Token='), false, `${query}: /raw must not expose session tokens`)
  }
  const crossSiteRaw = await h1.invoke('/plugins/dsh-meter/raw', { query: '?family=stepfun', crossSite: true })
  assert.equal(crossSiteRaw.statusCode, 403)

  // A JWT about to retire is renewed proactively — through the console's own
  // RefreshToken exchange: no password, no new device.
  h1.credMap.set('STEPFUN_COOKIE', `Oasis-Webid=w; Oasis-Token=${fakeJwt(30)}...rt`)
  stepfunTokenSeconds = 1800
  const renewed = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=stepfun&model=step-5' })
  assert.equal(renewed.json.status, 'ok')
  assert.equal(signIns(), 2, 'a token refresh signs nobody in again')
  assert.equal(refreshCalls.length, 1)
  assert.ok(!h1.credMap.get('STEPFUN_COOKIE').includes(fakeJwt(30).split('.')[1]), 'stale JWT replaced')
  assert.ok(h1.credMap.get('STEPFUN_COOKIE').includes('...rt-new'), 'renewal keeps the combined cookie shape')

  // A session the console retired is declined by the refresh too; the stored
  // password brings it back silently on 401.
  h1.credMap.set('STEPFUN_COOKIE', `Oasis-Webid=w; Oasis-Token=${fakeJwt(3600, 'retired')}...rt`)
  const recovered = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=stepfun&model=step-5' })
  assert.equal(recovered.json.status, 'ok')
  assert.equal(recovered.json.loginWindow, undefined)
  assert.equal(signIns(), 3)
  assert.equal(refreshCalls.length, 2)
  assert.equal(wsConnections, wsAfterLogin, 'recovery never touches Edge')

  // Wrong password later: the error is surfaced as the first of several
  // silent rounds, the ladder backs off, and still no Edge and no window.
  h1.credMap.set('STEPFUN_PASSWORD', 'nope')
  h1.credMap.set('STEPFUN_COOKIE', `Oasis-Webid=w; Oasis-Token=${fakeJwt(3600, 'retired-2')}...rt`)
  const failedRecover = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=stepfun&model=step-5' })
  assert.equal(failedRecover.json.status, 'no-credential')
  assert.equal(failedRecover.json.expired, true)
  assert.equal(failedRecover.json.loginWindow, undefined)
  assert.ok(failedRecover.json.message.includes('正在静默续期（第 1/3 次'), failedRecover.json.message)
  assert.ok(failedRecover.json.message.includes('password is wrong'))
  assert.ok(failedRecover.json.retryAfter > 0)
  assert.equal(wsConnections, wsAfterLogin)
  assert.equal(signIns(), 4)
  assert.equal(refreshCalls.length, 3)
  // While backing off, a poll tries neither the refresh nor the password again.
  const duringBackoff = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=stepfun&model=step-5' })
  assert.equal(duringBackoff.json.status, 'no-credential')
  assert.ok(duringBackoff.json.message.includes('第 1/3 次'))
  assert.equal(signIns(), 4)
  assert.equal(refreshCalls.length, 3)
  // Clearing the account reports "not configured" and never returns secrets.
  // The seam removes a reference with `unset`; it REFUSES `set(ref, '')`, so a
  // clear implemented that way threw a 500 and left the credentials in place —
  // which is exactly the "清除不生效" the user saw.
  assert.equal(h1.credMap.get('STEPFUN_USERNAME'), 'user@example.com')
  assert.equal(h1.credMap.get('STEPFUN_PASSWORD'), 'nope')
  const cleared = await h1.invoke('/plugins/dsh-meter/account', {
    method: 'POST', query: '?family=stepfun', body: { clear: true },
  })
  assert.equal(cleared.statusCode, 200, `clearing must not fail: ${cleared.rawBody}`)
  assert.equal(cleared.json.configured, false)
  assert.equal(h1.credMap.has('STEPFUN_USERNAME'), false, 'the stored username is really gone')
  assert.equal(h1.credMap.has('STEPFUN_PASSWORD'), false, 'the stored password is really gone')
  assert.equal((await h1.invoke('/plugins/dsh-meter/account', { query: '?family=stepfun' })).json.configured, false)

  // Clearing MiMo's account works the same way (it is the `autofill` mode).
  const mimoAccountSet = await h1.invoke('/plugins/dsh-meter/account', {
    method: 'POST', query: '?family=mimo', body: { username: '19800000000', password: 'pw' },
  })
  assert.equal(mimoAccountSet.json.configured, true)
  assert.equal(mimoAccountSet.json.bound, false, 'a MiMo password cannot bind silently; the window is opened')
  assert.equal(h1.credMap.get('MIMO_USERNAME'), '19800000000')
  const mimoCleared = await h1.invoke('/plugins/dsh-meter/account', {
    method: 'POST', query: '?family=mimo', body: { clear: true },
  })
  assert.equal(mimoCleared.statusCode, 200, `clearing MiMo must not fail: ${mimoCleared.rawBody}`)
  assert.equal(mimoCleared.json.configured, false)
  assert.equal(h1.credMap.has('MIMO_USERNAME'), false)
  assert.equal(h1.credMap.has('MIMO_PASSWORD'), false)

  // MiMo without a usable cookie and without a configured account: the badge
  // asks for a sign-in instead of reaching for Edge.
  h1.credMap.set('MIMO_COOKIE', 'userId=42')
  const mimoExpired = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=xiaomi-token-plan-cn&model=mimo-v2' })
  assert.equal(mimoExpired.json.status, 'no-credential')
  assert.equal(mimoExpired.json.expired, true)
  assert.equal(mimoExpired.json.setupFamily, 'mimo')
  assert.equal(wsConnections, wsAfterLogin)

  const status = await h1.invoke('/plugins/dsh-meter/status')
  assert.equal(status.json.accounts.stepfun.configured, false)
  assert.equal(status.json.accounts.mimo.configured, false)
  assert.equal(typeof status.json.recovery.stepfun.failures, 'number')
  assert.equal(status.json.silentFailuresBeforeWindow, 3)

  // ── 1c. Three silent rounds must fail in a row before a window opens ──
  // A fresh harness: no backoff (config.recoverBackoffMs), the window allowed,
  // keepalive off, and `node` standing in for the browser so the window
  // "launch" fails fast instead of flashing a real one on the desktop.
  const previousBrowser = process.env.DSH_QUOTA_BROWSER
  process.env.DSH_QUOTA_BROWSER = process.execPath
  const h3dataDir = path.join(tempRoot, 'meter-data-h3')
  const h3 = makeMockHarness({ providersInherited, providersOverride, envCreds: { STEPFUN_COOKIE: 'Oasis-Webid=w; sessionid=expired-1' } })
  apply(h3.ctx, { dataDir: h3dataDir, edgeUserDataDir, disableAutoKeepAlive: true, recoverBackoffMs: [0, 0, 0, 0, 0] })
  // A previously bound profile is what makes a session "recoverable".
  const stepfunProfile = path.join(h3dataDir, 'browser-profiles', 'stepfun')
  fs.mkdirSync(stepfunProfile, { recursive: true })
  fs.writeFileSync(path.join(stepfunProfile, '.dsh-bound'), new Date().toISOString(), 'utf8')
  const rounds = []
  for (const [n, tag] of [[1, 'e1'], [2, 'e22'], [3, 'e333']]) {
    // Different lengths: the quota cache keys on the secret's prefix + length.
    h3.credMap.set('STEPFUN_COOKIE', `Oasis-Webid=w; sessionid=expired-${tag}`)
    const res = await h3.invoke('/plugins/dsh-meter/quota', { query: '?provider=stepfun&model=step-5' })
    const login = await h3.invoke('/plugins/dsh-meter/login/status', { query: '?family=stepfun' })
    rounds.push({ n, status: res.json.status, window: res.json.loginWindow, round: res.json.message?.match(/第 (\d)\/3 次/)?.[1], started: login.json.phase !== 'idle' })
  }
  // Rounds 1 and 2 stay silent; the third opens the window (its "browser" is
  // node, which exits at once, so the session winds down on its own).
  assert.deepEqual(rounds.map((r) => [r.status, r.window ?? null, r.round ?? null, r.started]), [
    ['no-credential', null, '1', false],
    ['no-credential', null, '2', false],
    ['no-credential', 'opened', null, true],
  ])
  assert.equal(wsConnections, wsAfterLogin, 'the ladder never touches Edge')
  const h3status = await h3.invoke('/plugins/dsh-meter/status')
  assert.equal(h3status.json.recovery.stepfun.failures, 3)
  assert.equal(h3status.json.silentFailuresBeforeWindow, 3)
  // Let the third round's session finish (node-as-browser exits at once), so
  // the next round is judged on its own.
  for (let i = 0; i < 40; i += 1) {
    const login = await h3.invoke('/plugins/dsh-meter/login/status', { query: '?family=stepfun' })
    if (!['starting', 'checking', 'waiting'].includes(login.json.phase)) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  // Within the 30-minute window gap no second window opens: the round just counts.
  h3.credMap.set('STEPFUN_COOKIE', 'Oasis-Webid=w; sessionid=expired-e4444')
  const fourth = await h3.invoke('/plugins/dsh-meter/quota', { query: '?provider=stepfun&model=step-5' })
  assert.equal(fourth.json.status, 'no-credential')
  assert.equal(fourth.json.loginWindow, undefined)
  assert.ok(fourth.json.message.includes('已连续失败 4 次'), fourth.json.message)
  process.env.DSH_QUOTA_BROWSER = previousBrowser
  h3.dispose()

  // ── 2. URL auto-detection via /providers?probe=1 ────────────────────
  const probeRes = await h1.invoke('/plugins/dsh-meter/providers', { query: '?probe=1' })
  assert.equal(probeRes.json.status, 'ok')
  const byId = Object.fromEntries(probeRes.json.providers.map((p) => [p.id, p]))

  assert.equal(byId.openai.family, null)
  assert.equal(byId.openai.builtin, false)
  assert.equal(fetchCalls.some((c) => c.url.includes('api.openai.com')), false, 'must never probe api.openai.com')

  assert.equal(byId.minimax.family, 'minimax')
  assert.equal(byId.minimax.builtin, true)

  assert.equal(byId.d1studio.family, 'sub2api')
  assert.equal(byId.d1studio.source, 'auto')

  assert.equal(byId.myrelay.family, 'new-api')
  assert.equal(byId.myrelay.source, 'auto')

  assert.equal(byId.custom_plain.family, null)
  assert.equal(byId.custom_plain.source, null)

  // ── 2b. The settings tab hides a console card unless a provider serves it ──
  // The client reads `family` off this inventory, so a provider that only
  // relies on the catalog default (no baseURL in the profile) must still name
  // its console family — otherwise MiMo would vanish from Settings.
  const hCatalog = makeMockHarness({
    providersInherited: {
      'xiaomi-token-plan-cn': { apiKeyEnv: 'XIAOMI_TOKEN_PLAN_CN_API_KEY' },
      stepfun: { baseURL: 'https://api.stepfun.com/step_plan/v1', apiKeyEnv: 'STEPFUN_API_KEY' },
    },
    providersOverride: {},
  })
  apply(hCatalog.ctx, { ...testConfig, dataDir: path.join(tempRoot, 'meter-data-catalog') })
  const catalogProviders = (await hCatalog.invoke('/plugins/dsh-meter/providers')).json.providers
  const catalogById = Object.fromEntries(catalogProviders.map((p) => [p.id, p]))
  assert.equal(catalogById['xiaomi-token-plan-cn'].family, 'mimo', 'catalog-default provider keeps its family')
  assert.equal(catalogById.stepfun.family, 'stepfun', 'api.stepfun.com names the StepFun console')
  hCatalog.dispose()

  // ── 3. Dropdown assignment, persistence, suppression & reset ────────
  plainProxyBillingReady = true
  const assignRes = await h1.invoke('/plugins/dsh-meter/gateways', {
    method: 'POST',
    body: { provider: 'custom_plain', family: 'new-api' },
  })
  assert.equal(assignRes.json.status, 'ok')
  const assignedMap = Object.fromEntries(assignRes.json.providers.map((p) => [p.id, p]))
  assert.equal(assignedMap.custom_plain.family, 'new-api')
  assert.equal(assignedMap.custom_plain.source, 'manual')

  const savedDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'gateways.json'), 'utf8'))
  assert.equal(savedDisk.providers.custom_plain, 'new-api')

  // Suppress auto-detected d1studio
  const suppressRes = await h1.invoke('/plugins/dsh-meter/gateways', {
    method: 'POST',
    body: { provider: 'd1studio', family: 'none' },
  })
  const suppressedMap = Object.fromEntries(suppressRes.json.providers.map((p) => [p.id, p]))
  assert.equal(suppressedMap.d1studio.family, null)
  assert.equal(suppressedMap.d1studio.source, 'suppressed')

  const suppressedQuota = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=d1studio' })
  assert.equal(suppressedQuota.json.status, 'unsupported')

  // Reset suppressed and re-probe
  const resetRes = await h1.invoke('/plugins/dsh-meter/gateways', {
    method: 'POST',
    body: { action: 'reset-suppressed' },
  })
  const resetMap = Object.fromEntries(resetRes.json.providers.map((p) => [p.id, p]))
  assert.equal(resetMap.d1studio.family, 'sub2api')
  assert.equal(resetMap.d1studio.source, 'auto')

  // ── 4. Quota responses for New API & Sub2API ────────────────────────
  const myrelayQuota = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=myrelay' })
  assert.equal(myrelayQuota.json.status, 'ok')
  assert.equal(myrelayQuota.json.family, 'new-api')
  assert.equal(myrelayQuota.json.providerLabel, 'New API · myrelay')
  assert.equal(myrelayQuota.json.windows[0].key, 'quota')
  assert.equal(myrelayQuota.json.windows[0].percent, 25)
  assert.equal(myrelayQuota.json.windows[1].key, 'balance')
  assert.equal(myrelayQuota.json.windows[1].text, '$1.50')

  // Explicit familyOverride keeps row.baseURL & row.apiKeyEnv for custom_plain
  const plainQuota = await h1.invoke('/plugins/dsh-meter/quota', {
    query: '?provider=custom_plain&family=new-api',
  })
  assert.equal(plainQuota.json.status, 'ok')
  assert.equal(plainQuota.json.providerLabel, 'New API · custom_plain')
  assert.deepEqual(
    plainQuota.json.windows.map((w) => [w.key, w.text]),
    [['balance', '$15.00'], ['used', '$5.00']],
  )

  const sub2apiQuota = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=d1studio' })
  assert.equal(sub2apiQuota.json.status, 'ok')
  assert.equal(sub2apiQuota.json.providerLabel, 'Sub2API · d1studio')
  assert.equal(sub2apiQuota.json.windows.find((w) => w.key === 'today')?.text, '$1.20')

  // ── 4b. Command Code: API-key plan, three readings at once ──────────
  const ccQuota = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=commandcode' })
  assert.equal(ccQuota.json.status, 'ok', ccQuota.rawBody)
  assert.equal(ccQuota.json.family, 'commandcode')
  assert.equal(ccQuota.json.providerLabel, 'Command Code')
  assert.deepEqual(ccQuota.json.windows.map((w) => w.key), ['5h', '7d', '30d', 'plan'])
  assert.equal(ccQuota.json.windows[0].percent, 0.8)
  assert.equal(ccQuota.json.windows[2].percent, 47.8)
  assert.equal(ccQuota.json.windows[2].detail, '$44.97')
  assert.equal(ccQuota.json.windows[2].resetsAt, '2026-12-30T14:20:39.000Z')
  assert.equal(ccQuota.json.windows[3].text, 'GOAT')
  // The key travels as a Bearer token on every call, and only that key.
  assert.ok(ccCalls.length >= 3, 'credits, subscription and usage are all queried')
  assert.ok(ccCalls.every((c) => c.headers.authorization === `Bearer ${CC_KEY}`))
  assert.ok(ccCalls.every((c) => c.headers['x-cli-environment'] === 'production' && c.headers['user-agent'] === 'cli'))
  // `/v1/*` is the CLI's spelling of the route; nothing else is asked first.
  assert.ok(ccCalls.every((c) => !c.url.includes('/alpha/')), 'the current spelling wins')
  // The wire payload never echoes the key back to the browser.
  assert.equal(ccQuota.rawBody.includes(CC_KEY), false)

  // The same plan under a hand-chosen provider id (`cc-handmade`): the baseURL
  // is what routes it, so a renamed row behaves exactly like the obvious one.
  const ccRenamed = (await h1.invoke('/plugins/dsh-meter/providers')).json.providers.find((p) => p.id === 'cc-handmade')
  assert.equal(ccRenamed.family, 'commandcode', 'a hand-named row is routed by its baseURL')
  assert.equal(ccRenamed.source, 'url')
  assert.equal(ccRenamed.builtin, true)
  const ccRenamedQuota = await h1.invoke('/plugins/dsh-meter/quota', { query: '?provider=cc-handmade' })
  assert.equal(ccRenamedQuota.json.status, 'ok', ccRenamedQuota.rawBody)
  assert.equal(ccRenamedQuota.json.family, 'commandcode')
  assert.equal(ccRenamedQuota.json.windows[3].text, 'GOAT')

  // A gateway that only knows the older `/alpha/*` spelling still reads: the
  // current path 404s, so the older one is tried. A distinct model busts the
  // answer cache, which is keyed on the provider's baseURL.
  ccAlphaOnly = true
  ccCalls.length = 0
  const ccAlphaQuota = await h1.invoke('/plugins/dsh-meter/quota', {
    query: '?provider=command-code-unkeyed&family=commandcode&model=alpha-spelling',
  })
  ccAlphaOnly = false
  assert.equal(ccAlphaQuota.json.status, 'ok', ccAlphaQuota.rawBody)
  assert.ok(ccCalls.some((c) => c.url.endsWith('/alpha/billing/credits')), 'the older spelling is tried after a 404')
  assert.equal(ccAlphaQuota.json.windows[0].key, '5h')

  // No key at all: the badge asks for one instead of failing at the API.
  const savedKey = h1.credMap.get('COMMANDCODE_API_KEY')
  h1.credMap.delete('COMMANDCODE_API_KEY')
  const ccNoKey = await h1.invoke('/plugins/dsh-meter/quota', {
    query: '?provider=command-code-unkeyed&family=commandcode&model=no-key',
  })
  h1.credMap.set('COMMANDCODE_API_KEY', savedKey)
  assert.equal(ccNoKey.json.status, 'no-credential', ccNoKey.rawBody)
  // The hint names the credential actually wired to that provider row.
  assert.ok(ccNoKey.json.message.includes('no API key found for Command Code'), ccNoKey.json.message)
  assert.ok(ccNoKey.json.message.includes('NO_SUCH_KEY'), ccNoKey.json.message)

  // A rejected key surfaces the API's own words, not a bare status code.
  h1.credMap.set('COMMANDCODE_API_KEY', 'user_wrong')
  const ccBadKey = await h1.invoke('/plugins/dsh-meter/quota', {
    query: '?provider=commandcode&model=stale-key-cache-buster',
  })
  h1.credMap.set('COMMANDCODE_API_KEY', CC_KEY)
  assert.equal(ccBadKey.json.status, 'error', ccBadKey.rawBody)
  assert.ok(ccBadKey.json.message.includes('Command Code rejected the API key (HTTP 401)'), ccBadKey.json.message)
  assert.ok(ccBadKey.json.message.includes('Invalid'), 'the API message is passed through')

  // `/raw` shows the upstream payload and still no secret.
  const ccRaw = await h1.invoke('/plugins/dsh-meter/raw', { query: '?family=commandcode&provider=commandcode' })
  assert.equal(ccRaw.statusCode, 200, ccRaw.rawBody)
  assert.equal(ccRaw.rawBody.includes(CC_KEY), false, '/raw must never expose the key')
  assert.ok(ccRaw.json.credits?.data?.credits !== undefined, '/raw carries the credits payload')

  // Reload plugin with same dataDir -> persisted manual gateway assignment survives
  h1.dispose()
  const h2 = makeMockHarness({ providersInherited, providersOverride })
  apply(h2.ctx, testConfig)
  const reloadedProviders = await h2.invoke('/plugins/dsh-meter/providers')
  const reloadedPlain = reloadedProviders.json.providers.find((p) => p.id === 'custom_plain')
  assert.equal(reloadedPlain.family, 'new-api')
  assert.equal(reloadedPlain.source, 'manual')
  h2.dispose()

  // ── 5. A browser that died mid-write never takes the host down ──
  const uncaught = []
  const onUncaught = (error) => uncaught.push(error)
  process.on('uncaughtException', onUncaught)
  const deadBrowser = Object.assign(new EventEmitter(), { stdio: [null, null, null, new PassThrough(), new PassThrough()] })
  internals.createPipeClient(deadBrowser)
  deadBrowser.stdio[3].destroy(Object.assign(new Error('This socket has been ended by the other party'), { code: 'EPIPE' }))
  await new Promise((resolve) => setImmediate(resolve))
  process.off('uncaughtException', onUncaught)
  assert.deepEqual(uncaught.map((error) => error.code), [], 'an EPIPE on the CDP write pipe must not escape as an uncaught exception')

  {
    const dyingBrowser = Object.assign(new EventEmitter(), {
      stdio: [null, null, null, new PassThrough(), new PassThrough()],
    })
    const pendingSend = internals.createPipeClient(dyingBrowser).send('Target.createTarget', { url: 'about:blank' })
    dyingBrowser.emit('exit', 21, null)
    await assert.rejects(pendingSend, { message: 'browser exited (21)' })
  }

  // ── 6. A browser that drops the DevTools pipe is diagnosed and replaced ──
  // Edge on Windows relaunches itself through its compatibility layer unless
  // told not to; the relaunch loses the `--remote-debugging-pipe` handles and
  // the process exits 0 a few milliseconds after spawn. That is what made MiMo
  // unbindable here: every launch reported "browser exited (0)".
  {
    const flags = internals.browserLaunchFlags(true)
    assert.ok(flags.includes('--edge-skip-compat-layer-relaunch'),
      'the launch must ask Chromium to skip its compat-layer relaunch, or the pipe is dropped')
    assert.ok(flags.includes('--remote-debugging-pipe'), 'the pipe is the only CDP transport this plugin uses')
    assert.ok(!flags.includes('--skip-compat-layer-relaunch'),
      'the prefix-less alias is silently ignored by Edge; passing it would look like a fix without being one')
    assert.equal(new Set(flags).size, flags.length, 'no flag is passed twice')
    assert.ok(internals.browserLaunchFlags(false).includes('--new-window'), 'a visible bind opens a real window')
  }

  {
    // Every failure mode a launch can have, and whether another browser is
    // worth trying. A page that loaded but did not sign in must not fall
    // through to the next candidate: that would repeat the same sign-in.
    const gone = (message) => internals.browserGoneBeforeCdp(new Error(message))
    assert.equal(gone('browser exited (0)'), true, 'a compat-layer relaunch exits 0 after dropping the pipe')
    assert.equal(gone('browser exited (21)'), true, 'a profile lock held by another instance exits 21')
    assert.equal(gone('DevTools pipe file descriptors are not open.'), true, 'Chrome says this when the pipe handles are gone')
    assert.equal(internals.browserGoneBeforeCdp(new Error('browser did not answer on the DevTools pipe')), true,
      'a browser that never answers is not usable either')
    assert.equal(gone('MiMo console rejected the saved session (HTTP 401)'), false,
      'a signed-out console is not a browser problem')
  }

  {
    // An explicit DSH_QUOTA_BROWSER is authoritative: the plugin must not
    // silently launch some other installed browser instead.
    const previous = process.env.DSH_QUOTA_BROWSER
    process.env.DSH_QUOTA_BROWSER = process.execPath
    assert.deepEqual(internals.browserCandidates(), [process.execPath], 'an explicit browser is the only candidate')
    process.env.DSH_QUOTA_BROWSER = path.join(tempRoot, 'no-such-browser.exe')
    assert.deepEqual(internals.browserCandidates(), [], 'a broken override finds nothing rather than guessing')
    process.env.DSH_QUOTA_BROWSER = previous
  }

  {
    // The handshake timeout has to fire on an otherwise idle loop, or a browser
    // that accepts the pipe and then goes quiet would hang the bind forever.
    await assert.rejects(
      internals.withTimeout(new Promise(() => {}), 120, 'browser did not answer on the DevTools pipe'),
      { message: 'browser did not answer on the DevTools pipe' },
    )
    assert.equal(await internals.withTimeout(Promise.resolve('ok'), 5_000, 'never'), 'ok')
  }

  {
    const profileDir = path.join(tempRoot, 'profile-idle')
    const watched = new EventEmitter()
    internals.watchProfileChild(profileDir, watched)
    let idle = false
    const idleDone = internals.waitForProfileIdle(profileDir).then(() => { idle = true })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(idle, false, 'a profile stays busy until its browser process exits')
    watched.emit('exit', 0, null)
    await idleDone
    assert.equal(idle, true, 'exit releases the profile')
  }
  console.log('ALL HOST SMOKE CHECKS PASSED')
} finally {
  globalThis.fetch = origFetch
  globalThis.WebSocket = origWebSocket
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
