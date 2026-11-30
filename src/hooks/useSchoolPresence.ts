import { useEffect, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { useAuthStore } from '@/store/authStore'
import {
  PRESENCE_POLL_MS, PRESENCE_TOUCH_MS, PRESENCE_WINDOW_S,
  getLastActivityAt, noteActivity, parseOnline, samePeople, shouldTouch,
  type PresencePerson,
} from '@/lib/schoolPresence'

/** Что считается действием на платформе. Только факт, без подробностей. */
const ACTIVITY_EVENTS = ['pointerdown', 'keydown'] as const

/**
 * Отметка «я на платформе».
 *
 * Вызывается ОДИН раз на приложение — компонентом `SchoolPresencePublisher`,
 * смонтированным на всё защищённое поддерево. Отметиться должны все вошедшие:
 * по этим отметкам админ видит школу, а преподаватель — своих учеников.
 *
 * РАНЬШЕ отметки шли только при видимой вкладке, и это было неверно: файлы,
 * ссылки и часть видео открываются в новой вкладке, так что ученик, читающий
 * конспект, пропадал из «Сейчас в школе» через 45 секунд. Панель показывала,
 * у кого вкладка на переднем плане, а не кто занимается.
 *
 * ТЕПЕРЬ — льготный период. Вкладка видна: такт 60 с. Вкладка в фоне: такт
 * 60 с, но только пока с последнего действия прошло меньше получаса. Дальше
 * молчим — вкладка, забытая на ночь, ресурсы не жжёт.
 *
 * Решение вынесено в `shouldTouch`, чтобы правило проверялось без часов.
 */
/** Отметка присутствия: не дольше 5 с и не чаще раза в минуту. */
export const TOUCH_TIMEOUT_MS = 5_000
export const TOUCH_MIN_GAP_MS = PRESENCE_TOUCH_MS

function readSharedTouch(key: string): number {
  try { return Number(localStorage.getItem(key)) || 0 } catch { return 0 }
}

function saveSharedTouch(key: string, at: number): void {
  try { localStorage.setItem(key, String(at)) } catch { /* storage can be unavailable */ }
}

export function useSchoolPresence() {
  const profile = useAuthStore(s => s.profile)
  const profileId = profile?.id ?? null
  const measureTime = profile?.role === 'student'

  useEffect(() => {
    // Гость ничего не отмечает: не вошёл — не «онлайн в школе».
    if (!profileId) return

    let stopped = false
    let lastTouchAt = 0
    let inFlight = false
    let timeRpcAvailable = true

    async function touch(fn: string) {
      type Response = { error?: { code?: string } | null }
      type Touch = PromiseLike<Response> & { abortSignal?: (s: AbortSignal) => PromiseLike<Response> }
      const call = (supabase as unknown as { rpc: (name: string) => Touch }).rpc(fn)
      return call.abortSignal ? call.abortSignal(AbortSignal.timeout(TOUCH_TIMEOUT_MS)) : call
    }

    function sendTouch(now: number) {
      // 27.10 (письмо ЛК_СРОЧНО_шторм_запросов_программа_курса.md): отметка
      // уходила на КАЖДЫЙ клик и нажатие клавиши, а при плохой сети висела
      // ~21 с. Теперь — не чаще раза в минуту, не пока предыдущая
      // в пути, и обрыв через TOUCH_TIMEOUT_MS без повтора.
      if (inFlight || now - lastTouchAt < TOUCH_MIN_GAP_MS) return
      lastTouchAt = now
      inFlight = true
      // Ошибку глушим намеренно: отметка присутствия не должна мешать работе,
      // как и счётчик визитов в App.tsx. Не прошла — человек пропадёт из
      // списка по истечении окна, и это честнее, чем сломанный экран.
      const key = `almiron:presence:${profileId}`
      async function update(share: boolean) {
        if (stopped) return
        const timed = measureTime && timeRpcAvailable && !document.hidden
        if (share && now - readSharedTouch(timed ? `${key}:visible` : key) < TOUCH_MIN_GAP_MS) return
        if (timed) {
          const { error } = await touch('school_presence_touch_with_time')
          if (stopped) return
          if (!error) {
            if (share) {
              saveSharedTouch(key, now)
              saveSharedTouch(`${key}:visible`, now)
            }
            return
          }
          if (error.code !== 'PGRST202' && error.code !== '42883') return
          timeRpcAvailable = false
        }
        const { error } = await touch('school_presence_touch')
        if (share && !error && !stopped) saveSharedTouch(key, now)
      }

      async function send() {
        try {
          if (navigator.locks) {
            await navigator.locks.request(key, async () => { await update(true) })
          } else {
            await update(false)
          }
        } catch {
          // Присутствие не должно мешать работе при сбое сети.
        } finally {
          inFlight = false
        }
      }
      void send()
    }

    function tick() {
      if (stopped) return
      const now = Date.now()
      const hidden = typeof document !== 'undefined' && document.hidden
      if (shouldTouch(now, { hidden, lastTouchAt, lastActivityAt: getLastActivityAt() })) {
        sendTouch(now)
      }
    }

    /**
     * Действие человека: клик, ввод, возвращение на вкладку.
     *
     * Слушатели глобальные и намеренно грубые — им достаточно ЗНАТЬ, что
     * человек что-то сделал. Открытие материала (ссылка с `target="_blank"`)
     * сюда попадает само: клик по ней происходит на нашей странице. Так
     * правило работает и для тех мест, которые про присутствие не знают, —
     * и ни одно из них не приходится править.
     */
    function onActivity() {
      if (stopped) return
      const now = Date.now()
      noteActivity(now)
      // Действие продлевает льготный период, но не создаёт лишних
      // запросов: повторная отметка допустима только через минуту.
      sendTouch(now)
    }

    function onVisibility() {
      // Уход в фон действием НЕ считается: иначе вкладка, брошенная в фоне,
      // продлевала бы себе льготный период сама.
      if (typeof document !== 'undefined' && document.hidden) return
      onActivity()
    }

    onActivity()
    const timer = setInterval(tick, PRESENCE_TOUCH_MS)
    for (const name of ACTIVITY_EVENTS) {
      document.addEventListener(name, onActivity, { passive: true })
    }
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      stopped = true
      clearInterval(timer)
      for (const name of ACTIVITY_EVENTS) document.removeEventListener(name, onActivity)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [profileId, measureTime])
}

/**
 * Кто сейчас на платформе — для панели админа.
 *
 * Опрос раз в 15 секунд, и только при видимой вкладке. Подписки на таблицу
 * НЕТ намеренно: при отметке раз в 20 секунд на каждого она дала бы поток
 * событий ради числа, которое и так обновляется опросом.
 *
 * `ok` отличает «никого нет» от «список не прочитался»: оба состояния выглядят
 * пустым списком, и молчание тут соврало бы.
 */
export function useOnlinePeople(): { people: PresencePerson[]; ok: boolean } {
  const [people, setPeople] = useState<PresencePerson[]>([])
  const [ok, setOk] = useState(false)
  // Держим последний состав в ref, чтобы сравнивать без перезапуска эффекта.
  const peopleRef = useRef<PresencePerson[]>([])

  useEffect(() => {
    let stopped = false

    async function load() {
      if (stopped) return
      if (typeof document !== 'undefined' && document.hidden) return

      const { data, error } = await (supabase as any)
        .rpc('school_presence_online', { p_seconds: PRESENCE_WINDOW_S })
      if (stopped) return

      if (error) {
        // Отказ — это не «никого нет». Экран разводит эти состояния словами.
        setOk(false)
        return
      }

      const next = parseOnline(data)
      setOk(true)
      // Тот же состав — не трогаем состояние: у людей меняется только
      // `seen_at`, а он на экран не идёт, и перерисовка была бы холостой.
      if (!samePeople(next, peopleRef.current)) {
        peopleRef.current = next
        setPeople(next)
      }
    }

    void load()
    const timer = setInterval(() => { void load() }, PRESENCE_POLL_MS)
    // Вернулись на вкладку — обновляем сразу: за время в фоне список устарел.
    const onVisible = () => { void load() }
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      stopped = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  return { people, ok }
}
