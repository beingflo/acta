# Service

The service is the Rust binary. It serves the read API, ingests data and serves the frontend bundle.

## Read path

`POST /api/data` runs a DuckDB query against `data/*.parquet` through a small pool of read-only, in-memory
connections, each exposing an `events` view. External file access is limited to the data directory, the configuration
is frozen after setup, and every query runs under a timeout and a response size cap. See `design/003-visualization.md`
for the query model.

The view is bound afresh on every query, so files written by the ingestion path are picked up without recreating the
pool, and files removed by compaction disappear. The schema is fixed (`timestamp, source, data`), so the read does not
union by name: that costs roughly twice as much per file and buys nothing here. A zero-row `_seed.parquet` is written
when the directory is empty, because `read_parquet` cannot bind an empty glob.

The built frontend (`ui/dist`) is served by the same process; unknown paths fall back to `index.html` for the
single-page app.

The service also serves PMTiles map archives from `tiles/` (`ACTA_TILES_DIR`) at `/tiles/*`, with HTTP range support, a
strong ETag and a month-long cache window — currently a world archive plus two extracts derived from the location
fixes. The archives are rebuilt by hand roughly twice a year, so a month in the browser's cache is cheap for the client
and saves the most expensive transfers this service does; a rebuilt archive is noticed at the next revalidation, when
its ETag no longer matches. `design/003-visualization.md` describes how the map uses them.

## The epaper panel

`GET /api/dashboard` returns the picture for the one-bit panel in the living room: a 792×272 frame, one bit per pixel,
MSB first, 99 bytes per row — the native format of the controller `embedded-v2/dashboard` drives, which just copies the
bytes into its paint buffer. `GET /api/dashboard.png` renders the same picture as a PNG for a browser.

The picture is the living-room CO2 curve of the last six hours (one-minute buckets, padded y axis) with four scalar
readings beside it: temperature, CO2, and the laundry and living-room humidities. All four come out of the metric
registry with `Scope::Home`, so the panel can be handed the restricted credential and can show nothing a restricted
viewer could not read. The device has no clock, fonts or chart library, so the service draws the whole thing; the module
is `service/src/display.rs`.

An `X-Refresh-Seconds` header tells the device when to ask again (`ACTA_DASHBOARD_REFRESH_SECONDS`), so the interval can
be changed without opening the panel and reflashing it. A request that finds no CO2 reading in its window answers `503`
and the panel keeps the picture it has.

## Auth

Two HTTP basic credentials are configured through podman secrets. The UI credential guards the read API and the tile
archives; the sensor credential may only write data (`POST /api/ingest`, `POST /api/gps/{source}`), so a sensor
password can be rotated without touching the dashboard. With no UI credential configured, authentication is off, which
is what the local dev server relies on. Passwords are compared in constant time and never logged.

**The app shell is public** — `index.html`, the hashed assets, the manifest and the service worker. It carries no data,
and an installed home-screen app on iOS cannot show its own sign-in form if a credential is needed to fetch the HTML.
Everything that holds data (`/api/*`, `/tiles/*`) stays behind the middleware, and `/health` stays public for the deploy
script and any probe.

The shell is served with an explicit cache policy. Hashed assets under `/assets/` get a year as `immutable`, since their
names change with their contents; everything else keeps its name across builds and is `no-cache`, so `index.html` (which
names the asset hashes) and `sw.js` (which is how a new build arrives at all) are always revalidated. The service worker
precaches the same files and normally answers before any of this matters, but the policy is what makes the fallback —
a cold start, or a browser that has dropped the worker — a cheap revalidation instead of a full download. The page also
paints a small inline "acta" mark from the HTML itself, so the gap before the bundle runs is never a blank page.

**The dashboard signs in with a cookie, not with the browser's dialog.** iOS never offers to save basic credentials, and
an installed web app gets its own storage container, so anything relying on the browser's prompt asks for the password
on every cold launch. Instead the app posts the credential once to `/api/session` (setting `Authorization` itself, so no
modal appears) and the service answers with `acta_session`: `HttpOnly`, `SameSite=Lax`, `Secure` when the request
arrived over TLS, valid for **two months**. `DELETE /api/session` clears it.

The cookie holds a signed claim rather than an identifier: `expiry ‖ nonce`, with an HMAC-SHA256 tag over it. Nothing is
stored server-side, so a restart costs nobody a login, and no lookup happens per request — one `ring::hmac` verify
(~0.1 µs) sits in the middleware, before the basic-credential check. The signing key is derived from both dashboard passwords, so **rotating
either one invalidates every outstanding cookie** — including the restricted viewer's when their password is withdrawn;
that is the revocation story, and the reason a sign-out only clears the browser's copy. Refusals carry no `WWW-Authenticate`: the app owns the sign-in, and a challenge
on a `fetch` makes browsers raise their own dialog instead — which strands clients that cannot answer a modal.

