import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { DashboardLayout } from '@/components/layout/DashboardLayout'
import { DashboardPage } from '@/pages/DashboardPage'
import { useAuthStore } from '@/store/authStore'
import { useStaffModeStore } from '@/store/staffModeStore'

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ signOut: vi.fn() }),
}))

vi.mock('@/hooks/useSidebarBadges', () => ({
  useSidebarBadges: () => ({}),
}))

vi.mock('@/components/demo/ImpersonationBanner', () => ({
  ImpersonationBanner: () => null,
}))

vi.mock('@/components/shared/SupportWidget', () => ({
  SupportWidget: () => null,
}))

const ADMIN_ID = 'admin-profile'

function setProfile(role: string, id: string) {
  useAuthStore.setState({
    profile: {
      id,
      email: 'owner@example.com',
      full_name: 'Тестовый преподаватель',
      role,
      created_at: '2026-08-04T00:00:00.000Z',
      updated_at: '2026-08-04T00:00:00.000Z',
    },
    loading: false,
  } as any)
}

function renderLayout() {
  return render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <Routes>
        <Route element={<DashboardLayout />}>
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route path="/teacher" element={<div>teacher-cabinet</div>} />
          <Route path="/admin" element={<div>admin-cabinet</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

describe('Режим кабинета после входа', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    useStaffModeStore.setState({ mode: 'teacher', mobilePreview: false, profileId: null })
    setProfile('admin', ADMIN_ID)
  })

  it.each(['admin', 'owner'])('открывает кабинет учителя для %s', async (role) => {
    setProfile(role, ADMIN_ID)
    localStorage.setItem(`almiron:staff-mode:${ADMIN_ID}`, 'admin')
    renderLayout()

    expect(await screen.findByText('teacher-cabinet')).toBeInTheDocument()
    expect(screen.getByTestId('staff-mode-teacher')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('Как заходим?')).not.toBeInTheDocument()
  })

  it('плашка переключает на панель администратора', async () => {
    renderLayout()
    await screen.findByText('teacher-cabinet')

    fireEvent.click(screen.getByTestId('staff-mode-admin'))
    expect(await screen.findByText('admin-cabinet')).toBeInTheDocument()
    expect(screen.getByTestId('staff-mode-admin')).toHaveAttribute('aria-pressed', 'true')
  })
})
