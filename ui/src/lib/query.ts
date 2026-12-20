/** Query helpers: resolution selection and the SQL issued to `/api/data`. */

import type uPlot from 'uplot'

export type Series = {
  label: string
  /**
   * Raw DuckDB aggregate expression. Cast Variant fields to their concrete type
   * before aggregating: aggregates over a raw floating-point Variant field are
   * silently wrong (e.g. `avg(data.temperature)` vs `avg(data.temperature::DOUBLE)`).
   */
  expr: string
  /**
   * Aggregates of the same bucket that are fetched for the tooltip but never
   * plotted: the absolute a percentage stands for, such as memory in MB or disk
   * in GB. Drawn on the chart's axis they would be a second quantity in another
   * unit, so they only reach `note`.
   */
  extras?: string[]
  /** The tooltip's second line for this series, given `extras` in order. Null
   *  leaves the line out, for a bucket whose row carries no reading. */
  note?: (values: (number | null)[]) => string | null
}

const UNITS: Record<string, number> = {
  millisecond: 1,
  second: 1_000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
}

const NICE: [number, keyof typeof UNITS][] = [
  // Sub-second buckets, so a window shorter than a second still has more than
  // one bucket to draw.
  [10, 'millisecond'],
  [20, 'millisecond'],
  [50, 'millisecond'],
  [100, 'millisecond'],
  [200, 'millisecond'],
  [500, 'millisecond'],
  [1, 'second'],
  [2, 'second'],
  [5, 'second'],
  [10, 'second'],
  [15, 'second'],
  [30, 'second'],
  [1, 'minute'],
  [2, 'minute'],
  [5, 'minute'],
  [10, 'minute'],
  [15, 'minute'],
  [30, 'minute'],
  [1, 'hour'],
  [2, 'hour'],
  [3, 'hour'],
  [6, 'hour'],
  [12, 'hour'],
  [1, 'day'],
  [2, 'day'],
  [7, 'day'],
  [14, 'day'],
  [30, 'day'],
  [90, 'day'],
  [365, 'day'],
]

export type Bucket = {
  /** SQL interval literal. */
  sql: string
  /** The same interval in milliseconds, for rebuilding the bucket grid. */
  ms: number
}

/** The narrowest bucket `/api/series` accepts (`service/src/metrics.rs`). A
 *  metric tile must not ask for anything finer: a wide tile over a short window
 *  would pick 500 ms and the service answers 400, which the tile can only show
 *  as an empty chart. SQL tiles are not affected — their bucket is written into
 *  the query, so sub-second buckets work there. */
export const METRIC_MIN_BUCKET_MS = 1_000

/**
 * Pick a bucket width for at most one point per `pxPerBucket` pixels, snapped to
 * a nice interval. Rounded up, not down: a finer bucket would return more points
 * than the chart has pixels, which are drawn on top of each other and cost rows
 * for nothing. Keeps the response small no matter how wide the range is, and
 * lets bars be spaced more coarsely than a line's points.
 */
export function bucketFor(
  from: Date,
  to: Date,
  widthPx: number,
  pxPerBucket = 1,
  /** The narrowest bucket the caller's endpoint accepts; see
   *  `METRIC_MIN_BUCKET_MS`. Zero leaves the whole ladder available. */
  minMs = 0,
): Bucket {
  const points = Math.max(widthPx / pxPerBucket, 1)
  const target = Math.max((to.getTime() - from.getTime()) / points, 1)
  let best = NICE[NICE.length - 1]
  for (const candidate of NICE) {
    const ms = candidate[0] * UNITS[candidate[1]]
    if (ms >= target && ms >= minMs) {
      best = candidate
      break
    }
  }
  return { sql: `${best[0]} ${best[1]}s`, ms: best[0] * UNITS[best[1]] }
}

/** One query returning a single JSON array of `{ t, s0, s1, ... }` points. */
export function timeSeriesSql(options: {
  /** Omit to count every source, as the acta dashboard's overview does. */
  source?: string
  series: Series[]
  bucket: string
  from: Date
  /** Extra `AND` clauses, escaped by the caller: what the tile is narrowed to
   *  beyond its source — a subset of one source's rows, say. */
  where?: string
  to: Date
}): string {
  const aggregates = options.series.map((s, i) => `${s.expr} AS s${i}`).join(',\n         ')
  // The tooltip's absolutes ride in the same bucket: one more aggregate per
  // `extras` entry, packed into the point with the plotted columns.
  const extras = options.series.flatMap((s, i) =>
    (s.extras ?? []).map((expr, j) => `${expr} AS x${i}_${j}`),
  )
  const columns = [aggregates, ...extras].join(',\n         ')
  const fields = options.series
    .flatMap((s, i) => [
      `s${i} := s${i}`,
      ...(s.extras ?? []).map((_, j) => `x${i}_${j} := x${i}_${j}`),
    ])
    .join(', ')
  const source =
    options.source === undefined ? '' : `\n    AND source = '${escape(options.source)}'`
  // `timestamp` is TIMESTAMPTZ; cast to naive UTC before time functions. The
  // bundled DuckDB has no ICU extension, so tz-aware functions are unavailable.
  return `SELECT coalesce(
           to_json(array_agg(struct_pack(t := epoch(b), ${fields}) ORDER BY b)),
           '[]'::JSON
         )::VARCHAR
FROM (
  SELECT time_bucket(INTERVAL '${options.bucket}', CAST(timestamp AS TIMESTAMP)) AS b,
         ${columns}
  FROM events
  WHERE timestamp >= TIMESTAMPTZ '${options.from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${options.to.toISOString()}'${source}${options.where ?? ''}
  GROUP BY 1
)`
}

export type BucketGrid = {
  from: Date
  to: Date
  bucketMs: number
  /** Value for a bucket the reply has no row for. */
  fill: number | null
}

/** Convert `{ t, s0, ... }` rows into uPlot's column-oriented format. */
export function toAligned(
  rows: Array<Record<string, number | string>>,
  seriesCount: number,
  grid?: BucketGrid,
): uPlot.AlignedData {
  if (grid) return onGrid(rows, seriesCount, grid)
  // `t` is epoch seconds; uPlot expects that for a time axis.
  const timestamps = rows.map((row) => Number(row.t))
  const columns = Array.from({ length: seriesCount }, (_, i) =>
    rows.map((row) => {
      const value = row[`s${i}`]
      return typeof value === 'number' ? value : null
    }),
  )
  return [timestamps, ...columns] as uPlot.AlignedData
}

/**
 * Lay the reply out on every bucket of the range. A bucket with no events is
 * absent from a `GROUP BY`, and a bar chart needs those holes filled: uPlot
 * draws each bar up to the next point, so a missing bucket would become one
 * absurdly wide bar instead of a gap.
 *
 * The grid is stepped out from a bucket the reply actually returned rather than
 * computed from the epoch: DuckDB aligns multi-day buckets to its own origin
 * (2000-01-01), not to midnight UTC, so guessing the alignment drops every row.
 */