**Basic credentials are read in three places only**: `/api/session`, where the dashboard trades them for the cookie;
the sensor's write routes (`/api/ingest`, `/api/gps/{source}`), which a machine presents on every request; and the
epaper's `/api/dashboard` and `/api/dashboard.png`, because an ESP32 holds no cookie jar and no usable clock. Every other
route wants the cookie — a basic header on `/api/data`, `/api/series`, `/api/me` or `/tiles/*` is simply ignored and
answered `401`. The sensor routes answer the sensor credential only: a dashboard credential there — basic or cookie —
gets the same `401` a wrong guess gets, so the UI password can be confirmed nowhere but `/api/session`, which is paced
by the throttle below (and a leaked dashboard password buys no write access). Locally, with authentication off,
nothing changes: there is nothing to present.

**Failed sign-ins are paced, without any per-address state.** Ten failures inside a minute and the eleventh answers `429`
with `Retry-After`; a success clears the budget, and a correct credential is verified *before* the budget is consulted, so
a flood of wrong guesses can never lock the owner out of signing in — it only exhausts its own kind. One counter serves
everybody, which is the right size for a household, and it means no client addresses are read, stored, or trusted. Each
failure logs one line with the forwarded address (never the credential), so `fail2ban` or a Caddy rule has something to
match if the host ever grows one; the sensor credential is not throttled, since it is machine-issued and throttling it
would let an outsider stall the collectors.

Scripts that used to send `curl -u … /api/data` sign in first and keep the cookie:

```sh
curl -s -o /dev/null -c jar -u "$user:$password" https://host/api/session
curl -s -b jar -X POST -H 'Content-Type: application/json' -d '{"sql":"select 1"}' https://host/api/data
```

### The restricted viewer

A second pair, `ACTA_AUTH_HOME_USER`/`ACTA_AUTH_HOME_PASSWORD`, signs in with `Scope::Home`: the app shell,
`/api/session`, `/api/me`, `/api/series` and the epaper's `/api/dashboard*` — and nothing else. `/api/data`, the tile
archives and every other route answer `403`, and the scope is a byte inside the signed cookie, so it cannot be edited
client-side.

`/api/series` is the point of that split. `/api/data` takes SQL, and no inspection of arbitrary SQL makes it safe to
expose to someone who may only see part of the data — so restricted readers never send SQL. They name a **metric**
(`service/src/metrics.rs`), which is a hand-written definition of one reading: its single source, its aggregate, and
whether a restricted viewer may ask for it (opt-in per metric, so a new one is closed by default). The service builds the
SQL, and the whole request surface is a list of metric ids (one line of the chart each), a window and a bucket width —
validated, then re-rendered, so nothing the caller typed reaches the query; a metric a viewer may not read answers
exactly like one that does not exist. Several readings are joined on the bucket, which is how one chart draws two
sensors without the frontend ever seeing SQL.

The home dashboard is written entirely in metrics, so both credentials render it through the same endpoint; the other
dashboards still use `/api/data` and are the owner's alone. `/api/me` returns the scope so the picker offers a restricted
viewer one dashboard, but that is presentation: enforcement is the scope check and the metric registry, and typing
`/eos` by hand lands on the home dashboard with nothing to read.

## Health

`GET /health` returns `200` only when the newest `co2-sensor-living-room` row is at most ten minutes old, and `503`
otherwise (no reading in the window, or the query failed). The co2 sensor reports every ~20 s, so ten minutes is
generous; a service that is running but has stopped receiving data reports unhealthy. The check queries the read
path with an explicit ten-minute window, so file and row-group statistics prune the archive and only the live end
is touched.

## Alerts

A background loop evaluates the checks in `service/src/alerts.rs` at startup and then each on its own cadence — a
minute for the fast readings, ten for the laundry, thirty for the silence — and mails the transitions through the
`notify` relay's `POST /alert`. There are three readings and one silence, all constants in that file:

| Check | Reading | Every | Marks | Clears |
| --- | --- | --- | --- | --- |
| `eos_board_temp` | `eos-stats` `temp.board_c` | 1 min | mean over 1 h above 35 °C warns; mean over 5 min above 40 °C is critical | mean over 10 min at or below 35 °C |
| `laundry_humidity` | `humidity-laundry-room` `humidity` | 10 min | mean over 5 min below 40 % warns | mean over 10 min at or above 40 % |
| `living_co2` | `co2-sensor-living-room` `co2` | 1 min | mean over 5 min above 1600 ppm warns | mean over 10 min at or below 1600 ppm |

| Silence | Source | Every | Fires after | Clears on |
| --- | --- | --- | --- | --- |
| `location_silent` | `location_florian` | 30 min | two days without a sample | the next sample |

