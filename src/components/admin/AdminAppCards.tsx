import { useEffect, useState } from 'react'
import { adminPushAllowed } from '@/lib/studentPush'
import { InstallAppCard } from '@/components/student/InstallAppCard'
import { StudentPushCard } from '@/components/student/StudentPushCard'

type Props = { profileId: string; section?: 'profile' | 'notifications' }

export function AdminAppCards({ profileId, section }: Props) {
  const [allowedId, setAllowedId] = useState('')
  useEffect(() => {
    if (!window.isSecureContext || !window.matchMedia) return
    const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || navigator.maxTouchPoints > 1
    if (!mobile && !matchMedia('(display-mode: standalone)').matches) return
    let live = true
    void adminPushAllowed(profileId)
      .then(ok => { if (live && ok) setAllowedId(profileId) })
      .catch(() => { /* An unavailable push service must not block the review queue. */ })
    return () => { live = false }
  }, [profileId])
  if (!allowedId || allowedId !== profileId) return null
  return <>
    {section !== 'notifications' && <InstallAppCard profileId={profileId} settings={!!section} admin />}
    {section !== 'profile' && <StudentPushCard profileId={profileId} settings={!!section} admin />}
  </>
}
