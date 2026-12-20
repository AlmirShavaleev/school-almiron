import { supabase } from '@/lib/supabase'

export type PushPrefs = {assigned: boolean; reviewed: boolean}
export type PushConfig = {publicKey: string; prefs: PushPrefs | null}

// UI filter only. The server independently checks the authenticated account.
export async function pilotEnabled(id: string) {
  const hash = import.meta.env.VITE_STUDENT_PUSH_PROFILE_HASH
  if (!hash || !crypto.subtle) return false
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id))
  return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('') === hash
}

async function invoke(profileId: string, body: object) {
  const { data: { session } } = await supabase.auth.getSession()
  if (session?.user.id !== profileId) throw Error('session')
  const { data, error } = await supabase.functions.invoke('student-push', {
    headers: { Authorization: 'Bearer ' + session.access_token }, body,
  })
  if (error || !data || data.ok === false) throw Error('push')
  return data
}

export function pushReady(reg: ServiceWorkerRegistration) {
  return new Promise<boolean>(resolve => {
    const channel = new MessageChannel()
    function done(value: boolean) {
      clearTimeout(timer)
      channel.port1.close()
      resolve(value)
    }
    const timer = setTimeout(() => done(false), 900)
    channel.port1.onmessage = event => done(event.data === 'homework-ready')
    reg.active?.postMessage('homework-probe', [channel.port2])
  })
}

export async function pushConfig(id: string, reg: ServiceWorkerRegistration): Promise<PushConfig> {
  const current = await reg.pushManager.getSubscription()
  return invoke(id, { action: 'config', endpoint: current?.endpoint })
}

export async function savePush(id: string, reg: ServiceWorkerRegistration, key: string, prefs: PushPrefs) {
  const enabling = prefs.assigned || prefs.reviewed
  if (enabling && Notification.permission !== 'granted' &&
      await Notification.requestPermission() !== 'granted') throw Error('permission')
  let sub = await reg.pushManager.getSubscription()
  if (!enabling) {
    if (sub) {
      await invoke(id, { action: 'unsubscribe', endpoint: sub.endpoint })
      await sub.unsubscribe()
    }
    return null
  }
  const bytes = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='), c => c.charCodeAt(0))
  const old = sub?.options.applicationServerKey
  // Only replace the temporary test subscription on explicit opt-in.
  if (sub && (!old || old.byteLength !== bytes.length || new Uint8Array(old).some((b, i) => b !== bytes[i]))) {
    await sub.unsubscribe()
    sub = null
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes })
  await invoke(id, { action: 'subscribe', ...sub.toJSON(), ...prefs })
  return prefs
}

export async function detachPush() {
  if (!import.meta.env.VITE_STUDENT_PUSH_PROFILE_HASH || !navigator.serviceWorker) return
  const reg = await navigator.serviceWorker.getRegistration()
  const sub = await reg?.pushManager?.getSubscription()
  await sub?.unsubscribe()
}