The loop wakes every minute and runs whichever checks are due, so a cadence is a property of the check rather than of
the loop. The laundry check reads a five-minute window every ten minutes, which means a dip shorter than the gap between
two reads can fall between them — the price of not querying a room's humidity every minute, and an acceptable one for a
reading that moves over tens of minutes. A restart makes every check due at once, so the first tick after one evaluates
the lot.

A check is one reading and the **marks** it can reach: a side (above or below), a threshold, and the window whose mean
has to sit on that side. There is no rule store, no alert manager and no persistence — a new alert is another constant
in `CHECKS`, and changing a threshold is a redeploy, which is the whole configuration surface this needs. The board
temperature is the same field the eos dashboard charts, the hottest sensor the firmware exposes; laundry humidity below
40 % is the humidifier having run out or the room simply drying.

A silence is a second shape, and deliberately not a mark. The mean-over-a-window checks are silent exactly when
there is no data, which is the right answer for a reading and the wrong one for a collector — a source that stops
reporting can never raise one of them. `location_silent` reads the newest sample instead: nothing for two days mails
once, the next sample ends it, and there is nothing to escalate to, so it has no marks, no settle window and its own
few lines of state. Two days is the gap the Overland app leaves when it was not opened again after a restart; the
lookback it reads is twice the threshold, far enough back to name the last sample in the mail.

A check runs one query over its widest window and returns a verdict; it never mails anything itself. A window holding
less than half the samples it should is a gap, and a mean over a gap meets no mark — so a collector that has stopped is
silence rather than an alarm, and the uptime monitor on `/health` is what covers that case. The expected sample rate is
per check, because the sources differ: `eos-stats` posts every 10 s, the laundry sensor roughly every 30 s.

The state around it is what keeps the mail volume small. A mark mails once when it is first reached, a worse one mails
again while the incident runs (never the reverse), and nothing mails while a mark simply stays met. The incident ends
with one recovery mail once the reading has been back on the good side for the check's settle window — ten minutes for
both. That exit window is shorter than the widest entry window on purpose: after the board cools, the hour-long mean
stays above its threshold for up to another hour, so exiting on the same window would delay the recovery mail by that
much. It doubles as the hysteresis that stops a flutter from mailing twice. The state is in memory only, so a restart
during a trend mails once more — the harmless direction to be wrong in.

Every firing and recovery also lands in the archive as one row of the `acta-alert` source, carrying the rule id, the
level, the reading, whether the relay accepted the mail and when. That is what the `alerts` dashboard reads, and it is
the only place a refused mail is visible. The mail itself carries the source tag of the thing it is about — `acta-eos`,
`acta-laundry` — so a filter has something to sort on, with the level in the severity field. The relay sends alerts from
`alerts@marending.dev` rather than the feedback alias, so the two are told apart by `From` alone.

Delivery is a `POST` to `ACTA_ALERT_URL` — `http://notify:8080/alert` on the shared `acta-net` network, where
aardvark-dns answers the container name, so no TLS and no DNS upstream are in the path — with
`Authorization: Bearer $ACTA_ALERT_TOKEN`. That token is the relay's own `ALERT_TOKEN`, not a second copy of it: the
deploy reads the `notify-alert-token` podman secret that notify's `deploy:secrets` installs, and drops the unit's
`Secret=` line when it is absent, so the two checkouts stay decoupled. With no URL or no token the loop does not start
and one warning says so: alerting off is a configuration, never a half-configuration. A send that fails is logged at
`error!` and the incident is left un-fired, so the next tick tries again instead of swallowing the alert. A rotated
token only reaches this container on a restart, because a running container keeps the environment it started with.

## Data ingestion

`POST /api/ingest` takes a JSON array of `{ source, timestamp?, data }`. `source` names the data source, `data` is
arbitrary JSON stored as-is in the `Variant` column, and `timestamp` is the event time, as an RFC 3339 string or an
epoch number. A missing or `null` timestamp defaults to the server's receive time, so every row carries an event time.

Rows are buffered in memory and flushed to one `hot-` file every 10 s, or earlier if the buffer would exceed its row
or byte limit, and once more on shutdown. Buffering and writing are separate tasks joined by a small queue, so a flush
in progress never holds up accepting the next batch; only a writer that cannot keep up applies backpressure. A flush
is atomic: the file is written to `.staging/`, synced, and renamed into `data/`, so it becomes visible complete and is
immediately queryable — hot data does not wait for compaction. The handler validates the batch and enqueues it; body
size, batch length and backlog are all bounded, so a stalled writer applies backpressure instead of growing memory.

### GPS

