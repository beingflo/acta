import Accordion from '../components/Accordion'
import EosStats from '../components/EosStats'
import TimeSeriesTile from '../components/TimeSeriesTile'
import { formatNumber, mibParts } from '../lib/format'
import { eosEnergySql } from '../lib/query'
import { ENERGY, LOAD, PERCENT, RATE, SHARE, TEMPERATURE } from '../lib/scale'

/** `stats/collect.py`, run by a systemd timer on the server. */
const SOURCE = 'eos-stats'

/** The smart plug feeding the box: power draw, energy and plug temperature. */
const POWER = 'eos-power'

/**
 * The disk the collector reports. It sends only the disks a filesystem is
 * mounted from, keyed by device name, and on eos that is the one SSD every
 * user file, every container layer and every Parquet file lives on.
 */
const DISK = 'data.disk_io.nvme0n1'

/** A gauge: one reading per sample, averaged over the bucket. */
const gauge = (path: string) => `avg(${path}::DOUBLE)`

/** A gauge read from one source when a tile draws more than one. */
const gaugeIn = (source: string, path: string) =>
  `avg(TRY_CAST(${path} AS DOUBLE)) FILTER (WHERE source = '${source}')`

/** Memory in MiB as GB, the absolute behind the percentage: `3.7 GB of 16.4 GB`. */
const memoryNote = (values: (number | null)[]) => {
  const [used, total] = values
  if (used == null) return null
  const amount = mibParts(used)
  const whole = total == null ? null : mibParts(total)
  return whole
    ? `${amount.value} ${amount.unit} of ${whole.value} ${whole.unit}`
    : `${amount.value} ${amount.unit}`
}

/** The absolute behind the disk percentage: `13.2 GB used`. */
const diskNote = (values: (number | null)[]) => {
  const [used] = values
  return used == null ? null : `${formatNumber(used)} GB used`
}

/** The saturation behind the latency: `busy 4%`. */
const busyNote = (values: (number | null)[]) => {
  const [busy] = values
  return busy == null ? null : `busy ${formatNumber(busy)}%`
}

/**
 * The server itself: CPU, memory, containers, disk, network, battery and the
 * smart plug feeding it. A strip of scalars above the tiles says how the box is
 * doing right now — uptime, freshness, and the window's CPU, memory and
 * temperature with their peaks, plus the plug's power.
 *
 * CPU, memory, temperature and energy use are always on screen. The gauges
 * that are only occasionally useful — load, disk, battery, containers and
 * network — sit in an accordion closed by default; its tiles are not mounted
 * while collapsed, so they issue no queries until opened.
 *
 * Every chart fits its own axis (`lib/scale.ts`): a quiet server zooms in
 * rather than lying flat at the bottom of a 0-100 scale. Half-width tiles come
 * in pairs laid out side by side, with temperature beside energy use.
 */
export default function Eos() {
  return (
    <div class="dashboard">
      <EosStats source={SOURCE} powerSource={POWER} />
      <TimeSeriesTile
        wide
        title="CPU"
        source={SOURCE}
        yLabel="Usage [%]"
        yFit={PERCENT}
        series={[{ label: 'CPU', expr: gauge('data.cpu.usage_pct') }]}
      />
      <TimeSeriesTile
        wide
        title="Memory"
        source={SOURCE}
        yLabel="Used [%]"
        yFit={PERCENT}
        series={[
          {
            label: 'Memory',
            expr: gauge('data.memory.used_pct'),
            // The tooltip says what the percentage is a percentage of; a
            // second line on this axis would be MB against a 0-100 scale.
            extras: [gauge('data.memory.used_mb'), gauge('data.memory.total_mb')],
            note: memoryNote,
          },
        ]}
      />
      <TimeSeriesTile
        title="Temperature"
        where={`\n    AND source IN ('${SOURCE}', '${POWER}')`}
        yLabel="Temperature [°C]"
        yFit={TEMPERATURE}
        series={[
          { label: 'Board', expr: gaugeIn(SOURCE, 'data.temp.board_c') },
          { label: 'Battery', expr: gaugeIn(SOURCE, 'data.battery.temp_c') },
          { label: 'Plug', expr: gaugeIn(POWER, 'data.plug_temp') },
        ]}
      />
      <TimeSeriesTile
        bars
        title="Energy use"
        series={[{ label: 'Energy', expr: '' }]}
        query={(from, to, bucket) =>
          eosEnergySql({ source: POWER, bucket: bucket.sql, from, to })
        }
        yLabel="Energy [Wh]"
        yFit={ENERGY}
      />
      <Accordion title="More charts" note="9 charts">
        {() => (
          <>
            <TimeSeriesTile
              title="Load average"
              source={SOURCE}
              yLabel="Load [1m]"
              yFit={LOAD}
              series={[{ label: 'Load', expr: gauge('data.cpu.load1') }]}
            />
            <TimeSeriesTile
              title="Disk"
              source={SOURCE}
              yLabel="Root filesystem [%]"
              yFit={PERCENT}
              series={[
                {
                  label: 'Disk',
                  expr: gauge('data.disk.used_pct'),
                  extras: [gauge('data.disk.used_gb')],
                  note: diskNote,
                },
              ]}
            />
            <TimeSeriesTile
              title="Battery charge"
              source={SOURCE}
              yLabel="Charge [%]"
              yFit={PERCENT}
              series={[{ label: 'Charge', expr: gauge('data.battery.charge_pct') }]}
            />
            <TimeSeriesTile
              title="Disk I/O"
              source={SOURCE}
              yLabel="Rate [kB/s]"
              yFit={RATE}
              series={[
                { label: 'Read', expr: gauge(`${DISK}.read_kbps`) },
                { label: 'Write', expr: gauge(`${DISK}.write_kbps`) },
              ]}
            />
            <TimeSeriesTile
              title="Disk latency"
              source={SOURCE}
              yLabel="Latency [ms]"
              // The drive answers in fractions of a millisecond when it is idle, so
              // half of one is the shortest axis worth drawing; under load it climbs
              // into single digits and the axis follows.
              yFit={{ floor: 0, pad: 0.2, span: 0.5 }}
              series={[
                {
                  label: 'Latency',
                  expr: gauge(`${DISK}.await_ms`),
                  // Saturation belongs in the tooltip rather than on the axis: a
                  // percentage against a millisecond scale would be a second quantity.
                  extras: [gauge(`${DISK}.busy_pct`)],
                  note: busyNote,
                },
              ]}
            />
            <TimeSeriesTile
              title="Containers CPU"
              source={SOURCE}
              yLabel="Usage [%]"
              yFit={SHARE}
              series={[{ label: 'Containers', expr: gauge('data.containers_total.cpu_pct') }]}
            />
            <TimeSeriesTile
              title="Containers memory"
              source={SOURCE}
              yLabel="Used [MB]"
              yFit={{ floor: 0, pad: 0.2, span: 200 }}
              series={[{ label: 'Containers', expr: gauge('data.containers_total.mem_mb') }]}
            />
            <TimeSeriesTile
              title="Network in"
              source={SOURCE}
              yLabel="Rate [kB/s]"
              yFit={RATE}
              series={[{ label: 'In', expr: gauge('data.network.rx_kbps') }]}
            />
            <TimeSeriesTile
              title="Network out"
              source={SOURCE}
              yLabel="Rate [kB/s]"
              yFit={RATE}
              series={[{ label: 'Out', expr: gauge('data.network.tx_kbps') }]}
            />
          </>
        )}
      </Accordion>
    </div>
  )
}
