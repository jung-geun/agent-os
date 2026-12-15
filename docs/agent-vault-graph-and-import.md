# Agent Vault: knowledge graph and external vault import

Both features sit on top of the owner's `agent-vault` skill and use only its MCP tools. They are owner-only
(`/api/agent-vault/*` routes are `deny` for agent credentials in `apps/control/src/agent-route-policy.ts`).

## What the skill offers (agent-vault 1.3.x)

- Links are text: Obsidian `[[wikilinks]]`, `relation:: [[target]]` lines and `memory:<id>` citations. There is no relation,
  graph or backlink API, and durable memories / journal entries are immutable SQLite records (`remember`, `log_write`).
- Documents are written with `doc_write` (create, replace with the `sha256` from `doc_read`, append-only under `user/`).
- There is no "import another vault" or "reindex" tool. `migrate` only moves legacy notes that are already inside the vault
  into SQLite; `vault-cli migrate --from-wiki/--from-repo` imports a different (OpenSpec/wiki) layout. Each write keeps the
  skill's own index current, so nothing needs reindexing.
- `tidy` is a read-only audit of tags and links (broken links, orphans).

## Graph (`GET /api/agent-vault/graph?project=&kinds=&edges=&minWeight=&focus=&depth=&limit=&since=&view=`)

- Nodes: durable memories, journal entries and Markdown documents (`project_list`, `history`, `doc_list`, `doc_read`).
- Edges: `link` (wikilinks, relation lines, `memory:` citations), `replaces` (a line that says it replaces/supersedes/대체
  `memory:<id>`, and the skill's `supersededBy`), derived `tag` (shared non-provenance tag, nearest neighbours in time) and
  `similar` (TF-IDF over titles and bodies, top 3 per entry above 0.2). Weights are 0..1; explicit edges are 1.
- The skill's `similar` search is not used: every hit counts as a read of that memory in the skill's statistics.
- Cached in Control (`apps/control/src/agent-vault-graph.ts`), invalidated by every AgentOS write and by a cheap fingerprint of
  the vault folder (sizes and mtimes), so writes by agents and hooks show up too. Selection: filters, BFS around `focus` up to
  `depth`, then at most `limit` (≤ 500) nodes by distance, degree, backlinks and date. Nodes carry `incoming` (backlinks).
- Build order and limits: durable memories of every project first (≤ 1 500 per namespace), then documents (≤ 1 500), then the
  journal with what is left of the 6 000-entry budget, shared fairly (30..300 per namespace). Up to 200 projects. Journal entries
  are immutable, so a rebuild reads only the new journal pages and takes the rest from the previous build. Notices are aggregated
  (one line per kind of limit, journal notices only when journal entries are shown).
- `since=YYYY-MM-DD`: only entries dated on or after that day (undated documents are left out). The UI offers 7/30/90/365 days.
- `view=projects`: the project map instead of entries (`nodes`/`edges` empty, `overview` filled): one area per project plus
  `@global` (shared knowledge, global memories) and `@user`, with counts, last date, top tags and the most linked entries, and the
  links between areas (explicit and derived counts, weight 0..1, the strongest 400). Older servers answer without `overview`;
  the UI then draws the entries.
- `GET /api/agent-vault/hub?project=` (owner only, `deny` for agents): the summary of a project (`@global`, or empty for the whole
  vault): counts, top tags, most linked entries, recent memories and documents, decisions (`type: decision`, decision tags or
  words), lessons (lesson tags or words such as 교훈, 실패, 주의, root cause), corrections and related projects. Replaced entries
  are left out of the lists and shown under corrections. `GET /note` adds `replacedBy` (the newest correction) from the cached
  graph.
- UI (`apps/web/src/agent-vault-graph.tsx`, layout in `agent-vault-force.ts`): opens on the project map (circles sized by entries,
  lines by cross-project links); a click (or a project name in 찾기) opens the project, the path above the canvas (프로젝트 지도 ›
  project › 초점) leads back, and `전체 항목 그래프` shows every entry. Colours by project (the 11 biggest), kind or recency;
  replaced entries are hollow. Everything is drawn in screen pixels (labels stay 12 px, small nodes stay clickable); labels only for
  hubs and around the pointer or the open entry, never overlapping. The layout is deterministic (seeded, cluster anchors in a
  sunflower), settles before the first paint and fits the view. Keys on the canvas: arrows pan, + − zoom, 0 fits, Enter opens the
  hovered node. The pane beside it shows the open entry with its graph neighbours (links, backlinks, same tag, similar), or the
  hub of the project when nothing is open. Counts and limits are one line (`표시 300/1591`) with an `알림 n개` popover.

## Automatic links

New entries created through AgentOS get one `관련: …` line pointing at the most related existing memories/documents
(`[[path|title]]` or `memory:<id> (title)`), written together with the entry. Existing entries are never rewritten (durable
records are immutable); their side of the connection is the backlink the graph derives. `autoLink: false` turns it off.
An existing entry of the same project with the same title and nearly the same terms is always the first link.

## Recall for agents

The native agent's memory is wrapped by `withAutoLinks` (`agent-vault-linker.ts`, wired in `main.ts`) and the sandboxed agents'
`memory_search`/`knowledge_search` use the same ranking (`agent-vault-recall.ts`):

- Search asks the skill for about twice as many candidates and ranks them again: the skill's order per source (memories, then
  documents, then the journal), the share of query words in title and body, recency, backlinks, and a penalty for replaced or
  archived entries. Near-identical results are folded (`(비슷한 기록: …)`). A replaced memory starts with
  `⚠️ 이 기록은 memory:<new> …로 대체되었습니다` and the newest replacement is put right in front of it. When the query names a project
  and there is room, the project's hub (`hub:<project>`) is added.