function onGrid(
  rows: Array<Record<string, number | string>>,
  seriesCount: number,
  grid: BucketGrid,
): uPlot.AlignedData {
  const byBucket = new Map<number, Record<string, number | string>>()
  let first: number | null = null
  for (const row of rows) {
    const at = Math.round(Number(row.t) * 1000)
    byBucket.set(at, row)
    if (first === null || at < first) first = at
  }
  // No rows at all: no anchor to align to, and nothing to plot.
  const emptyColumns = () =>
    Array.from({ length: seriesCount }, () => [] as (number | null)[])
  if (first === null) return [[], ...emptyColumns()] as uPlot.AlignedData

  // Empty buckets on either side are real zeros, so the bars span the window
  // the user asked for, not just the span that happened to see traffic.
  let start = first
  while (start - grid.bucketMs >= grid.from.getTime()) start -= grid.bucketMs

  const timestamps: number[] = []
  const values = emptyColumns()
  for (let at = start; at < grid.to.getTime(); at += grid.bucketMs) {
    const row = byBucket.get(at)
    timestamps.push(at / 1000)
    for (let i = 0; i < seriesCount; i++) {
      const value = row?.[`s${i}`]
      values[i].push(typeof value === 'number' ? value : grid.fill)
    }
  }
  return [timestamps, ...values] as uPlot.AlignedData
}

/** Location fixes as `{ t, lon, lat }`, in time order, for the map tile: where
 *  each one is and when it was taken, so the map can say when a piece of the
 *  track happened. Seconds are cast to a whole number — a year of fixes is most
 *  of a megabyte already, and `1762156179.0` spends two bytes a row on nothing. */
export function locationPointsSql(from: Date, to: Date): string {
  return `SELECT coalesce(
           to_json(array_agg(struct_pack(t := t, lon := lon, lat := lat) ORDER BY ts)),
           '[]'::JSON
         )::VARCHAR
FROM (
  SELECT timestamp AS ts,
         CAST(epoch(CAST(timestamp AS TIMESTAMP)) AS BIGINT) AS t,
         data.geometry.coordinates[1]::DOUBLE AS lon,
         data.geometry.coordinates[2]::DOUBLE AS lat
  FROM events
  WHERE source = 'location_florian'
    AND data.geometry.type = 'Point'
    AND timestamp >= TIMESTAMPTZ '${from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'
)`
}

/**
 * One point per fix, `{ t, s0 }`, with `expr` read off the fix's own payload.
 *
 * Not bucketed, for the reason the presence chart is not: the tracker reports
 * only while the phone moves, so a bucket would move a real sample to the
 * bucket's edge and invent a value for the quiet stretches around it.
 */
function fixSeriesSql(from: Date, to: Date, expr: string): string {
  return `SELECT coalesce(to_json(array_agg(struct_pack(t := t, s0 := v) ORDER BY t)),
           '[]'::JSON)::VARCHAR
FROM (
  SELECT epoch(CAST(timestamp AS TIMESTAMP)) AS t,
         ${expr} AS v
  FROM events
  WHERE source = 'location_florian'
    AND ${IS_FIX}
    AND ${eventWindow(from, to)}
)`
}

/** Altitude per fix, in metres. `0` is dropped: the phone writes it when it has
 *  no altitude at all, and plotted as sea level it drew dips to the bottom of the
 *  chart on a day spent at 400 m. The rest is the reading, error and all — the
 *  values reach 2,200 m on a day in the mountains and 10.8 km on a flight, which
 *  is the data doing its job. Fixes are sparse, so this is the shape of a day
 *  out rather than an elevation profile of the ground. */
export function locationAltitudeSql(from: Date, to: Date): string {
  return fixSeriesSql(from, to, 'nullif(TRY_CAST(data.properties.altitude AS DOUBLE), 0)')
}

/** Battery charge per fix, in percent. The phone quantises it to five-point
 *  steps, which the chart draws as steps: a slope would suggest a discharge
 *  nobody measured. */
export function locationBatterySql(from: Date, to: Date): string {
  return fixSeriesSql(from, to, 'TRY_CAST(data.properties.battery_level AS DOUBLE) * 100')
}

/** When each fix in the window happened, as epoch seconds: the range strip's
 *  stems, which say when the phone was moving and take the drag that narrows the
 *  window. */
export function locationFixTimesSql(from: Date, to: Date): string {
  return `SELECT coalesce(to_json(array_agg(epoch(CAST(timestamp AS TIMESTAMP)) ORDER BY timestamp)),
           '[]'::JSON)::VARCHAR
FROM events
WHERE source = 'location_florian'
  AND ${IS_FIX}
  AND ${eventWindow(from, to)}`
}

