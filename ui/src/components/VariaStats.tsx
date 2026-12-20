import { createEffect, createMemo, createSignal, onCleanup, onMount } from 'solid-js'

import { fetchData } from '../lib/api'
import { byteParts, formatAge, formatCompact } from '../lib/format'
import { type VariaOverview, variaOverviewSql } from '../lib/query'
import { range } from '../lib/range'
import { autoRefresh } from '../lib/refresh'
import StatsStrip, { type Stat } from './StatsStrip'

/**
 * Scalars above the varia chart: the newest account snapshot in the window —
 * how many accounts it covers, its total ops and stored bytes, the average
 * daily increase in ops over the window, and bytes per op — and how long ago
 * the service last reported one. The age is taken over the whole dataset, so a
 * stopped reporter stays visible when the window is stepped back in time.
 */
export default function VariaStats(props: { source: string }) {
  const [overview, setOverview] = createSignal<VariaOverview | null>(null)
  let requestId = 0

  const load = async () => {
    const request = ++requestId
    const { from, to } = range()
    try {
      const next = await fetchData<VariaOverview>(
        variaOverviewSql(props.source, from, to),
      )
      if (request === requestId) setOverview(next)
    } catch (error) {
      if (request === requestId) console.warn('varia stats query failed', error)
    }
  }

  createEffect(() => {
    range() // re-run when the selected window changes
    void load()
  })

  onMount(() => {
    onCleanup(autoRefresh(load))
    onCleanup(() => {
      requestId++ // drop replies that are still in flight
    })
  })

  const stats = createMemo((): Stat[] => {
    const current = overview()
    const newestAge =
      current?.newest == null ? null : Date.now() / 1000 - current.newest
    const size = current?.bytes == null ? null : byteParts(current.bytes)
    const accounts = current?.accounts ?? null
    const perAccount =
      current?.ops != null && accounts != null && accounts > 0
        ? formatCompact(current.ops / accounts)
        : null
    const perOp =
      current?.bytes != null && current?.ops != null && current.ops > 0
        ? byteParts(current.bytes / current.ops)
        : null

    return [
      {
        label: 'Accounts',
        value: accounts === null ? '—' : String(accounts),
        detail: accounts === null ? undefined : 'latest report',
      },
      {
        label: 'Total ops',
        value: current?.ops == null ? '—' : formatCompact(current.ops),
        detail: perAccount ? `${perAccount} per account` : undefined,
      },
      {
        label: 'New ops / day',
        value:
          current?.new_ops_per_day == null
            ? '—'
            : formatCompact(current.new_ops_per_day),
        detail: current?.new_ops_per_day == null ? undefined : 'avg over range',
      },
      {
        label: 'Stored bytes',
        value: size?.value ?? '—',
        unit: size?.unit,
        detail: size === null ? undefined : 'latest report',
      },
      {
        label: 'Bytes / op',
        value: perOp?.value ?? '—',
        unit: perOp ? `${perOp.unit}/op` : undefined,
        detail: perOp === null ? undefined : 'latest report',
      },
      {
        label: 'Newest report',
        value: newestAge === null ? '—' : formatAge(newestAge),
        unit: newestAge === null ? undefined : 'ago',
        detail: current ? `${formatCompact(current.reports)} in range` : undefined,
      },
    ]
  })

  return <StatsStrip stats={stats()} />
}