- `memory_remember` / `memory_add`: a note whose text equals an existing note of the same project apart from case, spacing and
  punctuation (or one written in the last 50 writes) is not stored again; the existing ref comes back with `created: false`.
  A close note (same title, other numbers) is stored and linked to the older one.
- `vault_read hub:<project>` (also `hub:global`, `hub:all`) reads the hub as Markdown; reading a replaced memory starts with the
  line naming its newest replacement. `knowledge_fetch` reports `superseded_by` and follows it with `follow_supersedes: true`.
- The ranking uses the cached graph only and never waits for it; a background rebuild starts at most every 10 minutes from agent
  activity (a build lists every memory through `history`, which the skill counts as a read).

## External vault import (`/api/agent-vault/uploads…`)

The owner picks (or drops) a folder in the browser, picks/drops an archive (`.zip`, `.tar.gz`/`.tgz`, `.tar`), or names a folder
on the AgentOS computer. Everything is imported **as it is** (original projects and paths, missing projects are created); there are
no mapping options in the UI. Only notes that conflict with the vault are asked about.

### Getting the files into a staging session (`<private>/tmp/agent-vault-uploads/<id>`, 2 h)

- **One archive (default from 200 files).** The browser builds a tar stream while it reads the files (`tarStream`, ustar + pax
  `path=` records for long/non-ASCII names, a few files read ahead) and compresses it with `CompressionStream('gzip')`; the
  compressed stream is cut into pieces of 640 KiB and sent one by one — no full archive in memory.
  `POST /uploads/archive {name?, format: tar.gz|tar|zip, bytes?, files?}` starts the session,
  `POST /uploads/:id/archive {offset, data(base64 ≤ 640 KiB)}` appends in order (JSON body < 900 KiB, under the 1 MB Caddy limit),
  `POST /uploads/:id/extract {bytes}` checks the length and unpacks. A picked archive file is sent the same way, as it is.
  Control reads the archive itself (`apps/control/src/agent-vault-archive.ts`, node:zlib only): tar streamed through `createGunzip`,
  ZIP from its central directory (stored and deflate only; other methods, encryption and ZIP64 are refused in Korean when a needed
  entry uses them). Refused outright: absolute names, `..`, drive letters, NUL in names, more than 60 000 entries, more than 1 GiB
  unpacked, an unpacking ratio over 200× past 32 MB (gzip bomb), a ZIP entry that inflates past its declared size, bad CRC or header
  checksums. Symlinks, hard links, devices and `__MACOSX/` are never created; they are counted with a reason. One top folder is dropped
  (it names the import). Each regular file then goes through exactly the folder upload's `receive()` rules (hidden, binary,
  `-wal/-shm/-journal`, 5 MB per file / 64 MB database, 20 000 files / 200 MB, case-only duplicates). The vault database is copied
  with SQLite `VACUUM INTO`; when the archive also carries `memory.db-wal` (the browser adds it), the log is replayed first, so a
  live vault is copied consistently. A 12 330-file / 40 MB vault is a 7.7 MB tar.gz: 13 pieces, 15 requests with start and extract.