function escape(value: string): string {
  return value.replace(/'/g, "''")
}

/** The window every events query shares, across all sources. */
function eventWindow(from: Date, to: Date): string {
  return `timestamp >= TIMESTAMPTZ '${from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'`
}

/** One row of any source, as the acta table renders it. */
export type EventRow = {
  /** Event time in microseconds since the epoch, and the table's page cursor. */
  us: number
  source: string | null
  /** The payload as compact JSON text: the table shows it whole rather than
   *  flattening it into a column per key, which no two sources share. */
  data: string | null
}

/** Scalars for the acta stats strip. */
export type Overview = {
  /** Rows in the selected window. */
  rows: number
  /** Distinct sources in the window. */
  sources: number
  /** Their names, in no particular order. */
  source_names: string[]
  /** Rows in the window's final hour. */
  last_hour: number
  /** Newest event anywhere, in epoch seconds; null on an empty dataset. */
  newest: number | null
}

/**
 * Totals over the selected window. `newest` is taken over the whole dataset
 * rather than the window, so the age of the last event still tells the truth
 * when the window has been stepped back in time.
 */
export function overviewSql(from: Date, to: Date): string {
  const lastHour = new Date(to.getTime() - 3_600_000).toISOString()
  return `SELECT to_json(struct_pack(
           rows := count(*),
           sources := count(DISTINCT source),
           source_names := coalesce(list(DISTINCT source), []),
           last_hour := count(*) FILTER (WHERE timestamp >= TIMESTAMPTZ '${lastHour}'),
           newest := (SELECT epoch(CAST(max(timestamp) AS TIMESTAMP)) FROM events)
         ))::VARCHAR
FROM events
WHERE timestamp >= TIMESTAMPTZ '${from.toISOString()}'
  AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'`
}

/** What the Parquet files on disk add up to. */
export type FileStats = {
  bytes: number
  rows: number
  files: number
}

/** The backup's own report: one row per S3 pass, in the `acta-backup` source. */
export type BackupStats = {
  /** Passes ever recorded. Zero means the backup is off, not that it is failing. */
  passes: number
  /** Epoch seconds of the newest error-free pass; null when none ever finished. */
  last_success: number | null
  /** Whether the newest pass succeeded, and the latest failure's message. */
  newest_ok: boolean | null
  last_error: string | null
  /** Files the newest pass uploaded; 0 is the normal case for an idle hour. */
  last_uploaded: number | null
}

/**
 * The newest successful backup pass, off the rows the backup writes about
 * itself. `timestamp` is when the pass finished, so the age of that row is the
 * age of the backup without asking the bucket — the archive is where the
 * answer outlives the process that produced it.
 */
export function backupSql(): string {
  return `SELECT to_json(struct_pack(
           passes := count(*),
           last_success := CAST(epoch(CAST((max(timestamp) FILTER (WHERE TRY_CAST(data.ok AS BOOLEAN))) AS TIMESTAMP)) AS BIGINT),
           newest_ok := arg_max(TRY_CAST(data.ok AS BOOLEAN), timestamp),
           last_error := arg_max(TRY_CAST(data.error AS VARCHAR), timestamp),
           last_uploaded := arg_max(TRY_CAST(data.uploaded AS BIGINT), timestamp)
         ))::VARCHAR
FROM events
WHERE source = 'acta-backup'`
}

/**
 * The Parquet files on disk, summed from their footers. `parquet_file_metadata`
 * needs a path and the frontend does not know the data directory, so it is read
 * off the list of directories the service allows DuckDB to read: exactly one
 * entry besides DuckDB's own temp directory. The temp directory is filtered out
 * by name rather than skipped by index — its position in the list varies, it can
 * be registered before or after the service sets its directory. The glob is the
 * one behind the `events` view; `[!.]*` skips macOS sidecar files.
 */
export function filesSql(): string {
  return `SELECT to_json(struct_pack(
           bytes := sum(file_size_bytes),
           rows := sum(num_rows),
           files := count(*)
         ))::VARCHAR
FROM parquet_file_metadata(
  list_filter(
    current_setting('allowed_directories'),
    lambda d: NOT ends_with(
      rtrim(d, '/'),
      '/' || regexp_extract(rtrim(current_setting('temp_directory'), '/'), '[^/]+$')
    )
  )[1] || '[!.]*.parquet'
)`
}

/** Scalars for the marending stats strip. */
export type RequestOverview = {
  /** Requests in the selected window. */
  rows: number
  /** Those answered with 4xx/5xx. */
  errors: number
  /** Requests in the window's final hour. */
  last_hour: number
  /** Median and 95th percentile response time, in nanoseconds. */
  p50_ns: number | null
  p95_ns: number | null
  /** Every request ever logged for the source. */
  all_rows: number
  /** Newest request for the source, in epoch seconds. */
  newest: number | null
}

/**
 * Totals for the marending stats strip: the window's requests, errors and
 * response times, plus the all-time count and the newest request. The latter
 * two ignore the window so the strip still reads correctly when it is stepped
 * back in time.
 */
export function requestOverviewSql(source: string, from: Date, to: Date): string {
  const lastHour = new Date(to.getTime() - 3_600_000).toISOString()
  return `SELECT to_json(struct_pack(
           rows := count(*),
           errors := count(*) FILTER (WHERE coalesce(TRY_CAST(data.status AS INT), 0) >= 400),
           last_hour := count(*) FILTER (WHERE timestamp >= TIMESTAMPTZ '${lastHour}'),
           p50_ns := quantile_cont(TRY_CAST(data.latency_ns AS BIGINT), 0.5),
           p95_ns := quantile_cont(TRY_CAST(data.latency_ns AS BIGINT), 0.95),
           all_rows := (SELECT count(*) FROM events WHERE source = '${escape(source)}'),
           newest := (SELECT epoch(CAST(max(timestamp) AS TIMESTAMP)) FROM events
                      WHERE source = '${escape(source)}')
         ))::VARCHAR
FROM events
WHERE ${requestWindow(source, from, to)}`
}

/** Scalars for the eos stats strip. Gauges come both as the window's average
 *  and as its peak; the rest are the newest sample's reading, for the figures
 *  that are state rather than traffic (disk, battery, containers). */
export type EosOverview = {
  /** Samples in the window: the collector runs every ten seconds. */
  samples: number
  /** Newest sample anywhere, in epoch seconds; null on an empty dataset. */
  newest: number | null
  uptime_s: number | null
  cores: number | null
  cpu_avg: number | null
  cpu_peak: number | null
  load1: number | null
  mem_avg_mb: number | null
  mem_total_mb: number | null
  mem_peak_pct: number | null
  temp_avg_c: number | null
  temp_peak_c: number | null
  disk_used_pct: number | null
  disk_used_gb: number | null
  boot_used_pct: number | null
  charge_pct: number | null
  battery_status: string | null
  battery_power_w: number | null
  containers: number | null
  containers_cpu_pct: number | null
  containers_mem_mb: number | null
  /** Newest reading from the smart plug feeding the box. */
  power_w: number | null
  energy_wh: number | null
  relay: boolean | null
}

/**
 * Totals for the eos stats strip: the window's CPU, memory, board temperature
 * and the newest sample's disk, battery and container figures, plus the latest
 * reading from the smart plug and the age of the newest sample.
 *
 * The gauges are averaged *and* peaked: an average says what the box did over
 * the window, the peak says how far it went — which is the question a server
 * gets asked after the fact. Containers only ride along on every sixth sample
 * (`stats/collect.py`), so their fields are read with `arg_max` rather than
 * restricted to the last row. The smart plug is its own source (`eos-power`),
 * read in the same window. `newest` ignores the window, like the other strips,
 * so freshness still tells the truth when the window has been stepped back.
 *
 * The window's rows are materialised first: reading several fields of the
 * Variant payload decodes it from Parquet once instead of once per top-level
 * field, which is most of this query's cost on a month of samples.
 */
export function eosOverviewSql(
  source: string,
  powerSource: string,
  from: Date,
  to: Date,
): string {
  // The last known value of a field: `arg_max` over the event time, so a field
  // that only some samples carry still resolves to its most recent reading.
  const latest = (expr: string) => `arg_max(${expr}, timestamp)`
  const avg = (path: string) => `avg(TRY_CAST(${path} AS DOUBLE))`
  const peak = (path: string) => `max(TRY_CAST(${path} AS DOUBLE))`
  const current = (path: string) => latest(`TRY_CAST(${path} AS DOUBLE)`)
  return `WITH samples AS MATERIALIZED (
  SELECT timestamp, data
  FROM events
  WHERE source = '${escape(source)}'
    AND timestamp >= TIMESTAMPTZ '${from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'
), power AS MATERIALIZED (
  SELECT timestamp, data
  FROM events
  WHERE source = '${escape(powerSource)}'
    AND timestamp >= TIMESTAMPTZ '${from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'
)
SELECT to_json(struct_pack(
           samples := count(*),
           newest := (SELECT epoch(CAST(max(timestamp) AS TIMESTAMP)) FROM events
                      WHERE source = '${escape(source)}'),
           uptime_s := ${latest('TRY_CAST(data.uptime_s AS BIGINT)')},
           cores := ${latest('TRY_CAST(data.cores AS BIGINT)')},
           cpu_avg := ${avg('data.cpu.usage_pct')},
           cpu_peak := ${peak('data.cpu.usage_pct')},
           load1 := ${current('data.cpu.load1')},
           mem_avg_mb := ${avg('data.memory.used_mb')},
           mem_total_mb := ${current('data.memory.total_mb')},
           mem_peak_pct := ${peak('data.memory.used_pct')},
           temp_avg_c := ${avg('data.temp.board_c')},
           temp_peak_c := ${peak('data.temp.board_c')},
           disk_used_pct := ${current('data.disk.used_pct')},
           disk_used_gb := ${current('data.disk.used_gb')},
           boot_used_pct := ${current('data.disk.boot_pct')},
           charge_pct := ${current('data.battery.charge_pct')},
           battery_status := ${latest('data.battery.status::VARCHAR')},
           battery_power_w := ${current('data.battery.power_w')},
           containers := ${latest('TRY_CAST(data.containers_total.count AS BIGINT)')},
           containers_cpu_pct := ${current('data.containers_total.cpu_pct')},
           containers_mem_mb := ${current('data.containers_total.mem_mb')},
           power_w := (SELECT ${latest('TRY_CAST(data.power AS DOUBLE)')} FROM power),
           energy_wh := (SELECT ${latest('TRY_CAST(data.energy_wh AS DOUBLE)')} FROM power),
           relay := (SELECT ${latest('TRY_CAST(data.relay AS BOOLEAN)')} FROM power)
         ))::VARCHAR
FROM samples`
}

/**
 * Temperatures per bucket: board and battery from `eos-stats`, plug from
 * `eos-power`, joined on the bucket. Each source is materialised and bucketed
 * separately, so filtering one source never extracts the other source's
 * Variant fields from its rows; the full join keeps a bucket only one source
 * reported.
 */
export function eosTemperatureSql(options: {
  statsSource: string
  powerSource: string
  bucket: string
  from: Date
  to: Date
}): string {
  const { statsSource, powerSource, bucket, from, to } = options
  const window = `timestamp >= TIMESTAMPTZ '${from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'`
  return `WITH stats AS MATERIALIZED (
  SELECT timestamp, data
  FROM events
  WHERE source = '${escape(statsSource)}'
    AND ${window}
), power AS MATERIALIZED (
  SELECT timestamp, data
  FROM events
  WHERE source = '${escape(powerSource)}'
    AND ${window}
), stats_buckets AS (
  SELECT time_bucket(INTERVAL '${bucket}', CAST(timestamp AS TIMESTAMP)) AS b,
         avg(TRY_CAST(data.temp.board_c AS DOUBLE)) AS s0,
         avg(TRY_CAST(data.battery.temp_c AS DOUBLE)) AS s1
  FROM stats
  GROUP BY 1
), power_buckets AS (
  SELECT time_bucket(INTERVAL '${bucket}', CAST(timestamp AS TIMESTAMP)) AS b,
         avg(TRY_CAST(data.plug_temp AS DOUBLE)) AS s2
  FROM power
  GROUP BY 1
)
SELECT coalesce(
         to_json(array_agg(struct_pack(
           t := epoch(b), s0 := s0, s1 := s1, s2 := s2
         ) ORDER BY b)),
         '[]'::JSON
       )::VARCHAR
FROM stats_buckets
FULL JOIN power_buckets USING (b)`
}

/**
 * Energy used per bucket, in Wh, from the smart plug's cumulative `energy_wh`
 * counter. The counter is monotonic, so a bucket's use is its last reading
 * minus the previous bucket's last reading (the first bucket subtracts its own
 * first sample). Using the previous bucket's end rather than this bucket's
 * first sample keeps the interval between the two samples counted; the chart
 * fills empty buckets with zero.
 */
export function eosEnergySql(options: {
  source: string
  bucket: string
  from: Date
  to: Date
}): string {
  const { source, bucket, from, to } = options
  return `WITH buckets AS (
  SELECT time_bucket(INTERVAL '${bucket}', CAST(timestamp AS TIMESTAMP)) AS b,
         min(TRY_CAST(data.energy_wh AS DOUBLE)) AS first_wh,
         max(TRY_CAST(data.energy_wh AS DOUBLE)) AS last_wh
  FROM events
  WHERE source = '${escape(source)}'
    AND timestamp >= TIMESTAMPTZ '${from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'
  GROUP BY 1
)
SELECT coalesce(
         to_json(array_agg(struct_pack(t := epoch(b), s0 := s0) ORDER BY b)),
         '[]'::JSON
       )::VARCHAR
FROM (
  SELECT b,
         greatest(
           coalesce(last_wh - lag(last_wh) OVER (ORDER BY b), last_wh - first_wh),
           0
         ) AS s0
  FROM buckets
  WHERE last_wh IS NOT NULL
)`
}

/** Scalars for the varia stats strip: the newest account snapshot in the
selected window and the age of the newest snapshot anywhere. */
export type VariaOverview = {
  /** Account snapshots in the selected window. */
  reports: number
  /** Newest snapshot anywhere, in epoch seconds; null on an empty dataset. */
  newest: number | null
  /** Accounts in the newest snapshot inside the window. */
  accounts: number | null
  /** Total ops across those accounts. */
  ops: number | null
  /** Average daily increase in ops across the selected window. */
  new_ops_per_day: number | null
  /** Total bytes across those accounts. */
  bytes: number | null
}

/** The varia sync service also logs individual requests; the dashboard reads
 *  only its periodic `account_stats` snapshots. */
const VARIA_KIND = `data.kind = 'account_stats'`

/**
 * The window's account snapshot rows, with `per_account` cast for unnesting.
 *
 * Kept as its own subquery so source, kind and time prune the scan before
 * DuckDB evaluates the cross join with `unnest`: inlining that join into the
 * events scan reads every row in the archive (about 4 s here) instead of the
 * handful of varia snapshots (tens of milliseconds).
 */
function variaSnapshotRowsSql(source: string, from: Date, to: Date): string {
  return `SELECT timestamp, CAST(data.per_account AS JSON[]) AS per
  FROM events
  WHERE source = '${escape(source)}'
    AND ${VARIA_KIND}
    AND timestamp >= TIMESTAMPTZ '${from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'`
}

/** Totals for the varia stats strip. `newest` ignores the window, like the
 *  other strips, so a stalled collector still reads as stale when the window
 *  has been stepped back in time. */
export function variaOverviewSql(source: string, from: Date, to: Date): string {
  const latest = (expr: string) => `arg_max(${expr}, timestamp)`
  return `SELECT to_json(struct_pack(
           reports := count(*),
           newest := (SELECT epoch(CAST(max(timestamp) AS TIMESTAMP)) FROM events
                      WHERE source = '${escape(source)}'
                        AND ${VARIA_KIND}),
           accounts := ${latest('TRY_CAST(data.accounts AS BIGINT)')},
           ops := ${latest('TRY_CAST(data.ops AS BIGINT)')},
           new_ops_per_day := CASE
             WHEN count(*) > 1 AND max(timestamp) > min(timestamp)
             THEN greatest(
               (arg_max(TRY_CAST(data.ops AS DOUBLE), timestamp)
                - arg_min(TRY_CAST(data.ops AS DOUBLE), timestamp))
               / nullif(
                   epoch(CAST(max(timestamp) AS TIMESTAMP))
                   - epoch(CAST(min(timestamp) AS TIMESTAMP)),
                   0
                 ) * 86400.0,
               0
             )
           END,
           bytes := ${latest('TRY_CAST(data.bytes AS BIGINT)')}
         ))::VARCHAR
FROM events
WHERE source = '${escape(source)}'
  AND ${VARIA_KIND}
  AND timestamp >= TIMESTAMPTZ '${from.toISOString()}'
  AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'`
}

/**
 * Cumulative ops per account per bucket, as `{ t, s0, s1, … }` columns in the
 * order `accounts` names them.
 *
 * Every snapshot reports running totals per account, so each bucket's value is
 * the account's latest snapshot in that bucket. `per_account` is Variant on
 * disk, so it is cast to JSON before unnesting. A bucket with no snapshot for
 * an account is left absent, which the line chart connects across.
 */
export function variaTotalOpsSql(options: {
  source: string
  accounts: string[]
  bucket: string
  from: Date
  to: Date
}): string {
  const { source, accounts, bucket, from, to } = options
  if (accounts.length === 0) return `SELECT '[]'::VARCHAR`
  const values = accounts
    .map(
      (account, i) =>
        `arg_max(ops, ts) FILTER (WHERE account = '${escape(account)}') AS s${i}`,
    )
    .join(',\n         ')
  const fields = accounts.map((_, i) => `s${i} := s${i}`).join(', ')
  return `WITH snapshots AS (
  SELECT timestamp AS ts,
         a->>'account' AS account,
         TRY_CAST(a->>'ops' AS DOUBLE) AS ops
  FROM (
    ${variaSnapshotRowsSql(source, from, to)}
  ) s, unnest(s.per) AS t(a)
)
SELECT coalesce(
         to_json(array_agg(struct_pack(t := epoch(b), ${fields}) ORDER BY b)),
         '[]'::JSON
       )::VARCHAR
FROM (
  SELECT time_bucket(INTERVAL '${bucket}', CAST(ts AS TIMESTAMP)) AS b,
         ${values}
  FROM snapshots
  WHERE ops IS NOT NULL
  GROUP BY 1
)`
}

/** The accounts that appear in the window's account snapshots, alphabetically:
 *  the roster the ops chart gives one line each. */
export function variaAccountsSql(source: string, from: Date, to: Date): string {
  return `SELECT coalesce(to_json(array_agg(a ORDER BY a)), '[]'::JSON)::VARCHAR
FROM (
  SELECT DISTINCT a->>'account' AS a
  FROM (
    ${variaSnapshotRowsSql(source, from, to)}
  ) s, unnest(s.per) AS t(a)
)
WHERE a IS NOT NULL`
}

/**
 * One alert the service evaluates. Mirrors the `Check` consts in
 * `service/src/alerts.rs`: the dashboard exists to show what the checks see, so
 * the two lists have to agree, and neither is configurable.
 */
export type AlertMark = {
  /** The window the mean is taken over, in seconds. */
  windowS: number
  threshold: number
  /** Which side of the threshold the window has to sit on, for how long. */
  side: 'above' | 'below'
}

type AlertBase = {
  /** The rule id the `acta-alert` rows carry. */
  id: string
  title: string
  source: string
  /** How often the service evaluates it: the cards are as fresh as this. */
  everyS: number
}

/** A reading watched over windows: the shape of every threshold check. */
export type MeanAlert = AlertBase & {
  kind: 'mean'
  /** Payload path: the query reads `data.<reading>`. */
  reading: string
  unit: string
  /** Ordered least severe first, like the service's marks. */
  marks: AlertMark[]
  /** The window the reading has to be back on the good side for. */
  settleS: number
  /** How often the source reports, which is what a window's expected sample
   *  count is measured against. */
  sampleS: number
}

/** A source watched for silence: nothing arrived for longer than `afterS`.
 *  There is nothing to average and nothing to escalate to — either it reported
 *  or it did not. Mirrors the service's `Stale`. */
export type StaleAlert = AlertBase & { kind: 'stale'; afterS: number }

export type AlertSpec = MeanAlert | StaleAlert

/** Every check the service runs, in the order it evaluates them. */
export const ALERTS: AlertSpec[] = [
  {
    kind: 'mean',
    id: 'eos_board_temp',
    title: 'eos board temperature',
    source: 'eos-stats',
    reading: 'temp.board_c',
    unit: '°C',
    marks: [
      { windowS: 3_600, threshold: 35, side: 'above' },
      { windowS: 300, threshold: 40, side: 'above' },
    ],
    settleS: 600,
    sampleS: 10,
    everyS: 60,
  },
  {
    kind: 'mean',
    id: 'laundry_humidity',
    title: 'laundry room humidity',
    source: 'humidity-laundry-room',
    reading: 'humidity',
    unit: '%',
    marks: [{ windowS: 300, threshold: 40, side: 'below' }],
    settleS: 600,
    sampleS: 30,
    everyS: 600,
  },
  {
    kind: 'mean',
    id: 'living_co2',
    title: 'living room CO₂',
    source: 'co2-sensor-living-room',
    reading: 'co2',
    unit: 'ppm',
    marks: [{ windowS: 300, threshold: 1_600, side: 'above' }],
    settleS: 600,
    sampleS: 30,
    everyS: 60,
  },
  {
    kind: 'stale',
    id: 'location_silent',
    title: 'location_florian',
    source: 'location_florian',
    afterS: 2 * 24 * 3_600,
    everyS: 1_800,
  },
]

/** What one check made of its lookback: the same row the service's check reads. */
export type AlertCheck = {
  /** Newest sample anywhere in the lookback, in epoch seconds. */
  newest: number | null
  current: number | null
  /** The highest and the lowest reading in the lookback. */
  highest: number | null
  lowest: number | null
  /** The first reading on the wrong side of the least severe threshold. */
  since: number | null
  /** The mean and sample count of each mark's window, in the marks' order. */
  marks: { n: number; mean: number | null }[]
  /** The settle window: the mean the alert clears on. */
  n_settle: number
  mean_settle: number | null
}

/** What a silence check reads: the newest sample, and how many came with it. */
export type StaleCheck = { newest: number | null; samples: number }

/**
 * One check, as one row — the same query the service runs every minute, with the
 * same windows `now` defines. Nothing here follows the range picker: it is the
 * check as it stands right now, not a view of a chosen span.
 */
export function alertCheckSql(spec: AlertSpec, now: Date): string {
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1_000).toISOString()
  if (spec.kind === 'stale') {
    // Twice the threshold, like the service: far enough back to name the last
    // sample, narrow enough for statistics to prune the archive.
    return `SELECT to_json(struct_pack(
           newest := CAST(epoch(CAST(max(timestamp) AS TIMESTAMP)) AS BIGINT),
           samples := count(*)
         ))::VARCHAR
FROM events
WHERE source = '${escape(spec.source)}'
  AND timestamp >= TIMESTAMPTZ '${ago(2 * spec.afterS)}'`
  }
  const lookback = Math.max(spec.settleS, ...spec.marks.map((mark) => mark.windowS))
  const lowest = spec.marks[0]
  const since = lowest.side === 'above' ? 'v >' : 'v <'
  const marks = spec.marks
    .map((mark) => {
      const from = ago(mark.windowS)
      return `struct_pack(
           n := count(*) FILTER (WHERE timestamp >= TIMESTAMPTZ '${from}'),
           mean := avg(v) FILTER (WHERE timestamp >= TIMESTAMPTZ '${from}')
         )`
    })
    .join(',\n         ')
  const settleFrom = ago(spec.settleS)
  return `SELECT to_json(struct_pack(
           newest := CAST(epoch(CAST(max(timestamp) AS TIMESTAMP)) AS BIGINT),
           current := arg_max(v, CAST(timestamp AS TIMESTAMP)),
           highest := max(v),
           lowest := min(v),
           since := CAST(epoch(CAST(min(timestamp) FILTER (WHERE ${since} ${lowest.threshold}) AS TIMESTAMP)) AS BIGINT),
           marks := [${marks}],
           n_settle := count(*) FILTER (WHERE timestamp >= TIMESTAMPTZ '${settleFrom}'),
           mean_settle := avg(v) FILTER (WHERE timestamp >= TIMESTAMPTZ '${settleFrom}')
         ))::VARCHAR
FROM (
  SELECT timestamp, data.${spec.reading}::DOUBLE AS v
  FROM events
  WHERE source = '${escape(spec.source)}'
    AND timestamp >= TIMESTAMPTZ '${ago(lookback)}'
)
WHERE v IS NOT NULL`
}

