# 작업 관리자 (Task Manager)

The 작업 관리자 window replaces 리소스 모니터 under the same app id (`resource-monitor`) and path (`/system/metrics`), so saved
windows, menu bar links and shared desktop documents keep working. The former monitor is embedded unchanged in the **모니터** tab
(memory cleanup, Docker VM budget, sensors, public IP) and the recorded history in **기록**. The background collector (Prometheus +
node_exporter, off by default) adds its panel to **모니터** and PromQL charts to **기록**, falling back to the built-in history when it is
off or not answering — see [metrics-collector.md](metrics-collector.md).

## Tabs
- **CPU · 메모리 · 디스크 · 네트워크**: the process table (name, % CPU, CPU time, threads, PID, user, state, start, parent PID, command
  line; list or tree), scope 전체 / 내 프로세스 / AgentOS, search, 2 s refresh; summary graphs below (per-core CPU, memory
  breakdown with swap and pressure, disk I/O and volumes, interfaces).
- **GPU**: utilisation graph and devices (macOS IOAccelerator; Linux nvidia-smi or amdgpu sysfs; otherwise "알 수 없음").
- **연결**: every socket with process/PID, open ports per process, and remote IPs tracked across samples.

The window is a kit window (`apps/web/src/mac-app/`, `MacWindow`): the tabs are the sidebar's source list (프로세스 / 시스템), the
process table is a `MacTable` (sortable headers, row selection, cards in a narrow window) and the inspector is the window's inspector
(under the table in windows below ~1280px). Only the tree indent, sparklines and per-tab graphs keep a small `task-manager.css`.

Toolbar: 중지 (send a signal), 정보 (inspector: full masked command line, open files, sockets, CPU/memory mini graphs), 실행
(launch a process), 기록 (signals and launches of this Control run).

## Server (apps/control/src/task-manager*.ts)
Routes under `/api/system/task-manager/*`, all owner-only and `deny` for agent credentials in `agent-route-policy.ts`; POST routes
need the owner CSRF token. No agent tool exists.

| Data | macOS | Linux |
|---|---|---|
| processes | `/bin/ps -axww -o …` (+ host-sensors sample for threads, disk and network rates; the sample alone if ps cannot run) | `/proc/<pid>/{stat,status,cmdline}`, `/etc/passwd` |
| connections | `/usr/sbin/lsof -nP -i -FpcuftPnT` | `ss -tunapH`, else `/proc/net/{tcp,tcp6,udp,udp6}` + `/proc/<pid>/fd` |
| open files | `lsof -nP -p PID -F f` | `/proc/<pid>/fd` |
| interfaces | `/usr/sbin/netstat -ibn` + `os.networkInterfaces()` | `/proc/net/dev` |
| volumes | `/bin/df -kP` | `df -kP` |
| disk I/O | `ioreg -r -c IOBlockStorageDriver` | `/proc/diskstats` (whole devices) |
| memory | `vm_stat`, `sysctl -n vm.swapusage` | `/proc/meminfo` |
| GPU | `ioreg -r -d 1 -c IOAccelerator` | `nvidia-smi --query-gpu=…`, `/sys/class/drm/card*/device` |

Every program is a fixed absolute path with an argument array (no shell), C locale, minimal PATH, a time limit and an output cap.

### Signals
`POST /processes/:pid/signal {signal, startIdentity, acknowledgeRisk?}`. The server re-reads the process and refuses when the start
identity changed (409). **Refused (403)**: PID 0/1, kernel threads, Control itself, AgentOS services (command line carries the AgentOS
home with `--agent-os-home`, `up --foreground` or host-bridge), AgentOS ancestors of Control, other users' processes and processes
whose owner is unknown. **Needs acknowledgement (409 → checkbox)**: other descendants of Control (agent work, terminals), non-AgentOS
ancestors of Control, session-critical processes (WindowServer, loginwindow, Dock, systemd, gnome-shell …). Processes launched from
the task manager are not warned about. Each attempt is an audit event (`task_manager.signal`: PID, masked name, signal, outcome).

### Launch
`POST /launch {command, args[], cwd?, shell}`: argv without a shell by default, `/bin/sh -c` when asked; minimal environment (PATH,
HOME, USER, LOGNAME, SHELL, LANG, TMPDIR, TERM=dumb); last 64 KB of output kept in memory for the 20 latest launches. The audit
event (`task_manager.launch`) holds the executable name and argument count only.

### Privacy
Command lines and process names are masked (secret-patterns plus `--password x`, `TOKEN=x`-style options) before they leave Control;
environments are never read. Remote IP tracking lives in Control memory (24 h, 2,000 addresses) and is fed only when the 연결 tab
polls. Reverse DNS is one query per click (2 s timeout, cached 1 h); no geolocation service is called.
