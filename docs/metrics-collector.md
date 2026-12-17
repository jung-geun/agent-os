# 백그라운드 지표 수집기 (Prometheus + node_exporter)

AgentOS runs a real **Prometheus** server and **node_exporter** in the background (on by default since 0.1.28), collects OS metrics
and AgentOS's own `GET /metrics`, and draws **every resource graph of the 작업 관리자** from it: the graph strip above the process
table, the 모니터 (Windows 작업 관리자 > 성능 layout) and 기록 (1 hour – 7 days), plus 사용량 통계 > 기록. The built-in SQLite history
(`metrics-history.ts`) is **retired**: it no longer records unless the owner sets `metrics.history.enabled` again, and nothing reads
it. Without a queryable Prometheus (switched off, still downloading, failed, Docker image) the graphs fall back to Control's live
samples kept in browser memory only — no history, with a notice and a switch to turn the collector on.

Code: `apps/control/src/prometheus-runtime.ts` (install, config, processes), `apps/control/src/prometheus-service.ts` (reconcile
loop, settings rows, owner-only PromQL proxy), `apps/web/src/task-manager-promql.ts` (the live PromQL and parsers),
`apps/web/src/task-manager-live.tsx` (Prometheus range queries or the live fallback), `apps/web/src/task-manager-perf*.ts(x)` (graph
strip, 모니터), `apps/web/src/task-manager-prometheus.tsx` (collector panel and 기록 charts), `packages/contracts/src/metrics-collector.ts`
(view types). Tests: `metrics-collector.test.ts`, `task-manager-promql.test.ts`, `task-manager-ui.test.ts`.

## 1. Design

| | Native binaries (chosen) | Docker containers |
|---|---|---|
| Runs on | macOS, any Linux (darwin/linux × arm64/amd64 official archives) | only where Docker runs; on macOS inside the Docker VM |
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
- `node` — node_exporter (`--web.listen-address=127.0.0.1:39100`), every `scrapeIntervalSec` (5 s by default: the live graphs)
- `agentos` — Control `GET /metrics` through the router port (`controlPort`, 4310), `Authorization: Bearer` from `credentials_file`;
  at least every 15 s (Control caches its snapshot for 15 s)
- `prometheus` — itself (`127.0.0.1:39090`), at least every 15 s (its ~800 series change slowly)

What node_exporter cannot give on macOS is exported by AgentOS from host-sensors and collected next to it: `agentos_gpu_usage_ratio`,
`agentos_power_watts`, `agentos_memory_pressure_level`, `agentos_memory_breakdown_bytes{kind}`, `agentos_memory_used_bytes`,
network rates, and the busiest processes by name (`agentos_host_process_cpu_percent{process}`,
`agentos_host_process_resident_bytes{process}`, top 10 each, names through `safeLabel`) and `agentos_host_processes`. Since 0.1.28
`/metrics` also carries the agent-activity families the SQLite history used to compute (runs by role/channel and state, queue,
sub-agents, active sessions, run states, API-equivalent cost, first-token time, model errors by kind, project cost, AgentOS process
CPU/RSS), so Prometheus records them.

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
| `metrics.prometheus.enabled` | **true** (Docker image: false) | owner | turning on asks for confirmation (download ~115 MB, resident processes) |
| `metrics.prometheus.scrapeIntervalSec` | **5** | manager | 5–300; node_exporter only (AgentOS and Prometheus ≥ 15 s) |
| `metrics.prometheus.retentionDays` | 15 | manager | `--storage.tsdb.retention.time`; lowering asks |
| `metrics.prometheus.maxMB` | 2048 | manager | `--storage.tsdb.retention.size`; whichever limit is reached first |
| `metrics.prometheus.memoryLimitMB` | 256 | manager | `GOMEMLIMIT` of Prometheus (soft); node_exporter gets 64 MiB |
| `metrics.prometheus.ports` | `{"prometheus":39090,"nodeExporter":39100}` | manager | when another program uses them |

