# 백그라운드 지표 수집기 (Prometheus + node_exporter)

AgentOS can run a real **Prometheus** server and **node_exporter** in the background, collect OS metrics and AgentOS's own
`GET /metrics`, and show them in the 작업 관리자 (**모니터**: the collector's state; **기록**: PromQL charts). When the collector is
off or not answering, 기록 shows the built-in metrics history (`metrics-history.ts`, SQLite) as before.

Code: `apps/control/src/prometheus-runtime.ts` (install, config, processes), `apps/control/src/prometheus-service.ts` (reconcile
loop, settings rows, owner-only PromQL proxy), `apps/web/src/task-manager-prometheus.tsx` (panel and charts),
`packages/contracts/src/metrics-collector.ts` (view types). Tests: `tests/integration/metrics-collector.test.ts`.

## 1. Design

| | Native binaries (chosen) | Docker containers |
|---|---|---|
| Runs on | this Mac, neo, any Linux (darwin/linux × arm64/amd64 official archives) | only where Docker runs; on macOS inside the Docker VM |
| OS metrics | node_exporter sees the real host (macOS: CPU, memory, disk, network, load; Linux: everything incl. hwmon) | node_exporter in a VM sees **the VM**, not the Mac |
| Memory | Prometheus + exporter only | + Docker VM share |
| Lifecycle | AgentOS starts/stops processes it recorded | depends on Docker Desktop being up |

So: native. Versions are pinned with the SHA-256 of each release's `sha256sums.txt`:

- Prometheus **3.13.7** (the LTS line, supported until 2027-07-31)
- node_exporter **1.13.1**

Install: on first enable the leader downloads `https://github.com/prometheus/<kind>/releases/download/v<ver>/<kind>-<ver>.<os>-<arch>.tar.gz`
(at most 300 MB, streamed through SHA-256), refuses a mismatch, extracts only the one binary with `tar` (argument array, no shell)
into `<home>/runtime/prometheus/bin/<kind>-<ver>/<kind>` (0755, owner-only directories 0700).

Layout under `<home>/runtime/prometheus/`: `bin/`, `data/` (TSDB), `logs/<kind>.log` (rotated at 5 MB), `state/<kind>.json` (pid,
binary, flag fingerprint), `prometheus.yml` (0600), `agentos-scrape-token` (0600).

### Who runs it (zero-downtime update)
The **leader Control generation** (`isLeaderProcess()`, like cron and channels) reconciles every 30 s and on every settings change:
install → write config (SIGHUP when it changed: no restart) → start what is not running → restart what runs with other flags. The
processes are **detached** (own process group) and recorded, so when a new generation takes over it **adopts** them by pid +
command line (a reused pid running something else does not count) — no gap in collection, no restart. Follower generations only read
(status, PromQL). `agentos down` stops both (`scripts/services.ts` → `stopMetricsCollectors`). Switching off stops the processes and
keeps the data. The supervisor is not involved, so it does not clash with the generation structure.

### What is scraped (all on 127.0.0.1)
- `node` — node_exporter (`--web.listen-address=127.0.0.1:39100`)
- `agentos` — Control `GET /metrics` through the router port (`controlPort`, 4310), `Authorization: Bearer` from `credentials_file`;
  at least every 15 s (Control caches its snapshot for 15 s)
- `prometheus` — itself (`127.0.0.1:39090`)

What node_exporter cannot give on macOS is exported by AgentOS from host-sensors and collected next to it: `agentos_gpu_usage_ratio`,
`agentos_power_watts`, `agentos_memory_pressure_level`, `agentos_memory_breakdown_bytes{kind}`, `agentos_memory_used_bytes`,
network rates, and the busiest processes by name (`agentos_host_process_cpu_percent{process}`,
`agentos_host_process_resident_bytes{process}`, top 10 each, names through `safeLabel`) and `agentos_host_processes`. The built-in
SQLite history does not record the per-process families (name churn).

### Security
- Only loopback listeners; no `--web.enable-lifecycle`/`--web.enable-admin-api`.
- The scrape token is a separate token (`MetricsConfig.issueScrapeToken`): its plain value lives only in the 0600 credentials file,
  Control keeps its SHA-256; issuing/revoking the owner's metrics token does not touch it. It is re-issued when the file is missing or
  no longer matches.
- The collectors get a minimal environment (PATH, HOME, LANG, TZ, GOMEMLIMIT) — no AgentOS secrets.
- PromQL goes through Control only: `/api/system/task-manager/prometheus{,/query,/query_range}` — the signed-in, undelegated owner;
  `deny` for agent credentials in `agent-route-policy.ts`; read-only (no admin API is reachable); at most 11,000 points per series,
  200 series, 4,000-character queries, 20 s query timeout. Scrape errors shown in the status mask `Bearer …`/`aos_metrics_…`.
- Labels follow the existing `safeLabel` rules (no e-mail addresses, paths, secrets).

## 2. Settings (`관측성` group; web 설정, CLI `agentos settings`, chat `agentos_settings`)

| Key | Default | Who | Notes |
|---|---|---|---|
| `metrics.prometheus.enabled` | **false** | owner | turning on asks for confirmation (download ~115 MB, resident processes) |
| `metrics.prometheus.scrapeIntervalSec` | 15 | manager | 5–300 |
| `metrics.prometheus.retentionDays` | 15 | manager | `--storage.tsdb.retention.time`; lowering asks |
| `metrics.prometheus.maxMB` | 2048 | manager | `--storage.tsdb.retention.size`; whichever limit is reached first |
| `metrics.prometheus.memoryLimitMB` | 256 | manager | `GOMEMLIMIT` of Prometheus (soft); node_exporter gets 64 MiB |
| `metrics.prometheus.ports` | `{"prometheus":39090,"nodeExporter":39100}` | manager | when another program uses them |

Changing retention, size, memory or ports restarts Prometheus (a few seconds without samples); the interval reloads it (SIGHUP).

**Why off by default:** turning it on downloads ~115 MB from GitHub and keeps two more processes resident (Prometheus typically
100–200 MB RSS with ~1–2k series, node_exporter ~20–30 MB) plus up to `maxMB` of disk. On the 8 GB machines (this Mac, neo) that
is a noticeable share, and the built-in SQLite history already covers the basic charts at almost no cost. The owner turns it on with
one switch in 작업 관리자 > 모니터 (or the setting); every limit above then applies.

## 3. 작업 관리자
- **모니터** — under the embedded resource monitor: "백그라운드 수집기 (Prometheus)" panel: on/off switch (asks first), state
  (설치 중 with download progress / 시작 중 / 수집 중 / 오류 / 다른 세대가 관리 중), each process (PID, memory, port), targets
  (OS · AgentOS · Prometheus, 정상/실패), storage (size / cap, retention, series, oldest sample).
- **기록** — data source switch **Prometheus / 내장 기록**. Prometheus groups: 시스템 (CPU by mode, load, memory incl. the macOS
  "app + wired + compressed" formula, memory pressure, disk usage per volume, disk I/O, network without loopback/virtual interfaces,
  temperature where node_exporter has it, GPU and power from AgentOS), 프로세스 (CPU/memory top 8 over the period, AgentOS and collector
  memory, process count), AgentOS (runs, tokens, requests, latency, tool calls, quota), 수집기 (up, scrape time, series, storage), and a
  free PromQL box (`$__rate`, `$__range` placeholders). Periods 1h / 6h / 24h / 7d, live refresh every 30 s. If Prometheus is off or
  does not answer, the built-in history is shown with the reason and the panel.

## 4. 실측 / 확인
See the change report for the measurements of this version (download, scrape of all three targets, PromQL through the Control
proxy, RSS of both processes and TSDB size after a few minutes). The test harness used by hand is `.e2e-prom/harness.ts` (temporary
home and ports 49090/49100/48310; `keep` as the 5th argument leaves the processes running).
