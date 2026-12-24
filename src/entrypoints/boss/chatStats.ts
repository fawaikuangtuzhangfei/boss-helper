type RawFriend = Record<string, any>
type OfficialTag = 'exchange' | 'interview' | 'notInterested'
type FilterKey =
  | 'all'
  | 'delivered'
  | 'readNoReply'
  | 'replied'
  | 'resume'
  | 'interview'
  | 'notInterested'

interface ChatFriendItem {
  id: string
  name: string
  brandName: string
  lastMsg: string
  lastTs: number
  category: 'delivered' | 'readNoReply' | 'replied' | 'other'
  isRejected: boolean
  exchangedResume: boolean
  hasInterview: boolean
  notInterested: boolean
}

const friendStore = new Map<string, RawFriend>()
const officialExchangedIds = new Set<string>()
const officialInterviewIds = new Set<string>()
const officialNotInterestedIds = new Set<string>()

let currentOfficialTag: OfficialTag | null = null
let panelHost: HTMLElement | null = null
let refreshPanelFn: (() => void) | null = null
let docClickHandler: ((e: MouseEvent) => void) | null = null
let docScrollHandler: ((e: Event) => void) | null = null
let scrollTimer: ReturnType<typeof setTimeout> | null = null
let mountSession = 0

function looksLikeFriend(obj: unknown): obj is RawFriend {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  const rec = obj as RawFriend
  const hasId = rec.uid != null || rec.encryptFriendId != null || rec.friendId != null
  const hasChat =
    rec.lastTS != null ||
    rec.lastMsgTime != null ||
    rec.lastText != null ||
    rec.lastMsg != null ||
    rec.lastMessageInfo != null
  return hasId && hasChat
}

function friendKey(item: RawFriend): string {
  return String(
    item.encryptFriendId ??
      item.uid ??
      item.friendId ??
      item.securityId ??
      `${item.name ?? ''}_${item.brandName ?? ''}`,
  )
}

function ingestFriends(list: unknown[], tag?: OfficialTag | null) {
  let updated = 0
  const activeTag = tag === undefined ? currentOfficialTag : tag
  for (const item of list) {
    if (!looksLikeFriend(item)) continue
    const id = friendKey(item)
    friendStore.set(id, item)
    if (activeTag === 'exchange') officialExchangedIds.add(id)
    else if (activeTag === 'interview') officialInterviewIds.add(id)
    else if (activeTag === 'notInterested') officialNotInterestedIds.add(id)
    updated++
  }
  if (updated > 0) refreshPanelFn?.()
}

// 直接读取消息页 Vue 内存中的联系人列表，不修改全局 fetch/XHR 原型链，也不发起额外请求。
function scanVueFriendList(tag?: OfficialTag | null) {
  const visited = new Set<any>()
  const queue: Array<{ obj: any; depth: number }> = []
  const roots = [
    document.querySelector('#wrap'),
    document.querySelector('.chat-user'),
    document.querySelector('.user-list'),
    document.querySelector('.geek-chat'),
  ]
  for (const el of roots) {
    const vm = (el as any)?.__vue__
    if (vm) queue.push({ obj: vm, depth: 0 })
    if (vm?.$store?.state) queue.push({ obj: vm.$store.state, depth: 0 })
  }

  while (queue.length > 0 && visited.size < 400) {
    const { obj, depth } = queue.shift()!
    if (!obj || typeof obj !== 'object' || visited.has(obj) || depth > 5) continue
    visited.add(obj)

    if (Array.isArray(obj)) {
      if (obj.length > 0 && looksLikeFriend(obj[0])) ingestFriends(obj, tag)
      continue
    }

    if (Array.isArray(obj.$children)) {
      for (const child of obj.$children) queue.push({ obj: child, depth: depth + 1 })
    }
    const dataObj = obj._data ?? obj.$data ?? obj
    for (const key of Object.keys(dataObj)) {
      if (key.startsWith('$') || key.startsWith('_')) continue
      try {
        const val = dataObj[key]
        if (Array.isArray(val) && val.length > 0 && looksLikeFriend(val[0])) {
          ingestFriends(val, tag)
        } else if (val && typeof val === 'object' && depth < 3) {
          queue.push({ obj: val, depth: depth + 1 })
        }
      } catch {}
    }
  }
}

