import { useEffect, useState } from 'react'
import { BellRing } from 'lucide-react'
import { pushConfig, pushReady, savePush, type PushPrefs, type PushConfig } from '@/lib/studentPush'
import './InstallAppCard.css'

const blocked = 'Разреши уведомления для Альмирона в настройках устройства и снова открой приложение.'
const restart = 'Закрой приложение и вкладки Альмирона, затем открой его снова с главного экрана.'

export function StudentPushCard({ profileId, settings = false, admin = false }: { profileId: string; settings?: boolean; admin?: boolean }) {
  const [state, setState] = useState<(PushConfig & { reg: ServiceWorkerRegistration }) | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    let live = true
    async function init() {
      if (!window.isSecureContext || !window.matchMedia) return
      if (!window.matchMedia('(display-mode: standalone)').matches && !(navigator as Navigator & {standalone?: boolean}).standalone) {
        if (settings && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) {
          setNotice('Открой Альмирон с главного экрана, чтобы подключить уведомления.')
        }
        return
      }
      if (!navigator.serviceWorker || !window.PushManager || !window.Notification) {
        if (settings) setNotice('На этом устройстве пуши недоступны. На iPhone нужна iOS 16.4 или новее.')
        return
      }
      if (Notification.permission === 'denied') {
        if (settings) setNotice(blocked)
        return
      }
      const reg = await navigator.serviceWorker.ready
      if (!live) return
      if (!await pushReady(reg, admin)) {
        await reg.update().catch(() => {})
        if (live) setNotice(restart)
        return
      }
      const config = await pushConfig(profileId, reg, admin)
      if (live) setState({ ...config, reg })
    }
    void init().catch(() => { if (live) setNotice('Не удалось загрузить настройки пушей. Открой приложение ещё раз.') })
    return () => { live = false }
  }, [profileId, settings, admin])

  async function change(next: PushPrefs) {
    if (!state || busy) return
    setBusy(true)
    setNotice('')
    try {
      const prefs = await savePush(profileId, state.reg, state.publicKey, next, admin)
      setState({ ...state, prefs })
      setSaved(true)
    } catch {
      setNotice(Notification.permission === 'denied' ? blocked : 'Не удалось сохранить. Проверь соединение и попробуй ещё раз.')
    } finally { setBusy(false) }
  }

  if (!state && !notice) return null
  const prefs = state?.prefs
  if (prefs && !settings && !saved) return null
  return (
    <section className="install-card" aria-label="Пуши на этом устройстве">
      <div className="install-intro">
        <BellRing className="shrink-0 text-blue-600" size={30} aria-hidden />
        <div>
          <h2>{prefs ? 'Уведомления включены' : admin ? 'Работы на проверку' : 'Домашние задания и проверка'}</h2>
          <p aria-live="polite">{notice || (prefs
            ? 'Пуши приходят на это устройство. Управлять ими можно в настройках уведомлений.'
            : admin ? 'Сообщим, когда ученик сдаст работу впервые или отправит её после доработки.'
            : 'Сообщим, когда появится новое задание или преподаватель проверит работу.')}</p>
        </div>
      </div>
      {state && !prefs && <button className="install-action" type="button" disabled={busy}
        onClick={() => change({ assigned: true, reviewed: true })}>
        {busy ? 'Подключаем…' : 'Включить уведомления'}
      </button>}
      {settings && prefs && <div className="install-steps">
        {(['assigned', 'reviewed'] as const).map(key => (
          <label key={key} className="flex items-center gap-3 min-h-11">
            <input type="checkbox" checked={prefs[key]} disabled={busy}
              onChange={() => change({ ...prefs, [key]: !prefs[key] })} />
            {admin ? (key === 'assigned' ? 'Новая работа на проверку' : 'Повторная сдача')
              : (key === 'assigned' ? 'Новое домашнее задание' : 'Работа проверена')}
          </label>
        ))}
        <button type="button" disabled={busy} onClick={() => change({assigned:false,reviewed:false})}>
          Отключить на этом устройстве
        </button>
      </div>}
    </section>
  )
}
