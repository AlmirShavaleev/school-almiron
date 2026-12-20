import { supabase } from '@/lib/supabase'

export type PushPrefs = {assigned: boolean; reviewed: boolean}
export type PushConfig = {publicKey: string; prefs: PushPrefs | null}

async function invoke(profileId: string, body: object) {
  const { data: { session } } = await supabase.auth.getSession()
  if (session?.user.id !== profileId) throw Error('session')
  const { data, error } = await supabase.functions.invoke('student-push', {
    headers: { Authorization: 'Bearer ' + session.access_token }, body,
  })
  if (error || !data || data.ok === false) throw Error('push')
  return data
}

export async function adminPushAllowed(id: string) {
  return (await invoke(id, { action: 'access', scope: 'admin' })).allowed === true
}

export function pushReady(reg: ServiceWorkerRegistration, admin = false) {
  return new Promise<boolean>(resolve => {
    const channel = new MessageChannel()
    function done(value: boolean) {
      clearTimeout(timer)
      channel.port1.close()
      resolve(value)
    }
    const timer = setTimeout(() => done(false), 900)
    channel.port1.onmessage = event => done(event.data === (admin ? 'admin-ready' : 'homework-ready'))
    reg.active?.postMessage(admin ? 'admin-probe' : 'homework-probe', [channel.port2])
  })
}

export async function pushConfig(id: string, reg: ServiceWorkerRegistration, admin = false): Promise<PushConfig> {
  const current = await reg.pushManager.getSubscription()
  const config = await invoke(id, { action: 'config', endpoint: current?.endpoint, scope: admin ? 'admin' : 'student' })
  // Keep the two checkboxes shared, but never send student preference names for an administrator.
  if (!admin || !config.prefs) return config
  return { publicKey: config.publicKey, prefs: { assigned: config.prefs.submitted, reviewed: config.prefs.resubmitted } }
}

export async function savePush(id: string, reg: ServiceWorkerRegistration, key: string, prefs: PushPrefs, admin = false) {
  const enabling = prefs.assigned || prefs.reviewed
  if (enabling && Notification.permission !== 'granted' &&
      await Notification.requestPermission() !== 'granted') throw Error('permission')
  let sub = await reg.pushManager.getSubscription()
  if (!enabling) {
    if (sub) {
      await invoke(id, { action: 'unsubscribe', endpoint: sub.endpoint, scope: admin ? 'admin' : 'student' })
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
  const options = admin ? { scope: 'admin', submitted: prefs.assigned, resubmitted: prefs.reviewed } : prefs
  await invoke(id, { action: 'subscribe', ...sub.toJSON(), ...options })
  return prefs
}

export async function detachPush() {
  if (!navigator.serviceWorker) return
  const reg = await navigator.serviceWorker.getRegistration()
  const sub = await reg?.pushManager?.getSubscription()
  await sub?.unsubscribe()
}