`POST /api/gps/{source}` accepts the Overland iOS app's push body, `{"locations": [<GeoJSON Feature>, …]}`, and stores
**one row per fix** under the source named in the path (`location_florian`). The reading time is the fix's own
`properties.timestamp`, not the arrival time — a push carries the fixes accumulated since the previous one, so arrival
time would collapse ten minutes of movement onto one instant. The feature is stored whole, so position fixes and the
app's occasional `properties.type == "trip"` summaries share a source and the read path branches on that field.
`current` is ignored. The array is unwrapped server-side because the app offers no way to reshape its body; `events`
did the same, one span per fix, which is why the migrated rows are one per fix as well. The same handler accepts the
sensor credential as basic auth or as `Authorization: Bearer <sensor password>`, the only scheme the app supports.

### Host statistics

The server's own metrics are collected outside the container, by `stats/collect.py` — installed as a systemd user
timer by `mise run stats:install`. It reads /proc and /sys on the host — gauges, the counters every rate is a difference
of, and PSI — adds `podman stats` and the drive's health once a minute, and posts one row per 10 s sample to
`POST /api/ingest` as `eos-stats`. Its sensor credential comes from the podman secret store:
the collector reads it once per boot and caches it in the runtime directory, and a rejected credential makes it
re-read and retry, so the install path never handles the password.

Outside on purpose: inside the container `/proc/stat` is the host's but unscoped, `/proc/net/dev` is the container's
own veth, other containers are invisible and the filesystem it sees is its volume. Sampling from the host gives one
consistent view instead of a mix of scopes, keeps host access out of the service's blast radius, and lets the
collector change without rebuilding the image. The service needs no knowledge of it beyond receiving a new source.
The smart plug feeding the box posts its own readings — power draw, cumulative energy, plug temperature and relay
state — as `eos-power`.

### Layout

All files live flat in `data/` and share the schema `timestamp TIMESTAMPTZ, source VARCHAR, data VARIANT`. The
filename encodes the arrival bucket:

- `hot-<flush_ms>.parquet` — one per flush (10 s by default)
- `recent-<recent_start_s>.parquet` — one per five-minute bucket
- `hour-<hour_start_s>.parquet`
- `day-<YYYY-MM-DD>.parquet`
- `month-<YYYY-MM>.parquet`
- `_seed.parquet` — zero-row schema anchor, written when the directory would otherwise be empty and then left in place

Buckets are cut from arrival time, never from the `timestamp` column, so a closed bucket can never receive another
row. A point whose event time falls in an already-compacted bucket simply lands in the current one; queries union all
files and filter on `timestamp`, so it is returned correctly and the next tier compaction folds it in.

`data/.staging/` holds files mid-swap and `data/.trash/` holds superseded files. The read glob `data/*.parquet`
matches neither, so only complete, current files are visible.

### Compaction

A background pass runs every minute and folds closed arrival buckets into the next tier: the `hot-` files of a
finished five-minute bucket into one `recent-` file, a finished hour's `recent-` files into one `hour-` file, an
hour's worth of `hour-` files of a finished day into one `day-` file, and likewise days into `month-` files. Each
output is rewritten `ORDER BY source, timestamp`. Only fully closed buckets are touched, so a bucket is written once
and never reopened. The five-minute tier is what keeps the hot tail bounded: without it a whole hour of 10 s files
would be live at once, and every query pays a footer read for each one.

Compaction replaces files rather than adding them. The merged file is built in `.staging/`, renamed into `data/`, and
only then are its inputs moved to `.trash/`. Queries hold a shared lock and the swap an exclusive one, so no query
observes a bucket twice or not at all. If the process stops between the rename and the move, the next pass finds both
the tier file and its inputs and discards the inputs.

`.trash/` is swept on its own slower cadence (ten minutes by default) rather than every compaction pass, since files
are only removed once they age past the retention window.

The write path (flushes and merges) has its own DuckDB memory cap, `ACTA_WRITE_MEMORY_LIMIT` (2GB by default, versus
`ACTA_MEMORY_LIMIT` for the read pool). A month merge is the largest write there is, so that cap is what has to hold
the merge's sort and Parquet buffers; when it is too low the pass fails with an out-of-memory error and retries every
minute.

## Data Lifecycle / retention

Nothing is expired. The tiers exist to bound the number of files a query opens, not to delete data. `.trash/` only
ever holds superseded files; it is swept periodically and anything younger than the retention window is left alone.

## Backup

Once at startup and then hourly at `ACTA_BACKUP_MINUTE` (three minutes past the hour by default), the service uploads
every closed bucket: the `hour-` file of the hour that just ended, the `day-` and `month-` files, plus any other
Parquet file at the top level. An hour file is only written once its hour has closed, and compaction builds it within
about a minute of the close, so it is the newest object each pass and the whole run stays at most one hour behind the
live data. Hot and recent files are skipped: they are superseded within the hour and would only add short-lived
objects. Nothing is ever deleted, and a name is uploaded once, so no bug can destroy the backup. A missed pass is
caught up by the next one (the scan uploads whatever eligible files are present), so a restart costs at most the
current hour. Hour files retire into day files at the end of their day, so the hourly objects accumulate as the finer
granularity of the backup; day files of a month that has already folded into a `month-` file may never have been
uploaded if the service was down for the whole month, in which case the month file covers those rows.

