import { Check, Plus } from 'lucide-react'
import { useAttachSelectionStore } from '@/store/attachStore'

export function AttachTaskButton({ taskId }: { taskId: string }) {
  const selected = useAttachSelectionStore(s => s.items.some(item => item.catalog_task_id === taskId))
  const addItem = useAttachSelectionStore(s => s.addItem)
  const removeItem = useAttachSelectionStore(s => s.removeItem)

  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={() => {
        if (selected) removeItem(taskId)
        else addItem(taskId)
      }}
      className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-amber-50 px-3 py-2 text-sm font-medium text-amber-800 ring-1 ring-amber-200 hover:bg-amber-100"
    >
      {selected ? <Check size={15} /> : <Plus size={15} />}
      {selected ? 'Выбрано для урока' : 'Выбрать для урока'}
    </button>
  )
}
