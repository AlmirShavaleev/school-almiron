import { useId, useState, useSyncExternalStore } from 'react'
import { ArrowDownToLine, ChevronUp, EllipsisVertical, Share, SquarePlus, X } from 'lucide-react'
import { installMode, isPostponed, remindLater, requestInstall, subscribeInstall } from '@/lib/pwaInstall'
import './InstallAppCard.css'

function Instructions({ mode }: { mode: ReturnType<typeof installMode> }) {
  if (mode === 'in-app') return (
    <p>Открой <b>{location.host}/dashboard</b> в Safari на iPhone или в Chrome на Android. Затем нажми «Как установить» в настройках профиля.</p>
  )
  return (
    <ol>
      {mode === 'ios' ? <>
        <li>В Safari нажми <Share aria-hidden size={17} /> <b>«Поделиться»</b>. Если кнопки нет, открой меню страницы.</li>
        <li>Выбери <SquarePlus aria-hidden size={17} /> <b>«На экран „Домой“»</b>.</li>
        <li>Включи «Открыть как веб-приложение», если есть такой пункт, и нажми <b>«Добавить»</b>.</li>
      </> : <>
        <li>Открой сайт в Chrome и нажми <EllipsisVertical aria-hidden size={17} /> <b>меню браузера</b>.</li>
        <li>Выбери <b>«Добавить на главный экран»</b>, затем «Установить приложение».</li>
        <li>Подтверди установку. Иконка появится рядом с другими приложениями.</li>
      </>}
    </ol>
  )
}

export function InstallAppCard({ profileId, settings = false, admin = false }: { profileId: string; settings?: boolean; admin?: boolean }) {
  const mode = useSyncExternalStore(subscribeInstall, installMode)
  const [later, setLater] = useState(() => isPostponed(profileId))
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const id = useId()
  if (mode === 'hidden' || (!settings && later)) return null

  function postpone() {
    remindLater(profileId)
    setLater(true)
    setExpanded(false)
  }

  async function onInstall() {
    if (expanded || mode !== 'native') {
      setExpanded(!expanded)
      return
    }
    setBusy(true)
    const result = await requestInstall()
    setBusy(false)
    if (result === 'dismissed') postpone()
    if (result === 'manual') setExpanded(true)
  }

  return (
    <section className="install-card" aria-labelledby={id}>
      <div className="install-intro">
        <div className="install-icon" aria-hidden="true">
          <img src="/brand/almiron-192.png" alt="" width="62" height="62" />
        </div>
        <div>
          <h2 id={id}>Альмирон на телефоне</h2>
          <p>{admin ? 'Открывайте очередь проверки и получайте пуши о сдаче работ.' : 'Открывай уроки и задания с главного экрана.'}</p>
        </div>
        {!settings && <button type="button" className="install-close" aria-label="Напомнить через две недели" onClick={postpone}>
          <X size={19} aria-hidden />
        </button>}
      </div>
      <button type="button" className="install-action" onClick={onInstall} disabled={busy}
        aria-expanded={mode !== 'native' || expanded ? expanded : undefined}
        aria-controls={expanded ? id + '-steps' : undefined}>
        {expanded ? <ChevronUp size={18} aria-hidden /> : <ArrowDownToLine size={18} aria-hidden />}
        {expanded ? 'Свернуть' : mode === 'native' ? 'Установить приложение' : 'Как установить'}
      </button>
      {expanded && <div className="install-steps" id={id + '-steps'}>
        <Instructions mode={mode} />
        {!settings && <button type="button" onClick={postpone}>Понятно</button>}
      </div>}
    </section>
  )
}
