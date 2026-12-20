import { Clock3Icon } from 'lucide-react'
import type { ScheduledReplySummary } from '@open-mercato/cezar-api-client'

export function ScheduledReplyLabel({ reply, compact = false }: { reply: ScheduledReplySummary; compact?: boolean }) {
  const when = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
  }).format(new Date(reply.dueAt))
  const labels = {
    pending: `Reply at ${when} UTC`,
    delivering: 'Delivering reply',
    held: 'Reply needs confirmation',
    unknown: 'Reply delivery unconfirmed',
    missed: 'Reply missed',
    failed: 'Reply failed',
    accepted: 'Reply sent',
    cancelled: 'Reply cancelled',
  }
  return (
    <span data-slot="task-scheduled-reply" title={labels[reply.status]}
      className={compact ? "inline-flex shrink-0 text-muted-foreground" : "flex min-w-0 max-w-48 shrink items-center gap-1 text-xs text-muted-foreground"}>
      <Clock3Icon className="size-3 shrink-0" aria-hidden="true" />
      <span className={compact ? "sr-only" : "truncate"}>{labels[reply.status]}</span>
    </span>
  )
}