/** A source's row count within the window: what the acta table's source filter
 *  offers. `source` is a plain column, so this costs no payload decoding —
 *  unlike the request facets, this read stays fast on years of data. */
export type EventSourceFacet = { v: string; n: number }

/** `count(*)` for one source, as a chart series. The firehose chart stacks one
 *  slice per source, so each column counts only its own rows and the bar's
 *  height stays the incoming total. */
export function sourceCountExpr(source: string): string {
  return `count(*) FILTER (WHERE source = '${escape(source)}')`
}

/** Every source the dataset holds, alphabetically — the roster the firehose
 *  chart hands its shades out along. One plain column, so this stays cheap on
 *  years of data: Parquet reads only that column, and it is dictionary-encoded. */
export function sourcesSql(): string {
  return `SELECT coalesce(to_json(list(source)), '[]'::JSON)::VARCHAR
FROM (SELECT DISTINCT source FROM events WHERE source IS NOT NULL ORDER BY 1)`
}

export function eventSourceFacetsSql(from: Date, to: Date): string {
  return `SELECT coalesce(to_json(array_agg(struct_pack(v := source, n := n) ORDER BY n DESC)), '[]'::JSON)::VARCHAR
FROM (
  SELECT source, count(*) AS n
  FROM events
  WHERE ${eventWindow(from, to)}
  GROUP BY 1
)`
}