Every object is encrypted before it is uploaded: `age` with an X25519 recipient, over the whole Parquet file, stored
as `<name>.parquet.age`. The bucket therefore holds ciphertext only — the provider can store and delete the archive
but not read it — and the suffix makes that a property of the object rather than of the configuration it was written
under. Files are not ASCII-armored: armor is for text channels and costs a third of the size for nothing here. What
stays in the clear is only metadata: the file name, which is a tier and a span, and the object's size and upload
time, which approximate the plaintext's. Server-side encryption (SSE-KMS, SSE-C) was deliberately rejected: it leaves
the key with, or at least passing through, the provider. `age` authenticates each object, but does not bind its
content to its name, so a provider that rewrote the bucket could file a valid object under another name; the threat
model is a curious provider, not a tampering one.

Only the public recipient is on the server: `ACTA_BACKUP_AGE_RECIPIENT` is rendered into the unit like the bucket,
because a public key can only encrypt. The matching identity is the 1Password item `Acta backup age key` and exists
nowhere else — not in `.deploy.secrets.enc`, not as a podman secret — so a compromised host cannot hand over the
archive along with the credentials. Encryption is not optional and has no switch: enabling the backup without a
usable recipient is a startup error. It also means the service can never check that the archive it writes is
openable — a recipient that does not match the vault key looks exactly like a healthy backup, and the dashboard stays
green. Decrypting the newest object after a recipient change is the only check there is, so do it before discarding
an older archive.

Every pass reports itself. One row is written to the `acta-backup` source whether it succeeded or not, carrying
`ok`, `uploaded`, `duration_ms`, the error message on failure, and `bucket_age_s` — the age of the newest object in
the bucket measured *before* the pass uploaded anything, which is how a compaction that stopped producing files shows
up even though every pass still succeeds. The dashboard reads "when did the backup last work" off these rows, so the
answer lives in the archive rather than in a log line that scrolls away. A pass that fails is logged at `error!`
rather than `warn!`, because a warning that repeats hourly for a month is read by nobody. That line carries the
provider error with every cause it wraps — `object_store` and `reqwest` each print only their own layer, so whether
the failure was resolution, connect or TLS would otherwise never reach the log. The row keeps both ends of it: the
operation that failed and the cause.

A failed pass is retried by the next one, including a failure to build the S3 client: the loop keeps running so the
failure is reported and retried instead of leaving a healthy-looking process with no backups for the rest of its life.
Because the report row cannot outlive the process that writes it, `ACTA_BACKUP_PING_URL` — optional, and a podman
secret like the S3 keys, since whoever holds the token could fake a ping — is fetched after every error-free pass.
Nothing is sent for a failed pass, so a monitor on that URL alarms when the pings stop, which is the case no row can
cover: the service being gone. The URL is pinged as configured, so the provider's grace window is what decides how
long an outage goes unnoticed; three hours suits an hourly loop that also pings at startup.

Objects live under an optional `ACTA_S3_PREFIX`. Restore (`acta restore`, which reads `ACTA_BACKUP_AGE_IDENTITY`
from the environment and so only runs where the vault is) fetches and decrypts the coarsest file the bucket carries
for each span: an hour file is skipped when the bucket also holds its day file (or that day's month file), and a day
file when it holds the month file. Restore only ever adds, so existing files are kept and files the bucket does not
carry are never removed; the check is per object against the bucket listing, so a span left without a coarser file
(the service was down at that fold) still comes back from its finer files. `mise run restore [dir]` runs it locally
with the release build, the S3 credentials from `.deploy.secrets.enc` and the identity from 1Password, which is how a
dev dataset is rebuilt from the bucket; it defaults to the checkout's `data/`, and `mise run deploy:seed` then loads
that directory onto the host. An object without the `.age` suffix is a hard error rather than something guessed at:
it is an archive from before the backup was encrypted, and it needs `age -d` by hand. A directory that already held
superseded files still has them reconciled by the first compaction pass after startup, with the existing "target
exists, so trash the inputs" rule.

Credentials come from `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` (podman secrets); bucket, region, endpoint and
prefix from the environment. The upload speaks the S3 protocol but is not tied to AWS: it runs against Backblaze B2,
whose endpoint names its own region (`https://s3.<region>.backblazeb2.com`), so on B2 the bucket and the endpoint are
all it takes. The scheme is required — the endpoint must be a full URL, and a bare host is a startup error rather
than something guessed at — and the region is read off the host. `ACTA_S3_REGION` is only needed for a provider that
does not encode it. The `AWS_*` variable names are simply what the S3 library reads. The resolved target is logged once at startup.
Uploads run in their own task and never block ingestion or compaction; a failed pass reports itself, is logged at
`error!` and is retried on the next one.

## Deployment

The service runs from a container on the server (Podman with Quadlet) and is fronted by Caddy at
`acta.marending.dev`. `mise run deploy` builds the image in the `acta-build` smolvm machine (the repo
mounted read-only, no keys), streams it out and restarts the unit; the SSH part stays on the Mac.
`mise run deploy:build` does the build alone, and `mise run deploy:reset` deletes the build machine and
its cache. `Containerfile`, `.containerignore` and `acta.container` hold the details. The build links
DuckDB's prebuilt shared library (the crate's `download-lib`), so there is no C++ compile; the priming
layer keeps the Rust dependencies and a source-only change rebuilds only `acta`.