- **File batches (fallback, small folders).** `POST /uploads {name, files, bytes}`, then `POST /uploads/:id/batch {items:[…]}`
  (≤ 500 items, ≤ 640 KiB of file bytes, JSON ≤ 960 KiB) or `/chunks` (one item), same rules per item; `/skipped` drops files the
  browser could not read. 12 243 notes are about 60 batch requests.
- **Folder on the AgentOS computer.** `POST /uploads/from-path {path}` (owner only, private folders refused, symlinks not followed).

`chunks`, `batch`, `skipped` and `archive` share the "upload" rate-limit bucket (600/min for a validated owner session, 120
otherwise); the browser retries a 429 after `Retry-After` (else 2, 4, 8 … ≤ 30 s, 5 times).

### Preview: conflicts only

`POST /uploads/:id/plan {}` is a dry run. The plan has counts, `groups` (everything that is not written, by action and reason, with
counts and examples — so nothing looks lost), `newProjects` (shown folded as "새 프로젝트 N개 · 보기") and `conflicts`: notes whose
vault path holds other content (or two uploaded files for one path), each with the possible choices (`replace` — overwrite after a
backup, appends for `user/`; `keep-both` — the import goes to `<name>-imported-<hash>.md`; `skip`). The plan id does not depend on
the choice; with no conflicts the UI has no conflict step. Apply options: `conflict` (for all: `skip` default for the API,
`keep-both` default in the UI, `replace`, `prefer-newer`) and `resolutions:[{path, choice}]` per note. `projectMode/project` are
still accepted by the API (tests, scripts) but not offered.

Why an owner's preview said "건너뜀 4464": the skill's `migrate` copies legacy `projects/<p>/worktrees/**.md` (and `logs/`,
`long-term/` …) into SQLite with `source_path`. The old planner imported the Markdown copies as work journal entries and *skipped*
every database record of kind `worktree`/`handoff` — for that vault about 4 300 of the 4 464 (its backup manifest lists 4 300
worktree notes written). Now a database record whose `source_path` is an uploaded legacy note is shown as **이미 있음** ("같은 기록의
이전 형식 Markdown 파일로 가져옵니다") and imported once, from the note; worktree/handoff records without such a note are imported as
work journal entries instead of being skipped. Still left out, by reason: README/top-level files, `_meta/`, JSON, generated
weekly views, short-term agent state, superseded/archived/team records, global journal entries.

### Apply in the background with progress

`POST /uploads/:id/job {planId, conflict, resolutions}` starts applying and returns the job at once; `GET /uploads/:id/job` polls it
(the UI every second; both GETs are in the poll-read budget), `GET /uploads/jobs` lists recent jobs so a reloaded page reattaches to
a running one (or shows the result of the one it started). Phases: `plan` (확인: the plan again, only when the cached preview is older
than 30 min or the mapping changed; a different plan id fails the job with `revision_conflict`, nothing written), `backup` (백업:
files and bytes), `write` (쓰기: done/total, written/kept-both/failed), `index` (색인: the skill's `tidy` link audit and the graph
invalidation), `done` (완료, with the result: counts, backup folder, created projects, link check). `POST /uploads/:id/apply` still
applies synchronously (same job). Finished jobs are kept for 2 h.

Mapping: Markdown documents keep their vault path (`projects/<p>/…`, `shared/knowledge/…`, `user/…`); a plain Markdown folder goes to
`projects/agentos-agent/wiki/<folder-name>/…`. Memories of the uploaded `memory.db` (read from the staged copy with `node:sqlite`)
become new `remember` / `log_write` records tagged `imported`, `import-<hash>`; legacy `long-term/` and `agents/<role>/memory.md`
files become memories, `logs/`, `worktrees/`, `agents/handoffs/` become journal entries. Duplicates are found by path + body hash
(documents) and by content hash or the import tag (memories; ids are never reused). Credentials are detected with the skill's own
`lib/secret-detector.mjs`.

Backup: `~/Library/Application Support/AgentOS/native-agent/vault-backups/<time>-<planId>/` with the documents that will be
replaced or appended to (`files/<vault path>`), a `VACUUM INTO` snapshot of `.agent-vault/memory.db` when memories are added,
and `manifest.json`. New documents need no backup. Links inside imported documents are not rewritten; the `tidy` result after
the import reports broken links.
