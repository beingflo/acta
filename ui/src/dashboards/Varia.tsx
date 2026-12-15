import { createEffect, createSignal, onCleanup, onMount } from 'solid-js'

import TimeSeriesTile from '../components/TimeSeriesTile'
import VariaStats from '../components/VariaStats'
import { fetchData } from '../lib/api'
import { sourceFills } from '../lib/palette'
import { type Bucket, variaAccountsSql, variaNewOpsSql } from '../lib/query'
import { range } from '../lib/range'
import { autoRefresh } from '../lib/refresh'

/** The varia sync service: periodic account snapshots plus its request log. */
const SOURCE = 'varia'

/**
 * Usage per account. A strip of scalars summarises the newest snapshot, then
 * one full-width chart draws new ops per bucket as a stack, one slice per
 * account. The accounts are read from the selected window rather than
 * hardcoded, so the chart follows accounts that appear or disappear.
 */
export default function Varia() {
  const [accounts, setAccounts] = createSignal<string[] | null>(null)
  let requestId = 0

  const load = async () => {
    const request = ++requestId
    const { from, to } = range()
    try {
      const next = await fetchData<string[]>(variaAccountsSql(SOURCE, from, to))
      if (request === requestId) setAccounts(next ?? [])
    } catch (error) {
      if (request === requestId) console.warn('varia accounts query failed', error)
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

  const series = () => {
    const names = accounts()
    if (!names || names.length === 0) return [{ label: 'Ops', expr: '' }]
    return names.map((account) => ({ label: account, expr: account }))
  }

  const query = (from: Date, to: Date, bucket: Bucket) =>
    variaNewOpsSql({
      source: SOURCE,
      accounts: accounts() ?? [],
      bucket: bucket.sql,
      from,
      to,
    })

  return (
    <div class="dashboard varia">
      <VariaStats source={SOURCE} />
      <TimeSeriesTile
        wide
        bars
        stacked
        title="New ops per user"
        series={series()}
        query={query}
        fills={sourceFills(
          series().map((entry) => entry.label),
          accounts() ?? [],
        )}
        yLabel="Ops"
        height={420}
      />
    </div>
  )
}