The build uses no cache mounts: the registry, `target/` and npm's `node_modules` live in their layers. A layer
is fixed once built, while a cache mount is writable by every build step and outlives the build, so a killed
or overlapping build can leave a truncated crate behind.

State lives in two places, neither of which a deploy touches:

- `acta-data` (named volume) at `/data` — the Parquet tree, owned by podman and never a bind mount.
- `~/acta/tiles` — the PMTiles archives, mounted read-only. Regenerated on the host and copied with
  `mise run deploy:tiles`; the container never writes there.

The unit also joins the shared `acta-net` network declared by `acta-net.network`, with the alias `acta`, so
marending.dev's exporter can reach it at `http://acta:8080` without leaving the host. Caddy keeps using the
loopback-published `127.0.0.1:8080`, and the network unit is installed by the same deploy. The network names its DNS
upstream (`DNS=`): podman points every container on it at aardvark-dns, which answers container names itself but
forwards everything else to that upstream. Left unset it inherits the rootless namespace's copy of the host resolver,
which on a systemd-resolved host is the unreachable `127.0.0.53` stub, so every external lookup inside the network
hangs — which is how the S3 backup first failed. Hence a pinned public IPv4 resolver rather than the LAN router: the
namespace's addresses and routes are a snapshot taken when podman creates it, so a LAN address is reachable only
while that snapshot still matches the host. A public one needs nothing but a default route.

**The rootless namespace is built once, from whatever the host had at that moment, and never re-synced.** pasta copies
the addresses and routes of the interface carrying the first default route, and podman creates the namespace when the
first container on a bridge network starts — so an uplink that is absent then is absent for the life of the boot. On
this server the USB-C Ethernet adapter is not enumerated until it is replugged, while WireGuard comes up regardless:
a boot-time start copies `wg0`, leaving no IPv4 default route and an IPv6 default into a peer that no longer exists.
Every container on `acta-net` is then cut off, and the shape of that is a *connect timeout* rather than a resolution
error — IPv4 fails unreachable, IPv6 disappears into the tunnel, while the host itself reaches the bucket fine.
Quadlet's ordering does not save this: a user unit cannot wait for `network-online.target`, which is why podman ships
`podman-user-wait-network-online.service` at all, and that unit only checks that the target is active — long before the
replug. `mise run deploy` therefore extends it (`acta-uplink.conf`) to wait, without a timeout, for an IPv4 default
route, so the containers start when the adapter appears instead of building a namespace without it. A namespace that
was already built wrong has to be recreated: stop every rootless container on a bridge network (the marending.dev
exporter shares this one) and start them again. When external access from a container stops while the host is fine,
read `podman unshare --rootless-netns ip -br addr` and `... ip -4 route` first.

**The container runs unprivileged and can gain nothing.** The image declares `USER 1000:1000` and the unit adds
`UserNS=keep-id:uid=1000,gid=1000`, so container uid 1000 *is* the deploying host user: on disk nothing changes owner,
the data volume needs no chown, and no process inside is ever uid 0. `keep-id` is what makes that true — without it,
uid 1000 would land on an unused subordinate id and the first flush would fail. `NoNewPrivileges=true` and
`DropCapability=all` finish the job: the service binds 8080 and reads two directories, so it needs no capability at all.
DuckDB's spill directory is set explicitly to `$TMPDIR/acta-duckdb` in both the read pool (`db.rs`) and the Parquet
writer (`parquet.rs`) for the same reason: the working directory is not writable by the service, and DuckDB's default
spill location is `.tmp` inside it, so any sort that outgrows its memory limit — first a month merge — would fail.