/** `AND source = …`, for the queries that may be narrowed to one source. */
function sourceBound(source?: string): string {
  return source === undefined ? '' : `\n    AND source = '${escape(source)}'`
}

/** Number of rows in the window, or in `[from, cursor]` when a cursor is given,
 *  across every source or within one. */
export function eventCountSql(
  from: Date,
  to: Date,
  cursorUs?: number,
  source?: string,
): string {
  const bound = cursorUs === undefined ? '' : `\n    AND ${upTo(cursorUs)}`
  return `SELECT to_json(struct_pack(n := count(*)))::VARCHAR
FROM events
WHERE ${eventWindow(from, to)}${sourceBound(source)}${bound}`
}

/** One page of the acta table: every row in the window, newest first, with its
 *  source and its payload as JSON. */
export function eventPageSql(options: {
  from: Date
  to: Date
  limit: number
  offset?: number
  cursorUs?: number
  /** Rows strictly newer than this, oldest first — the direction the overlay's
   *  upward walk asks for. Mutually exclusive with `cursorUs`. */
  newerThanUs?: number
  /** Only this source's rows, when the table is filtered to one. */
  source?: string
}): string {
  const { from, to } = options
  const limit = Math.max(1, Math.floor(options.limit))
  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  // Newest first for paging; oldest first for the one row above a detail's row.
  const descending = options.newerThanUs === undefined
  const bound = descending
    ? options.cursorUs === undefined
      ? ''
      : `\n    AND ${upTo(options.cursorUs)}`
    : `\n    AND ${newerThan(options.newerThanUs!)}`
  const order = descending ? 'DESC' : 'ASC'
  // `coalesce` for the empty page: casting a null `array_agg` to VARCHAR is an
  // error in this DuckDB, not a null, so a page past either end used to answer
  // 400 instead of `[]`.
  return `SELECT coalesce(to_json(array_agg(
           struct_pack(us := us, source := source, data := data) ORDER BY us ${order}
         )), '[]'::JSON)::VARCHAR
FROM (
  SELECT epoch_us(CAST(timestamp AS TIMESTAMP)) AS us,
         source,
         to_json(data)::VARCHAR                AS data
  FROM events
  WHERE ${eventWindow(from, to)}${sourceBound(options.source)}${bound}
  ORDER BY timestamp ${order}
  LIMIT ${limit} OFFSET ${offset}
)`
}

