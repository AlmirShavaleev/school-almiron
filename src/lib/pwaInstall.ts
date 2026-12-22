type InstallEvent = Event & {
  prompt(): Promise<unknown>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

type InstallMode = 'hidden' | 'native' | 'ios' | 'android' | 'in-app'
const listeners = new Set<() => void>()
const notify = () => listeners.forEach(fn => fn())
const installedKey = 'almiron:pwa:installed'
let promptEvent: InstallEvent | null = null
let installed = false
let prompting = false

function platform() {
  const ua = navigator.userAgent
  if (/iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios'
  if (/Android/i.test(ua)) return 'android'
  return null
}

function markInstalled() {
  promptEvent = null
  installed = true
  try { localStorage.setItem(installedKey, '1') } catch { /* session only */ }
  notify()
}

// Capture the single-use browser event before the lazy student dashboard mounts.
export function listenForInstall() {
  if (!window.isSecureContext || !platform()) return
  try { installed = localStorage.getItem(installedKey) === '1' } catch { /* optional */ }
  const standalone = window.matchMedia('(display-mode: standalone)')
  function capture(event: Event) {
    event.preventDefault()
    promptEvent = event as InstallEvent
    installed = false // A fresh event also covers uninstalling the app.
    try { localStorage.removeItem(installedKey) } catch { /* optional */ }
    notify()
  }
  window.addEventListener('beforeinstallprompt', capture)
  window.addEventListener('appinstalled', markInstalled)
  standalone.addEventListener?.('change', notify)
  return () => {
    window.removeEventListener('beforeinstallprompt', capture)
    window.removeEventListener('appinstalled', markInstalled)
    standalone.removeEventListener?.('change', notify)
    promptEvent = null
  }
}

export function subscribeInstall(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function installMode(): InstallMode {
  const os = platform()
  if (!window.isSecureContext || !os || installed ||
      window.matchMedia('(display-mode: standalone)').matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone) return 'hidden'
  if (promptEvent) return 'native'
  const ua = navigator.userAgent
  if (/Telegram|Instagram|FBAN|FBAV|; wv\)/i.test(ua) || (os === 'ios' && !/Safari/i.test(ua))) return 'in-app'
  return os
}

export async function requestInstall() {
  if (prompting || !promptEvent) return 'manual'
  const event = promptEvent
  promptEvent = null
  prompting = true
  try {
    await event.prompt()
    const { outcome } = await event.userChoice
    // Hide for this session. Persist only when the browser confirms installation.
    if (outcome === 'accepted') installed = true
    return outcome
  } catch {
    return 'manual'
  } finally {
    prompting = false
    notify()
  }
}

const laterKey = (id: string) => 'almiron:pwa:later:' + id
const postponed = new Map<string, number>()

export function remindLater(id: string) {
  const until = Date.now() + 14 * 86400000
  postponed.set(id, until)
  try { localStorage.setItem(laterKey(id), String(until)) } catch { /* session only */ }
}

export function isPostponed(id: string) {
  let until = postponed.get(id) ?? 0
  try { until = Number(localStorage.getItem(laterKey(id))) || until } catch { /* session only */ }
  return until > Date.now()
}
