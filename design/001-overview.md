# Acta

Acta is a data collection and visualization system. It consists of a Rust service that accepts arbitrary data and
stores it in Parquet files, and a SolidJS frontend that queries and visualizes that data.

### Use cases

Acta is a personal software project designed for one user, hosted on a home server. It is intended to be
operationally simple and use little to no resources when not in active use.

### Data sources

Current data stored in acta includes

- IoT sensor data (CO2, humidity, temperature etc.)
- GPS location data (Overland iOS GPS Tracker)
- Auxiliary services scraping data from public sites
- Wide events emitted by web services
- Server statistics (Load, memory usage, disk etc.)

### Queries

Queries issued from the frontend include simple histograms to view e.g. page views on services. Also more complex
queries to derive data are supported, like geofence queries on GPS data to determine presense at points of interests.

### Data storage

The Rust HTTP service accepts arbitrary JSON data and buffers it in memory for some seconds. Then, it writes the
data to a small Parquet file where the payload is stored semi-structured using the Variant type.

Files are bucketed by *arrival* time, not by the `timestamp` they carry. A batch lands in the current 10 s window, and
compaction folds windows into five-minute, hourly, daily and monthly files. A closed arrival bucket therefore never
receives another row, which is what keeps compaction append-only. The `timestamp` column stays the event time
(supplied or server time); a late point lands in a newer arrival bucket and is still returned by any query whose
range matches it.

Every tier covers a disjoint span of arrival time, so each row lives in exactly one file. Within a file rows are
sorted by source and then time, so row-group statistics on `source` let a read skip every other source's rows. Parquet
fixes a file's Variant shredding schema from its first row group: sources missing from that group are stored in one
opaque blob. The writer therefore uses a row group larger than a closed month, so a month file is a single group
holding every source and all payloads become typed columns — a file that outgrows the group size would shred only the
sources in its first group. All data is retained.

### Operation

Acta is a Rust service that serves the API and the bundled frontend; the container also carries DuckDB's prebuilt
shared library. The install artifact is a container that runs on the server using Podman and Quadlet.

The Parquet tree lives in a named podman volume mounted at `/data`; the PMTiles archives are a read-only bind mount.
Caddy terminates TLS and proxies `acta.marending.dev` to the container's loopback port. The service backs the data up
hourly itself — the closed hour file is uploaded to S3 as it closes, and day and month files as they fold, always
append-only — so no external cron or backup tool is involved. See `design/004-service.md` for the deployment and
backup details.

It also watches a few of its own readings and mails when one crosses a threshold — the eos board temperature, the
laundry room drying out, the living room's CO₂ — and notices when a source stops reporting altogether, which is how a
phone whose tracking app was not reopened after a restart shows up. Those checks are hand-written definitions
evaluated in-process on their own cadences, and the mail goes through the small `notify` relay beside it. Thresholds and windows
are code, so changing one is a redeploy — there is no rule store and no alert UI.

## Further reading

Migration: `design/002-migration.md`
Visualization: `design/003-visualization.md`
Service: `design/004-service.md`

Development plan: `PLAN.md`