Changing retention, size, memory or ports restarts Prometheus (a few seconds without samples); the interval reloads it (SIGHUP).

**Why on by default (0.1.28):** the owner asked for the task manager's graphs to come from exporter + Prometheus, not SQLite. Measured
on the production 8 GB M1 (0.1.19): Prometheus 44 MB and node_exporter 20 MB resident; the TSDB grew 59 KB in 2 minutes at 15 s.
With node_exporter at 5 s (~530 series) the head holds ~1.6k series and the disk grows roughly 4–6 MB/hour before compaction, far
under the 2 GB cap. The first enable downloads ~115 MB in the background (the leader's reconcile loop; progress is shown in the
작업 관리자). Off by default where it cannot help: the Docker image (`AGENTOS_EDITION=container`: node_exporter would see the
container) and `AGENTOS_METRICS_COLLECTOR=off` (the test suite sets it so no test downloads anything).

**Settings file:** `metrics-prometheus.json` stores only what the owner changed (`"v": 2`). Files written by ≤ 0.1.27 froze every
default at the time; their `scrapeIntervalSec: 15` was the old default, so it is dropped and 5 s applies — on/off, retention, size,
memory limit and ports stay as they were.

### The retired SQLite history (`metrics.history.*`)
Kept, not deleted: the four settings stay (marked 폐기), `GET /api/metrics/{series,query,history/status}` stay owner-only and read the
old file if it exists, and `<home>/metrics/metrics.sqlite` is never removed by AgentOS (deleting recorded data is the owner's call).
Recording is off by default; a pre-0.1.28 `enabled: true` no longer counts — the switch is now stored as `recording`, so only setting
`metrics.history.enabled` again turns it back on. A new install never creates the file.

## 3. 작업 관리자
- **CPU · 메모리 · 디스크 · 네트워크 · GPU tabs** — the graph strip on top (last minute, current value in large type; the tab's own
  graph highlighted, a tile selects its tab), the process table below (one 28 px line per process, the command line ends in … with the
  whole line in its tooltip; a column no process has a value for, e.g. 스레드 on macOS, is hidden).
- **모니터** — Windows 작업 관리자 > 성능: on the left CPU, 메모리, 디스크 N (per physical disk), adapters (per interface), GPU, Neural
  Engine, Docker VM with a sparkline and a one-line readout (`CPU 12% 3.2GHz`, `메모리 6.5/8 GB (81%)`, `디스크 0 (/) 3%`,
  `네트워크 en0 S: 59 Kbps R: 61 Kbps`); on the right the selected one's graph (1 / 5 / 15 minutes, grid, top of scale) and figures:
  CPU (usage, speed if known, processes, threads, uptime, logical processors, user/system, load, temperature, power, model; a
  per-logical-processor grid from `node_cpu_seconds_total{cpu}`), memory (in use with compressed, available, swap, cached, wired,
  pressure, composition bar, cache clean-up), disk (active time — macOS: read+write time, capped at 100% —, average response, read/write
  speed, volumes with format), network (send/receive, adapter, IPv4/IPv6 from the interface, the public IP masked until shown), GPU,
  Neural Engine (power and state; Apple publishes no utilisation), Docker VM budget. Narrow windows and phones: list → detail.
- **기록** — Prometheus only: 시스템, 프로세스, 토큰·비용, 에이전트 활동, 도구, 수집기 and a free PromQL box (`$__rate`, `$__range`);
  1h / 6h / 24h / 7d, refresh every 30 s; the collector panel (switch, state, processes, targets, storage) below. 사용량 통계 > 기록 shows
  the same view opened on 토큰·비용.
- Live graphs use `irate(…[max(20s, 4×scrape)])` so they move every scrape; history charts use `rate` over the step.

## 4. 실측 / 확인
See the change report for the measurements of this version (download, scrape of all three targets, PromQL through the Control
proxy, RSS of both processes and TSDB size after a few minutes). The test harness used by hand is `.e2e-prom/harness.ts` (temporary
home and ports 49090/49100/48310; `keep` as the 5th argument leaves the processes running).
