import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { queryScope, zonedParts, zonedWallTimeToUtc } from '@open-mercato/cezar-api-client'

import { scheduledReplyApi } from '@/api/client'
import { Button } from '@/components/ui/button'
import { ScheduleDateTimeFields } from '@/components/start-time-picker'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'

const statusLabels = {
  pending: 'Scheduled',
  delivering: 'Delivering',
  held: 'Needs confirmation',
  unknown: 'Delivery unconfirmed',
  missed: 'Missed',
  failed: 'Failed',
  accepted: 'Sent',
  cancelled: 'Cancelled',
}

function parseTime(value: string, zone: string): string {
  const fields = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/)
  if (!fields) throw new Error('Choose a date and time.')
  const [, yr, mo, dy, hr, min] = fields
  const year = Number(yr)
  const month = Number(mo)
  const day = Number(dy)
  const hour = Number(hr)
  const minute = Number(min)
  const at = zonedWallTimeToUtc(year, month, day, hour, minute, zone)
  const wall = at === null ? null : zonedParts(at, zone)
  if (at === null || !wall || wall.year !== year || wall.month !== month || wall.day !== day ||
    wall.hour !== hour || wall.minute !== minute) throw new Error('That time does not exist in the server’s time zone.')
  if (at <= Date.now()) throw new Error('Choose a future time.')
  return new Date(at).toISOString()
}

export function useScheduledReplyControl({ runId, draftText, blocked, onSchedule }: {
  runId: string
  draftText: string
  blocked?: string
  onSchedule: (schedule: () => Promise<unknown>) => Promise<unknown>
}) {
  const queryClient = useQueryClient()
  const api = scheduledReplyApi(runId)
  const query = useQuery({
    queryKey: [queryScope(), 'scheduled-reply', runId],
    queryFn: ({ signal }) => api.read(signal),
    retry: false,
    refetchInterval: (query) => query.state.data?.reply ? 5_000 : false,
  })
  const [mode, setMode] = useState<'create' | 'edit' | 'reschedule'>()
  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const data = query.data
  if (!data) return { option: null, card: null }
  const { reply, timeZone, cancellationReason } = data
  const scheduleBlocked = blocked ?? (data.enabled ? undefined : 'Scheduling is disabled on this server.')
  const canEdit = reply && reply.status !== 'unknown' && reply.status !== 'delivering'

  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await action()
      void queryClient.invalidateQueries({ queryKey: ['workspace', 'runs-index'] })
      void queryClient.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[1] === 'runs' && queryKey[2] === 'list',
      })
      setMode(undefined)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error))
    } finally {
      await query.refetch()
      setBusy(false)
    }
  }

  const editor = mode && (mode === 'create' ? !reply : canEdit) ? (
    <form className="flex flex-wrap items-end gap-2 rounded-md border bg-background p-3" onSubmit={(event) => {
      event.preventDefault()
      event.stopPropagation()
      void perform(async () => {
        if (mode === 'create') {
          if (scheduleBlocked) throw new Error(scheduleBlocked)
          const dueAt = parseTime(`${date}T${time}`, timeZone)
          await onSchedule(() => api.create({ text: draftText, dueAt }))
        } else if (reply && mode === 'edit') {
          await api.edit({ expectedRevision: reply.revision, text })
        } else if (reply) {
          await api.edit({ expectedRevision: reply.revision, dueAt: parseTime(`${date}T${time}`, timeZone) })
        }
      })
    }}>
      {mode === 'edit' ? <Textarea aria-label="Scheduled reply text" required value={text} onChange={(event) => setText(event.target.value)} />
        : <ScheduleDateTimeFields timeZone={timeZone} date={date} time={time}
            onDateChange={setDate} onTimeChange={setTime} required />}
      <Button type="submit" size="sm" disabled={busy}>{mode === 'create' ? 'Schedule reply' : 'Save'}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setMode(undefined)}>Close</Button>
    </form>
  ) : null
  const option = !reply ? (
    <div className="w-full space-y-2">
      {mode === 'create' ? editor : (
        <Button type="button" size="sm" variant="outline" disabled={busy || !!scheduleBlocked || !draftText.trim()}
          onClick={() => { setDate(''); setTime(''); setMode('create') }}>Send later</Button>
      )}
      {scheduleBlocked ? <p className="text-xs text-muted-foreground">{scheduleBlocked}</p> : null}
    </div>
  ) : null

  const card = reply || cancellationReason ? (
    <div className="space-y-2 text-sm" data-slot="scheduled-reply">
      {reply ? (
        <div className="space-y-2 rounded-md border bg-background p-3">
          <div className="font-medium">
            {statusLabels[reply.status]} · {new Intl.DateTimeFormat(undefined, {
              dateStyle: 'medium', timeStyle: 'short', timeZone,
            }).format(new Date(reply.dueAt))} ({timeZone})
          </div>
          <p className="whitespace-pre-wrap break-words">{reply.text}</p>
          {reply.reason ? <p className="text-muted-foreground">{reply.reason}</p> : null}
          {reply.status === 'pending' && !data.enabled ? <p className="text-muted-foreground">{scheduleBlocked}</p> : null}
          <div className="flex flex-wrap gap-2">
            {canEdit ? <>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setText(reply.text); setMode('edit') }}>Edit</Button>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setDate(''); setTime(''); setMode('reschedule') }}>Reschedule</Button>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void perform(() => api.deliver(reply.status === 'failed' ? 'retry' : 'send-now', reply.revision))}>
                {reply.status === 'failed' ? 'Retry' : 'Send now'}
              </Button>
            </> : null}
            {reply.status !== 'delivering' ? (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void perform(() => api.cancel(reply.revision))}>Cancel</Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {!reply && cancellationReason ? <p className="text-xs text-muted-foreground">{cancellationReason}</p> : null}
      {mode !== 'create' ? editor : null}
    </div>
  ) : null
  return { option, card }
}