/** One access-log request, as the request table renders it. */
export type RequestRow = {
  /** Event time in microseconds since the epoch, and the table's page cursor. */
  us: number
  method: string | null
  uri: string | null
  status: number | null
  /** Response latency in milliseconds. */
  latency: number | null
  referrer: string | null
  /** `user_agent`, mostly to tell people from crawlers. */
  agent: string | null
  /** Only set on requests whose handler logged an error. */
  error: string | null
}

/** What `eventDetailSql` returns: the stored event without the timestamp the
 *  caller already holds, or `null` when the row is no longer there. */
export type StoredEvent = {
  source: string | null
  /** The payload as JSON text, the form every page query carries it in. */
  data: string | null
}

/**
 * One whole stored event, for the row-detail overlay.
 *
 * The request table keeps only the columns it displays, and a source's payload
 * carries more than that — the fields differ per source, and a wide event has
 * dozens. The row is addressed by source and timestamp, the same pair paging
 * already relies on (including its assumption that one instant holds one row per
 * source), and coalesced to `null` so a row that slid out of the window answers
 * instead of failing the query.
 */
export function eventDetailSql(source: string, us: number): string {
  return `SELECT coalesce(
           (SELECT to_json(struct_pack(
                     source := source, data := to_json(data)::VARCHAR
                   ))::VARCHAR
            FROM events
            WHERE source = '${escape(source)}'
              AND timestamp = CAST(make_timestamp(${Math.round(us)}) AS TIMESTAMPTZ)
            LIMIT 1),
           'null'
         )`
}

/** The window every access-log query shares. */
function requestWindow(source: string, from: Date, to: Date): string {
  return `source = '${escape(source)}'
    AND timestamp >= TIMESTAMPTZ '${from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'`
}

/** `timestamp <= cursor`, built from the same microseconds the page query
 *  reports back, so rows are addressed by time rather than by a scanned
 *  offset. */
function upTo(cursorUs: number): string {
  return `timestamp <= CAST(make_timestamp(${Math.round(cursorUs)}) AS TIMESTAMPTZ)`
}

/** `timestamp > cursor`: the direction the table's paging never needs, but the
 *  row-detail overlay's upward walk does. */
function newerThan(cursorUs: number): string {
  return `timestamp > CAST(make_timestamp(${Math.round(cursorUs)}) AS TIMESTAMPTZ)`
}

/** What a request table is narrowed by. Empty strings mean "not filtered", so
 *  a cleared field needs no `undefined` handling anywhere. */
export type RequestFilter = {
  method: string
  status: string
  /** One of `PATH_AREA`'s buckets, not a stored field: see `pathAreaSql`. */
  pathArea: string
  /** Substring of the URI, the user agent or the referrer, case-insensitive. */
  search: string
}

/** One selectable value of a filterable field, with how often it occurs. */
export type RequestFacet = { f: string; v: string; n: number }

/**
 * The log's URIs bucketed into what the site actually serves.
 *
 * The log has thousands of distinct paths and no reliable field saying what a
 * request was for — `route_class` only appears in events from 2026-10-30 on, so
 * most of the history carries none. This classifies every row by path alone,
 * which is what the traffic is really split by: the pages and files the site
 * has, the feeds it publishes, and the two kinds of path it does not have —
 * crawlers' dictionary of WordPress and dot-files, and everything else that came
 * back missing. `missing` takes no view on the status: pairing it with `4xx` is
 * how you ask for "pages that do not exist". The WordPress names only count at
 * the root — a note called `/notes/config-driven-design` is a page — while a
 * dot-segment is a probe at any depth, so `/notes/.git/config` is one too.
 */
function pathAreaSql(uri: string): string {
  return `CASE
    WHEN regexp_matches(${uri}, '^/(wp-|wp_|wordpress|blog|administrator|admin|backup|backups|config|vendor|xmlrpc)')
      OR regexp_matches(${uri}, '(^|/)\\.[a-z]') THEN 'probe'
    WHEN ${uri} LIKE '/_astro/%' OR regexp_matches(${uri}, '\\.(css|js|mjs|svg|png|jpe?g|webp|avif|ico|woff2?)$') THEN 'asset'
    WHEN ${uri} LIKE '/api/%' THEN 'api'
    WHEN regexp_matches(${uri}, '(rss|feed|sitemap|robots)') THEN 'feed'
    WHEN ${uri} LIKE '/notes%' OR ${uri} LIKE '/projects%'
      OR regexp_replace(${uri}, '/$', '') IN ('', '/about', '/feedback', '/launchd', '/uses')
      THEN 'content'
    ELSE 'missing'
  END`
}

/** The free-text clause: a substring of the URI, the agent or the referrer,
 *  lowercased on both sides. A substring and not a pattern — `contains` keeps
 *  `%` and `_` literal, where `LIKE` would need them escaped. */
function searchClause(filter: RequestFilter): string | null {
  const needle = filter.search.trim().toLowerCase()
  if (!needle) return null
  const literal = escape(needle)
  return `(contains(lower(coalesce(data.uri::VARCHAR, '')), '${literal}')
        OR contains(lower(coalesce(data.user_agent::VARCHAR, '')), '${literal}')
        OR contains(lower(coalesce(data.referrer::VARCHAR, '')), '${literal}'))`
}