function findClickableByText(text: string): HTMLElement | null {
  const candidates = document.querySelectorAll<HTMLElement>(
    '.chat-user span, .chat-user li, .chat-user a, .chat-user div, .user-list span, .user-list li, .geek-chat span, .geek-chat li, body > div li, body > div span',
  )
  for (const el of candidates) {
    if (panelHost?.contains(el)) continue
    if (el.children.length > 1) continue
    if (el.textContent?.trim() === text && el.offsetParent !== null) return el
  }
  return null
}

async function syncOfficialTabs(session: number, onStatus: (msg: string) => void) {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const targets: Array<{ label: string; tag: OfficialTag }> = [
    { label: '有交换', tag: 'exchange' },
    { label: '有面试', tag: 'interview' },
    { label: '不感兴趣', tag: 'notInterested' },
  ]
  const openMore = async () => {
    const more = findClickableByText('更多')
    if (!more) return false
    more.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    more.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    more.click()
    await sleep(300)
    return session === mountSession
  }

  let hitCount = 0
  for (const { label, tag } of targets) {
    if (session !== mountSession) return
    onStatus(`正在获取「${label}」...`)
    let btn = findClickableByText(label)
    if (!btn) {
      if (!(await openMore())) return
      btn = findClickableByText(label)
    }
    if (!btn) continue
    currentOfficialTag = tag
    btn.click()
    await sleep(800)
    if (session !== mountSession) return
    scanVueFriendList(tag)
    hitCount++
  }

  if (session !== mountSession) return
  const allBtn = findClickableByText('全部')
  currentOfficialTag = null
  if (allBtn) {
    allBtn.click()
    await sleep(600)
    if (session !== mountSession) return
    scanVueFriendList(null)
  }
  onStatus(hitCount > 0 ? '已更新交换与面试数据' : '未找到「更多」菜单，可手动点击左侧分类统计')
}

function toTsMs(val: unknown): number {
  const n = Number(val)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e11 ? n * 1000 : n
}

function classifyFriend(item: RawFriend, myUid: number): ChatFriendItem {
  const id = friendKey(item)
  const name = String(item.name ?? item.bossName ?? item.nickName ?? '未知')
  const brandName = String(item.brandName ?? item.companyName ?? '')
  const lastMsg = String(item.lastText ?? item.lastMsg ?? item.lastMessageInfo?.text ?? '')
  const lastTs = toTsMs(item.lastTS ?? item.lastMsgTime ?? item.updateTime ?? item.lastTime)

  const info =
    item.lastMessageInfo && typeof item.lastMessageInfo === 'object' ? item.lastMessageInfo : {}
  const status = typeof info.status === 'number' ? info.status : Number(item.lastMsgStatus ?? 0)
  const fromUid = Number(info.fromUid ?? info.from?.uid ?? item.lastMsgFromUid ?? 0)
  const isSystem = name.includes('求职助手') || name.includes('系统通知')

  const isFromMe =
    typeof item.lastIsSelf === 'boolean'
      ? item.lastIsSelf
      : (myUid > 0 && fromUid === myUid) || info.isSelf === true || status === 1 || status === 2

  const exchangedResume =
    officialExchangedIds.has(id) ||
    item.relationType === 3 ||
    Number(item.resumeStatus ?? 0) > 0 ||
    Number(item.deliverStatus ?? 0) > 0 ||
    Number(item.exchangeResumeStatus ?? 0) > 0 ||
    item.isDeliver === true ||
    item.hasSendResume === true ||
    /附件简历.*已发送|简历.*(已发送|已发|附件|交换|查看)|(已发送|发送了|交换了).*简历/.test(lastMsg)
  const hasInterview = officialInterviewIds.has(id)
  const notInterested = officialNotInterestedIds.has(id)

  let category: ChatFriendItem['category'] = 'other'
  if (!isSystem) {
    if (isFromMe && status === 1) category = 'delivered'
    else if (isFromMe && status === 2) category = 'readNoReply'
    else if (!isFromMe || exchangedResume) category = 'replied'
    else if (lastMsg.startsWith('[已读]')) category = 'readNoReply'
    else category = 'delivered'
  }

  const isRejected =
    category === 'replied' &&
    !exchangedResume &&
    /遗憾|不太符合|不太合适|不匹配|暂不考虑|暂不匹配|已招满|已关闭|不合适|抱歉/.test(lastMsg)

  return {
    id,
    name,
    brandName,
    lastMsg,
    lastTs,
    category,
    isRejected,
    exchangedResume,
    hasInterview,
    notInterested,
  }
}