Credentials are podman secrets: `acta-auth-ui-user`/`-password`, `acta-auth-home-user`/`-password` (optional — omit both
to run without the restricted viewer), `acta-auth-sensor-user`/`-password`,
`acta-aws-key-id`, `acta-aws-secret` and `acta-backup-ping-url` (optional), installed with `mise run deploy:secrets`.
The one credential that is not installed from this checkout is the alert relay's token: `notify-alert-token` belongs to
notify, which creates it, and this deploy only reads it and drops the line when it is missing.
The backup's age identity is deliberately not one of them: the service encrypts and never decrypts, so the private key
stays in 1Password.
Both halves of each auth pair are secrets, so a username never appears in the unit either. The values are committed as
ciphertext in
`.deploy.secrets.enc`, a sops dotenv file encrypted to the age recipient in `.sops.yaml`; the private key is the
1Password item `SOPS age key - acta`, read into a variable by the two tasks that need it and never written to disk.
`mise run deploy:edit-secrets` opens the ciphertext in `$EDITOR` and re-encrypts on save, so no decrypted copy is
left behind; only the ciphertext is committed, so the committed file is the single source of truth for the deployed
credentials. The plaintext `.deploy.secrets` is gitignored and is not part of the round trip.

`mise run deploy:seed <dir>` imports a fresh dataset and refuses a volume that already holds data, printing the
command to clear it; a recovery is `mise run restore <dir>`, which decrypts the archive into a local directory, then
`mise run deploy:seed <dir>`. Only one container may use the data volume at a
time: the service assumes it owns the tree, including `.staging/` and `.trash/`.

`.deploy.env` (committed) holds the non-secret inputs, led by `ACTA_HOST` and the S3 settings; the file lists every
service setting the deploy can pass through, with its default. All of them are rendered into the quadlet as
`Environment=` lines, so `systemctl --user cat acta` shows the effective configuration. The credentials
`ACTA_AUTH_UI_USER`/`ACTA_AUTH_UI_PASSWORD`, `ACTA_AUTH_SENSOR_USER`/`ACTA_AUTH_SENSOR_PASSWORD`,
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `ACTA_BACKUP_PING_URL` are only decrypted by
`mise run deploy:secrets`, which hands them to podman; `mise run deploy` never sees a secret value, it checks with
`podman secret exists` that they were installed.
`mise run deploy:secrets` also restarts `acta` when it is already installed, because a running container keeps the
environment it started with; before the first deploy it only installs the secrets.

## Configuration

Every setting is an environment variable; unset means the default. Sizes are bytes and durations are milliseconds.