/**
 * The `AND`s a filter adds to every request query. Counting, paging and the
 * bisection that finds an anchor all go through this, which is what keeps a
 * narrowed table's row numbers pointing at the rows it shows.
 */
export function requestFilterSql(filter?: RequestFilter): string {
  if (!filter) return ''
  const clauses: string[] = []
  if (filter.method) clauses.push(`data.method::VARCHAR = '${escape(filter.method)}'`)
  if (filter.pathArea) {
    clauses.push(`${pathAreaSql('data.uri::VARCHAR')} = '${escape(filter.pathArea)}'`)
  }
  const status = Number.parseInt(filter.status, 10)
  if (filter.status && Number.isFinite(status)) {
    clauses.push(`TRY_CAST(data.status AS INT) = ${status}`)
  }
  const search = searchClause(filter)
  if (search) clauses.push(search)
  return clauses.map((clause) => `\n    AND ${clause}`).join('')
}

/** The fields a dropdown offers, and the column the cube names each by. */
const FACET_FIELDS = [
  { facet: 'method', key: 'method', column: 'm' },
  { facet: 'status', key: 'status', column: 's' },
  { facet: 'path_area', key: 'pathArea', column: 'p' },
] as const

/**
 * The values a filter may offer: the log's own vocabulary rather than a list in
 * the source, so a method or a route class the site starts using shows up in the
 * dropdown on the next read.
 *
 * Each field is counted under the *other* filters — a dropdown's own value must
 * not narrow the list it is choosing from, or picking "POST" would leave "POST"
 * as the only option and there would be no way back to the others. That is three
 * counts over three different row sets, so they are taken from one grouped pass
 * over the window and summed per field: reading the three fields is what costs
 * (each one decodes the payload), and the cube decodes it once.
 */
export function requestFacetsSql(
  source: string,
  from: Date,
  to: Date,
  filter?: RequestFilter,
): string {
  const search = filter === undefined ? null : searchClause(filter)
  const branches = FACET_FIELDS.map(({ facet, key, column }) => {
    const conditions = FACET_FIELDS.filter(
      (other) => other.key !== key && filter !== undefined && filter[other.key] !== '',
    ).map((other) => `${other.column} = '${escape(filter![other.key])}'`)
    conditions.push(`${column} IS NOT NULL`)
    return `  SELECT '${facet}' AS f, ${column} AS v, sum(n) AS n
  FROM cube WHERE ${conditions.join(' AND ')}
  GROUP BY 2`
  })
  return `WITH cube AS (
  SELECT data.method::VARCHAR                    AS m,
         TRY_CAST(data.status AS INT)::VARCHAR   AS s,
         ${pathAreaSql('data.uri::VARCHAR')}     AS p,
         count(*) AS n
  FROM events
  WHERE ${requestWindow(source, from, to)}${search === null ? '' : `\n    AND ${search}`}
  GROUP BY 1, 2, 3
)
SELECT coalesce(to_json(array_agg(struct_pack(f := f, v := v, n := n) ORDER BY f, n DESC)), '[]'::JSON)::VARCHAR
FROM (
${branches.join('\n  UNION ALL\n')}
)`
}

/** Number of requests in the window, or in `[from, cursor]` when a cursor is
 *  given. Sizes the table's scroll spacer, and drives the bisection that finds
 *  an anchor at a given row. */
export function requestCountSql(
  source: string,
  from: Date,
  to: Date,
  cursorUs?: number,
  filter?: RequestFilter,
): string {
  const bound = cursorUs === undefined ? '' : `\n    AND ${upTo(cursorUs)}`
  return `SELECT to_json(struct_pack(n := count(*)))::VARCHAR
FROM events
WHERE ${requestWindow(source, from, to)}${requestFilterSql(filter)}${bound}`
}

/** One page of the request table, newest first, continuing at `cursorUs` when
 *  the caller already knows where the page starts. Paging by timestamp keeps
 *  deep pages as cheap as the first one; `offset` is only used for the few
 *  hundred rows between a bisection result and the requested page. */
export function requestPageSql(options: {
  source: string
  from: Date
  to: Date
  limit: number
  offset?: number
  cursorUs?: number
  /** See `eventPageSql`: rows strictly newer than this, oldest first. */
  newerThanUs?: number
  /** See `requestFilter`: the same narrowing the count uses. */
  filter?: RequestFilter
}): string {
  const { source, from, to } = options
  const limit = Math.max(1, Math.floor(options.limit))
  const offset = Math.max(0, Math.floor(options.offset ?? 0))
  const descending = options.newerThanUs === undefined
  const bound = descending
    ? options.cursorUs === undefined
      ? ''
      : `\n    AND ${upTo(options.cursorUs)}`
    : `\n    AND ${newerThan(options.newerThanUs!)}`
  const order = descending ? 'DESC' : 'ASC'
  // `data.errors` is a Variant array of `{ event, error }`; its text form is the
  // only useful rendering for a table cell, and null on requests without one.
  return `SELECT coalesce(to_json(array_agg(struct_pack(
           us := us, method := method, uri := uri, status := status,
           latency := latency, referrer := referrer, agent := agent, error := error
         ) ORDER BY us ${order})), '[]'::JSON)::VARCHAR
FROM (
  SELECT epoch_us(CAST(timestamp AS TIMESTAMP)) AS us,
         data.method::VARCHAR                   AS method,
         data.uri::VARCHAR                      AS uri,
         TRY_CAST(data.status AS INT)           AS status,
         TRY_CAST(data.latency_ns AS BIGINT) / 1e6 AS latency,
         data.referrer::VARCHAR                 AS referrer,
         data.user_agent::VARCHAR               AS agent,
         data.errors::VARCHAR                   AS error
  FROM events
  WHERE ${requestWindow(source, from, to)}${requestFilterSql(options.filter)}${bound}
  ORDER BY timestamp ${order}
  LIMIT ${limit} OFFSET ${offset}
)`
}

/** The office, as a box of degrees: `[min, max]` per axis. At 47° N a thousandth
 *  of a degree is ~111 m of latitude but ~76 m of longitude, so a box with equal
 *  spans on both axes is not square on the ground. */
const OFFICE = {
  lon: [8.513608, 8.515311] as [number, number],
  lat: [47.378058, 47.379233] as [number, number],
}

/** One position fix's coordinates. `TRY_CAST` because the same source also
 *  carries `trip` features, whose geometry is not a point: a plain cast would
 *  fail on them in a `FILTER`, where DuckDB is free to evaluate the condition
 *  before the `type` test. DuckDB arrays are 1-based, so longitude is `[1]`. */
const FIX_LON = 'TRY_CAST(data.geometry.coordinates[1] AS DOUBLE)'
const FIX_LAT = 'TRY_CAST(data.geometry.coordinates[2] AS DOUBLE)'
const IS_FIX = `data.geometry.type = 'Point'`

/** A fix inside the office box. */
const AT_OFFICE = `${IS_FIX}
    AND ${FIX_LON} BETWEEN ${OFFICE.lon[0]} AND ${OFFICE.lon[1]}
    AND ${FIX_LAT} BETWEEN ${OFFICE.lat[0]} AND ${OFFICE.lat[1]}`