function fmtDateInput(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function fmtTime(ts: number): string {
  if (!ts) return '-'
  const d = new Date(ts)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${m}-${day} ${hh}:${mm}`
}

function escHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function unmountChatStatsPanel() {
  mountSession++
  if (docClickHandler) {
    document.removeEventListener('click', docClickHandler, true)
    docClickHandler = null
  }
  if (docScrollHandler) {
    document.removeEventListener('scroll', docScrollHandler, true)
    docScrollHandler = null
  }
  if (scrollTimer) {
    clearTimeout(scrollTimer)
    scrollTimer = null
  }
  panelHost?.remove()
  panelHost = null
  refreshPanelFn = null
}

export function mountChatStatsPanel() {
  if (panelHost && document.body.contains(panelHost)) {
    scanVueFriendList()
    refreshPanelFn?.()
    return
  }
  unmountChatStatsPanel()
  const session = ++mountSession

  const host = document.createElement('div')
  host.id = 'boss-helper-chat-stats'
  host.style.cssText = 'position:fixed;top:68px;right:20px;z-index:2147483640;'
  const shadow = host.attachShadow({ mode: 'open' })

  const today = fmtDateInput(new Date())
  let open = true
  let startDate = today
  let endDate = today
  let activePreset = '0'
  let activeFilter: FilterKey = 'all'
  let syncHint = ''
  let syncing = false

  const style = document.createElement('style')
  style.textContent = `
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
    .toggle { background:#00bebd;color:#fff;border:none;border-radius:20px;padding:7px 14px;font-size:13px;font-weight:600;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,.15); }
    .panel { width:370px;max-height:80vh;display:flex;flex-direction:column;background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.14);color:#1f2937;overflow:hidden; }
    .hd { display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:#f8fafc;border-bottom:1px solid #e5e7eb;font-size:14px;font-weight:600; }
    .hd button { border:none;background:transparent;cursor:pointer;color:#64748b;font-size:13px;padding:2px 6px;border-radius:6px; }
    .hd button:hover { background:#e2e8f0;color:#0f172a; }
    .bd { padding:12px 14px;overflow-y:auto;display:flex;flex-direction:column;gap:10px; }
    .row { display:flex;gap:6px;flex-wrap:wrap;align-items:center; }
    .chip { border:1px solid #d1d5db;background:#fff;color:#374151;border-radius:6px;padding:3px 8px;font-size:12px;cursor:pointer; }
    .chip.on { background:#00bebd;border-color:#00bebd;color:#fff; }
    input[type=date] { border:1px solid #d1d5db;border-radius:6px;padding:3px 6px;font-size:12px;flex:1;min-width:110px; }
    .cards { display:grid;grid-template-columns:repeat(3,1fr);gap:6px; }
    .card { border:1px solid #e5e7eb;border-radius:8px;padding:8px;cursor:pointer;background:#fafafa;transition:.15s; }
    .card:hover,.card.on { border-color:#00bebd;background:#f0fdfa; }
    .card .k { font-size:11px;color:#6b7280; }
    .card .v { font-size:18px;font-weight:700;margin-top:2px;color:#111827; }
    .card .p { font-size:11px;color:#0d9488; }
    .list { border-top:1px solid #f1f5f9;padding-top:8px;display:flex;flex-direction:column;gap:6px;max-height:240px;overflow-y:auto; }
    .item { padding:6px 8px;border-radius:6px;background:#f8fafc;font-size:12px; }
    .item .t { display:flex;justify-content:space-between;font-weight:600;color:#111827; }
    .item .m { color:#64748b;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
    .ft { display:flex;justify-content:space-between;align-items:center;padding:8px 14px;border-top:1px solid #e5e7eb;background:#f8fafc;gap:6px; }
    .btn { border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;color:#334155; }
    .btn:hover:not(:disabled) { border-color:#00bebd;color:#0f766e; }
    .btn:disabled { opacity:.6;cursor:not-allowed; }
    .tip { font-size:11px;color:#64748b;line-height:1.4; }
    .warn { font-size:11px;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:5px 8px;line-height:1.4; }
  `
  shadow.appendChild(style)

  const root = document.createElement('div')
  shadow.appendChild(root)

  const setRangeDays = (preset: string) => {
    activePreset = preset
    if (preset === 'all') {
      startDate = ''
      endDate = ''
    } else if (preset === '-1') {
      const y = new Date()
      y.setDate(y.getDate() - 1)
      startDate = fmtDateInput(y)
      endDate = startDate
    } else {
      const now = new Date()
      const start = new Date()
      start.setDate(now.getDate() - Number(preset))
      startDate = fmtDateInput(start)
      endDate = fmtDateInput(now)
    }
    render()
  }

  const render = () => {
    if (!open) {
      root.innerHTML = `<button class="toggle" data-act="open">📊 消息漏斗 (${friendStore.size})</button>`
      return
    }
    const myUid = Number((window as any)._PAGE?.uid ?? (window as any)._PAGE?.userId ?? 0)
    const startMs = startDate ? new Date(`${startDate}T00:00:00`).getTime() : 0
    const endMs = endDate ? new Date(`${endDate}T23:59:59.999`).getTime() : Number.MAX_SAFE_INTEGER
    const allLoaded = [...friendStore.values()]
      .map((r) => classifyFriend(r, myUid))
      .filter((x) => x.category !== 'other')
    const validTs = allLoaded.map((x) => x.lastTs).filter((t) => t > 0)
    const earliestTs = validTs.length ? Math.min(...validTs) : 0
    const earliestDateStr = earliestTs ? fmtDateInput(new Date(earliestTs)) : ''
    const needScrollMore = Boolean(startMs && earliestTs && startMs < earliestTs)

    const all = allLoaded
      .filter(
        (x) =>
          (!startMs && endMs === Number.MAX_SAFE_INTEGER) ||
          (x.lastTs >= startMs && x.lastTs <= endMs),
      )
      .sort((a, b) => b.lastTs - a.lastTs)

    const total = all.length
    const delivered = all.filter((x) => x.category === 'delivered')
    const readNoReply = all.filter((x) => x.category === 'readNoReply')
    const replied = all.filter((x) => x.category === 'replied')
    const rejected = replied.filter((x) => x.isRejected)
    const resume = all.filter((x) => x.exchangedResume)
    const interview = all.filter((x) => x.hasInterview)
    const notInterested = all.filter((x) => x.notInterested)
    const pct = (n: number) => (total > 0 ? `${Math.round((n / total) * 100)}%` : '0%')

    const shownMap: Record<FilterKey, ChatFriendItem[]> = {
      all,
      delivered,
      readNoReply,
      replied,
      resume,
      interview,
      notInterested,
    }
    const shown = shownMap[activeFilter]
    const presets: Array<[string, string]> = [
      ['0', '今天'],
      ['-1', '昨天'],
      ['2', '近3天'],
      ['6', '近7天'],
      ['all', '全部'],
    ]

    root.innerHTML = `
      <div class="panel">
        <div class="hd">
          <span>📊 消息漏斗统计（已加载 ${allLoaded.length} 人）</span>
          <button data-act="close">收起</button>
        </div>
        <div class="bd">
          <div class="row">
            ${presets.map(([k, label]) => `<button class="chip ${activePreset === k ? 'on' : ''}" data-days="${k}">${label}</button>`).join('')}
          </div>
          <div class="row">
            <input type="date" data-date="start" value="${escHtml(startDate)}" />
            <span>~</span>
            <input type="date" data-date="end" value="${escHtml(endDate)}" />
          </div>
          <div class="cards">
            <div class="card ${activeFilter === 'all' ? 'on' : ''}" data-filter="all">
              <div class="k">总沟通</div><div class="v">${total}</div><div class="p">100%</div>
            </div>
            <div class="card ${activeFilter === 'delivered' ? 'on' : ''}" data-filter="delivered">
              <div class="k">送达未读</div><div class="v">${delivered.length}</div><div class="p">${pct(delivered.length)}</div>
            </div>
            <div class="card ${activeFilter === 'readNoReply' ? 'on' : ''}" data-filter="readNoReply">
              <div class="k">已读不回</div><div class="v">${readNoReply.length}</div><div class="p">${pct(readNoReply.length)}</div>
            </div>
            <div class="card ${activeFilter === 'replied' ? 'on' : ''}" data-filter="replied">
              <div class="k">对方回复</div><div class="v">${replied.length}</div><div class="p">${pct(replied.length)}${rejected.length ? ` · 婉拒${rejected.length}` : ''}</div>
            </div>
            <div class="card ${activeFilter === 'resume' ? 'on' : ''}" data-filter="resume">
              <div class="k">有交换</div><div class="v">${resume.length}</div><div class="p">${pct(resume.length)}</div>
            </div>
            <div class="card ${activeFilter === 'interview' ? 'on' : ''}" data-filter="interview">
              <div class="k">有面试</div><div class="v">${interview.length}</div><div class="p">${pct(interview.length)}</div>
            </div>
          </div>
          <div class="${needScrollMore ? 'warn' : 'tip'}">
            ${
              needScrollMore
                ? `⚠️ 仅统计左侧已加载的 ${allLoaded.length} 人（最早至 ${earliestDateStr}），早于该日期的记录尚未加载，请向下滚动左侧消息列表加载更多。`
                : `仅统计左侧已加载的 ${allLoaded.length} 人${earliestDateStr ? `（最早至 ${earliestDateStr}）` : ''}；想统计更早日期请向下滚动左侧列表。`
            }
          </div>
          <div class="row" style="justify-content:space-between;">
            <span class="tip">${syncHint || '点「获取交换/面试」自动补全有交换、有面试与不感兴趣数据'}</span>
            ${notInterested.length ? `<button class="chip ${activeFilter === 'notInterested' ? 'on' : ''}" data-filter="notInterested">不感兴趣 ${notInterested.length}</button>` : ''}
          </div>
          <div class="list">
            ${
              shown.length
                ? shown
                    .slice(0, 50)
                    .map(
                      (x) => `<div class="item">
                  <div class="t"><span>${escHtml(x.brandName || x.name)} · ${escHtml(x.name)}</span><span>${fmtTime(x.lastTs)}</span></div>
                  <div class="m">${x.hasInterview ? '[面试] ' : ''}${x.exchangedResume ? '[有交换] ' : ''}${x.notInterested ? '[不感兴趣] ' : ''}${!x.exchangedResume && x.isRejected ? '[婉拒] ' : ''}${x.category === 'delivered' ? '[送达] ' : x.category === 'readNoReply' ? '[已读] ' : '[回复] '}${escHtml(x.lastMsg)}</div>
                </div>`,
                    )
                    .join('')
                : '<div class="tip">该日期范围内暂无匹配记录（可先向下滚动左侧列表加载历史消息）</div>'
            }
          </div>
        </div>
        <div class="ft">
          <button class="btn" data-act="sync" ${syncing ? 'disabled' : ''}>${syncing ? '获取中...' : '获取交换/面试'}</button>
          <button class="btn" data-act="refresh">刷新</button>
        </div>
      </div>
    `
  }

  root.addEventListener('click', (e) => {
    const el = (e.target as HTMLElement)?.closest<HTMLElement>(
      '[data-act],[data-days],[data-filter]',
    )
    if (!el) return
    const act = el.dataset.act
    if (act === 'open') {
      open = true
      scanVueFriendList()
      render()
    } else if (act === 'close') {
      open = false
      render()
    } else if (act === 'sync') {
      if (syncing) return
      syncing = true
      render()
      void syncOfficialTabs(session, (msg) => {
        if (session !== mountSession) return
        syncHint = msg
        render()
      }).finally(() => {
        if (session !== mountSession) return
        syncing = false
        render()
      })
    } else if (act === 'refresh') {
      scanVueFriendList()
      render()
    } else if (el.dataset.days) {
      setRangeDays(el.dataset.days)
    } else if (el.dataset.filter) {
      activeFilter = el.dataset.filter as FilterKey
      render()
    }
  })

  root.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement
    if (input.dataset.date === 'start') {
      activePreset = ''
      startDate = input.value
      render()
    } else if (input.dataset.date === 'end') {
      activePreset = ''
      endDate = input.value
      render()
    }
  })

  docClickHandler = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null
    if (!target || host.contains(target)) return
    const text = target.textContent?.trim()
    if (text === '有交换') currentOfficialTag = 'exchange'
    else if (text === '有面试') currentOfficialTag = 'interview'
    else if (text === '不感兴趣') currentOfficialTag = 'notInterested'
    else if (text === '全部' || text === '未读' || text === '新招呼' || text === '仅沟通') {
      currentOfficialTag = null
    } else return
    const tag = currentOfficialTag
    for (const wait of [600, 1400]) {
      setTimeout(() => {
        if (session !== mountSession) return
        scanVueFriendList(tag)
        render()
      }, wait)
    }
  }
  document.addEventListener('click', docClickHandler, true)

  docScrollHandler = (e: Event) => {
    const target = e.target as HTMLElement | null
    if (!target || host.contains(target)) return
    if (scrollTimer) clearTimeout(scrollTimer)
    scrollTimer = setTimeout(() => {
      if (session !== mountSession) return
      scanVueFriendList()
    }, 800)
  }
  document.addEventListener('scroll', docScrollHandler, { capture: true, passive: true })

  document.body.appendChild(host)
  panelHost = host
  refreshPanelFn = render
  scanVueFriendList()
  render()
  setTimeout(() => {
    if (session !== mountSession) return
    scanVueFriendList()
    render()
  }, 1500)
}