### Server and paths

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACTA_ADDR` | `127.0.0.1:8080` | Listen address. The container sets `0.0.0.0:8080`. |
| `ACTA_DATA_DIR` | `data` | Parquet tree; created if missing, must be writable. |
| `ACTA_UI_DIR` | `ui/dist` | Built frontend, served at `/`. |
| `ACTA_TILES_DIR` | `tiles` | PMTiles archives, served at `/tiles/*`. |
| `RUST_LOG` | `info` | `tracing` filter, e.g. `info,acta=debug`. |

### Read path

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACTA_POOL_SIZE` | `4` | DuckDB connections. Each is an independent in-memory database. |
| `ACTA_MEMORY_LIMIT` | `1GB` | DuckDB memory limit **per connection**, in DuckDB size syntax. With pool 4 the worst case is four times this. |
| `ACTA_THREADS` | `1` | DuckDB threads per connection. The biggest read-path knob: a full-range scan or a deep table page is 2-3x faster at 4 threads. Keep `POOL_SIZE × THREADS` near the core count. |
| `ACTA_QUERY_TIMEOUT_MS` | `10000` | Per-query interrupt timeout. |
| `ACTA_MAX_RESPONSE_BYTES` | `8388608` | Maximum JSON response size; a larger result is rejected. |
| `ACTA_DASHBOARD_REFRESH_SECONDS` | `120` | How long the epaper panel waits between pictures; sent to it in `X-Refresh-Seconds`. |

### Write path and compaction

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACTA_FLUSH_INTERVAL_MS` | `10000` | Longest a row waits in memory before its `hot-` file is written. |
| `ACTA_FLUSH_MAX_ROWS` | `50000` | Flush early at this many buffered rows. |
| `ACTA_FLUSH_MAX_BYTES` | `67108864` | Flush early at 64 MiB of buffered payload. |
| `ACTA_INGEST_BACKLOG` | `256` | Batches queued before ingest applies backpressure. |
| `ACTA_INGEST_MAX_BODY_BYTES` | `16777216` | `POST /api/ingest` body limit; larger gets `413`. |
| `ACTA_INGEST_MAX_BATCH` | `10000` | Rows per ingest request; larger gets `413`. |
| `ACTA_COMPACTION_INTERVAL_MS` | `60000` | Compaction pass cadence. |
| `ACTA_COMPACTION_GRACE_MS` | `30000` | Delay after a bucket closes before folding, so in-flight flushes land first. |
| `ACTA_ROW_GROUP_SIZE` | `250000` | Rows per Parquet row group. The deployed unit sets `2000000` so a closed month is one group; see `design/001-overview.md`. |
| `ACTA_TRASH_RETENTION_MS` | `86400000` | How long superseded files stay in `.trash/`. |
| `ACTA_TRASH_GC_INTERVAL_MS` | `600000` | Trash sweep cadence. |

### Auth

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACTA_AUTH_UI_USER` + `ACTA_AUTH_UI_PASSWORD` | unset | Enables authentication. The UI credential may reach every path. |
| `ACTA_AUTH_HOME_USER` + `ACTA_AUTH_HOME_PASSWORD` | unset | Optional second dashboard credential, restricted to the home readings: `/api/series`, `/api/me`, `/api/session` and `/api/dashboard*` only. |
| `ACTA_AUTH_SENSOR_USER` + `ACTA_AUTH_SENSOR_PASSWORD` | unset | Optional sensor credential; may only `POST /api/ingest` and `POST /api/gps/{source}`. |

Set each pair together. Setting only the sensor pair is a startup error (it would leave the UI open); with no UI
credential, authentication is off. `mise run deploy:secrets` installs both pairs, usernames included, as podman
secrets, so the deploy always enables authentication.

### Backup

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACTA_BACKUP` | `off` | `on` enables the hourly upload pass. |
| `ACTA_BACKUP_MINUTE` | `3` | Minute past the hour of each pass. |
| `ACTA_S3_BUCKET` | unset | Required when backup is on. |
| `ACTA_S3_REGION` | derived | Read off a `s3.<region>.backblazeb2.com` endpoint; `us-east-1` otherwise. |
| `ACTA_S3_ENDPOINT` | unset | Endpoint of the S3-compatible provider, as a full `https://` URL; required for Backblaze B2. |
| `ACTA_S3_PREFIX` | empty | Optional key prefix. |
| `ACTA_S3_ALLOW_HTTP` | `off` | Allow a plain-HTTP endpoint (for example a local MinIO). |
| `ACTA_BACKUP_PING_URL` | unset | Pinged after every error-free pass, for a dead-man's-switch monitor. A podman secret. |
| `ACTA_BACKUP_AGE_RECIPIENT` | unset | Required when backup is on: the age public key (`age1…`) every object is encrypted to. Missing or unparsable is a startup error. |
| `ACTA_BACKUP_AGE_IDENTITY` | unset | Read only by `acta restore`: the private half of that key (`AGE-SECRET-KEY-1…`). Never installed on the server. |
| `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` | unset | Required when backup is on. |

With `ACTA_BACKUP` off, none of the S3 variables or the recipient are read and no upload is attempted.

### Alerts

| Variable | Default | Meaning |
| --- | --- | --- |
| `ACTA_ALERT_URL` | unset | The relay's `/alert` route, as a full `http://` or `https://` URL; the deploy renders `http://notify:8080/alert`. Unset means no checks are evaluated at all. |
| `ACTA_ALERT_TOKEN` | unset | Bearer token for that route: notify's own `ALERT_TOKEN`, installed on both sides as the podman secret `notify-alert-token`. Missing means no checks are evaluated, with one warning in the log. |

There is nothing else to set: the checks themselves — reading, thresholds, windows, levels — are constants in
`service/src/alerts.rs`, so a change to any of them is a redeploy.

DuckDB 2.0 ships time zone, calendar and collation support as the `icu` extension instead of in the core. The service
never sets a session time zone and keeps all time handling in UTC, so it does not depend on that extension being
present. For the same reason, the writer builds its timestamp column with `CAST(make_timestamp(ts_us) AS TIMESTAMPTZ)`;
`make_timestamptz` is icu-gated and made every flush fail. Anything that needs a named zone,
`current_setting('TimeZone')` or `epoch(<timestamptz>)` stays out of the queries.

## Testing

`mise run test` runs the hurl scenarios against a running service's read API (see `design/003-visualization.md`).
`mise run test:ingest` (`tools/simulate_ingest.py`) keeps posting realistic data for every source until interrupted,
including the `eos-stats` host gauges that `stats/collect.py` posts from the server and the `eos-power` smart plug
readings, which exercises the whole write
path including tier compaction. It targets `ACTA_URL` (default the dev server on
`127.0.0.1:8080`); set `ACTA_AUTH=user:pass` when the target has authentication enabled. `--fast` compresses the
cadence and `--duration` bounds the run. `--load` switches to load-test
mode: it ramps concurrent connections until throughput plateaus or errors rise, then holds, reporting requests/s,
rows/s and latency percentiles. To test with a clean dataset, point a service at a scratch `ACTA_DATA_DIR` or empty
`data/`; `mise run migrate` followed by `mise run migrate:split` rebuilds the tier files from `traces.parquet`.