/**
 * Every fix in the window with its state — `1` inside the office box, `0` out —
 * as epoch seconds, one point per fix and no bucketing.
 *
 * The presence chart draws a step at each of those instants, so quantising them
 * would do two kinds of damage. A bucket moves an arrival or a departure by up to
 * its own width, and — worse — an aggregate has to pick a state for a bucket that
 * holds a whole walk: the fixes of a walk-in start outside and end inside, so
 * whichever end the aggregate takes, half the burst is wrong. Since the tracker
 * reports only while moving, one point per fix is both exact and small: a year is
 * a few thousand rows.
 */
export function officeFixesSql(from: Date, to: Date): string {
  return `SELECT coalesce(to_json(array_agg(struct_pack(t := t, s0 := inside) ORDER BY t)),
           '[]'::JSON)::VARCHAR
FROM (
  SELECT epoch(CAST(timestamp AS TIMESTAMP)) AS t,
         CASE WHEN ${AT_OFFICE} THEN 1 ELSE 0 END AS inside
  FROM events
  WHERE source = 'location_florian' AND ${IS_FIX}
    AND timestamp >= TIMESTAMPTZ '${from.toISOString()}'
    AND timestamp <  TIMESTAMPTZ '${to.toISOString()}'
)`
}

/** When the office was reached, as epoch seconds, `null` if it was not. */
export type OfficeArrivals = {
  morning: number | null
  after_lunch: number | null
}

/**
 * The first fix inside the office box in each arrival window — an *arrival*
 * meaning a fix whose predecessor was outside, not merely the first fix that
 * happens to be inside.
 *
 * The difference is not academic: a wider box covers the walk to the door, so
 * "first fix inside after 11:30" is the moment someone last stood at their desk
 * before lunch rather than the moment they came back. Requiring the crossing
 * makes both cards mean what their labels say, and leaves the morning identical
 * — that one is always a crossing.
 *
 * The windows are given as instants rather than derived from the selected range:
 * these two times are a property of the day, not of what the chart below is
 * showing. The fix list starts a day before the first window so that a fix at
 * the very start of it has a predecessor; it is still only a couple of days of
 * rows, materialised once and read twice.
 */
export function officeArrivalsSql(windows: {
  morning: [Date, Date]
  after_lunch: [Date, Date]
}): string {
  const start = new Date(
    Math.min(windows.morning[0].getTime(), windows.after_lunch[0].getTime()) - 86_400_000,
  )
  const end = new Date(
    Math.max(windows.morning[1].getTime(), windows.after_lunch[1].getTime()),
  )
  const first = ([from, to]: [Date, Date]) => `(SELECT min(epoch(CAST(ts AS TIMESTAMP)))
           FROM crossings
           WHERE ts >= TIMESTAMPTZ '${from.toISOString()}'
             AND ts <  TIMESTAMPTZ '${to.toISOString()}')`
  return `WITH fixes AS (
         SELECT timestamp AS ts,
                CASE WHEN ${AT_OFFICE} THEN 1 ELSE 0 END AS inside,
                lag(CASE WHEN ${AT_OFFICE} THEN 1 ELSE 0 END) OVER (ORDER BY timestamp) AS before
         FROM events
         WHERE source = 'location_florian' AND ${IS_FIX}
           AND timestamp >= TIMESTAMPTZ '${start.toISOString()}'
           AND timestamp <  TIMESTAMPTZ '${end.toISOString()}'
       ), crossings AS (
         -- coalesce(before, 0): the first fix of the lookback counts as arriving
         -- if it is inside, which is the honest reading of "was already there".
         SELECT ts FROM fixes WHERE inside = 1 AND coalesce(before, 0) = 0
       )
       SELECT to_json(struct_pack(
         morning := ${first(windows.morning)},
         after_lunch := ${first(windows.after_lunch)}
       ))::VARCHAR`
}

/**
 * The local day the window ends in.
 *
 * The window is half-open (`[from, to)`), so the last instant inside it decides:
 * a live range ends now and means today, a range stepped back a day means
 * yesterday, and a window ending exactly at midnight belongs to the day before.
 */
export function rangeDay(to: Date): Date {
  const last = new Date(to.getTime() - 1)
  return new Date(last.getFullYear(), last.getMonth(), last.getDate())
}

/**
 * The local days a window is *about*, as the two instants bracketing each one:
 * the day it ends in and as many before it as the window is long, oldest first.
 *
 * Counting back from the end rather than walking forward from the start is what
 * makes a preset match its own name. A `1d` window runs from now to now, so it
 * touches two calendar days — but the earlier one only holds the tail of a day
 * it did not start in, which is empty by construction, and a lane showing an
 * empty row for it looks broken. `7d` therefore means the end day and the six
 * before it.
 *
 * The boundaries are built here rather than in SQL because DuckDB's bundled build
 * has no timezone database: "local midnight" is the browser's business, DST
 * included. The clip keeps a range of years from turning into a wall of rows.
 */
export function localDays(from: Date, to: Date, limit = 60): Array<[Date, Date]> {
  const end = rangeDay(to)
  const span = to.getTime() - from.getTime()
  const count = Math.min(Math.max(1, Math.round(span / 86_400_000)), Math.max(1, limit))

  const days: Array<[Date, Date]> = []
  for (let back = count - 1; back >= 0; back--) {
    const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - back)
    // `Date(y, m, d + 1)` walks the calendar in local time, so a DST change
    // shifts the clock rather than the day.
    days.push([start, new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)])
  }
  return days
}

/** One quarter hour of the day lane: the office state at the slot's last fix,
 *  with that fix's instant in epoch seconds, `1` inside and `0` outside. */
export type OfficeSlot = { t: number; s0: number }

/**
 * The office as a state per quarter hour, for the day lane — one query over the
 * whole clipped window rather than one per column.
 *
 * The state is the one at the slot's *last* fix, not its first. A burst of fixes
 * is a walk: it starts outside and ends where the walk ended, so the first fix of
 * a slot spent arriving says "out" while the last one says "in". Taking the last
 * also makes the carry right, since a quiet slot inherits the state the one
 * before it ended in.
 *
 * The row is stamped with that fix's instant, not with the slot's start. A cell
 * is green when the state it holds was already true at the cell's start, so
 * stamping it at the start claims the office for up to a quarter of an hour
 * *before* the fix that put the phone there — a walk-in at 08:13 turned the 08:00
 * cell green, and since the lane's hour marks are drawn over the hour's span the
 * eye read that as half past seven. The carry is unaffected: a slot the phone
 * said nothing in has no row at all, and the last state it did send holds across
 * it.
 *
 * Reply rows are *sparse*: only slots with a fix in them appear. Buckets are
 * UTC-aligned quarter hours, which map onto local quarter hours wherever the
 * offset is a whole number of quarters.
 */
export function officeHoursSql(days: Array<[Date, Date]>): string {
  return `SELECT coalesce(to_json(array_agg(struct_pack(t := t, s0 := st) ORDER BY t)),
           '[]'::JSON)::VARCHAR
FROM (
  SELECT epoch(max(CAST(timestamp AS TIMESTAMP))) AS t,
         arg_max(CASE WHEN ${AT_OFFICE} THEN 1 ELSE 0 END,
                 CAST(timestamp AS TIMESTAMP)) AS st
  FROM events
  WHERE source = 'location_florian' AND ${IS_FIX}
    AND timestamp >= TIMESTAMPTZ '${days[0]?.[0].toISOString() ?? '1970-01-01T00:00:00.000Z'}'
    AND timestamp <  TIMESTAMPTZ '${days[days.length - 1]?.[1].toISOString() ?? '1970-01-01T00:00:00.000Z'}'
  GROUP BY time_bucket(INTERVAL '15 MINUTE', CAST(timestamp AS TIMESTAMP))
)`
}
