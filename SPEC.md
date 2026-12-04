# todoer — product & technical spec

A dead-simple shared todo app for exactly **two people** (the owner and their teammate).
This document is the contract between the backend (`apps/api`) and the frontend (`apps/web`).
If you need to deviate, update this file in the same change and say why.

## Monorepo layout

```
package.json          npm workspaces root ("apps/*")
apps/api              @todoer/api  — Node.js (plain JavaScript, ESM), Express 5, pg, Postgres 16
apps/web              @todoer/web  — Next.js (App Router, TypeScript, React)
SPEC.md               this file
```

- Node 24, npm 11. Use npm workspaces, no pnpm/yarn.
- API binds to `API_HOST` (default `127.0.0.1`) on `API_PORT` (default `4000`). Web listens on `http://localhost:3000`.
  Production uses Caddy at `https://api.todo.customsai.org` and the web app at `https://todo.customsai.org`.
  Set `PUBLIC_API_URL=https://api.todo.customsai.org` to advertise the preferred direct API base in agent examples.
  Forwarded headers are trusted only from loopback proxies (Caddy/Next), not remote clients.
- The web app proxies `/api/*` → `http://localhost:4000/api/*` via Next `rewrites()` so the browser
  only ever talks to its own origin (no CORS, cookies just work). The API base for server-side
  rewrites comes from env `API_URL` (default `http://localhost:4000`).
- `apps/api/.env` already exists (gitignored) with `DATABASE_URL`, `API_PORT`, `SESSION_SECRET`.
  The database `todoer` exists on the local Postgres and is owned by role `todoer`.

## Users & auth

- Exactly two seeded users. No signup UI or endpoint.
  - `maxim` — display name "Maxim" (the owner)
  - `german` — display name "German" (the teammate)
  - Usernames/display names/passwords come from env when present
    (`SEED_USER1_USERNAME`, `SEED_USER1_NAME`, `SEED_USER1_PASSWORD`, same for `USER2`);
    otherwise the seed generates random passwords and prints them once.
- Passwords hashed with bcrypt (`bcryptjs`).
- Browser auth: `POST /api/auth/login` sets an httpOnly, SameSite=Lax cookie `todoer_session`
  (opaque random id stored in a `sessions` table, never expires; the 400-day cookie is re-issued by `GET /api/me` so it never lapses). Logout deletes it. API tokens never expire until revoked.
  Cookies use Secure when `COOKIE_SECURE=true` or `NODE_ENV=production`; otherwise it is off for local development.
- Agent auth: `Authorization: Bearer <token>`. Each user can create personal API tokens
  (stored as sha256 hashes; plaintext shown once on creation). The seed creates one token per user
  and prints it. A request authenticated by token acts **as that user** (so "me" = token owner).
- Create-only tokens (`scope: "create"`, secret prefix `tdc_`) are for other servers, see **Reports**.
  They can call `POST /api/tasks` for one project and nothing else: every other endpoint answers 403.
- Every endpoint except `POST /api/auth/login`, `GET /api/health` and `GET /api/agent` requires auth.
  401 → `{ "error": "unauthorized" }`.
- Both users can see and edit **everything**. There is no private data between them.

## Domain model

### Task
| field | type | notes |
|---|---|---|
| id | uuid | |
| webUrl | text (optional) | `${PUBLIC_WEB_URL}/tasks/${id}` when configured (trailing slashes removed); omitted when unset. Included on every task response. |
| title | text | may be empty string. **No field is ever required.** |
| notes | text | may be empty |
| done | boolean | default false |
| doneAt | timestamptz \| null | |
| list | `"now"` \| `"later"` | `later` = the shared "Future changes / things to look at" list. default `now` |
| dueDate | date (`YYYY-MM-DD`) \| null | Tasks created in Now default to today + 7 days when `dueDate` is omitted (explicit `null` = no date; tasks created in Later stay undated). Planning a Later task (list → now, assigning, handoff) sets today + 7 days if it has no due date or it is already past, unless the same request sets one. Dates and "today" use `SCORE_TIMEZONE` (default `UTC`). |
| priority | 0..3 | 0 none (default), 1 low, 2 medium, 3 high |
| projectId | uuid \| null | |
| createdBy | user id | set server-side from the authenticated user |
| reportedBy | text \| null | read-only; who reported a task that came in through a create-only token (see **Reports**), otherwise null |
| assignees | user[] | 0, 1 or 2 users. Both people may be assigned to the same task. |
| tags | tag[] | |
| attachments | attachment[] | images |
| position | double | manual ordering within lists; new tasks go on top |
| createdAt / updatedAt | timestamptz | |

### Project
`id, name, color (one of: blue, purple, pink, red, orange, yellow, green, teal, gray), emoji (nullable text), position, githubRepos (string[], `owner/name`; `githubRepo` = first or null), createdAt`.
Projects are shared. Deleting a project sets its tasks' `projectId` to null.

### Tag
`id, name (unique, case-insensitive), color`. Created on the fly by name. Shared.

### Attachment
`id, taskId, filename, mimeType, size, width?, height?, url, createdAt`.
Files stored on disk under `apps/api/uploads/` (gitignored); `url` = `/api/attachments/:id/file`
(auth required, served with correct content-type and long cache headers).
Images only (png, jpeg, gif, webp, heic/heif, svg is NOT allowed). Max 20 MB per file.

### User (public shape)
`{ id, username, displayName, color }` — color is a UI accent (`blue` for user1, `orange` for user2).

## Views (what the UI shows)

"Me" = logged-in user, "Teammate" = the other user.

1. **My Tasks** — `list=now`, not done, assigned to me. Two segments:
   - *Made by me* (`createdBy = me`)
   - *From teammate* (`createdBy = teammate`)
   - plus an "All" segment showing both.
2. **Teammate's Tasks** — `list=now`, not done, assigned to teammate. Fully viewable and editable,
   either person can add to it (adding there pre-assigns the teammate).
3. **Later** — the shared "Future changes / things to look at" list (`list=later`). These are unplanned,
   so **Later tasks never have assignees** (enforced by the API):
   - Creating a task with `list: "later"` ignores `assignees` (no default "me" either).
   - Moving a task to Later (`PATCH list: "later"`) clears its assignees; an explicit `list: "later"` wins
     over assignees sent in the same request.
   - Assigning someone to a Later task (`assignees: [...]` non-empty, `addAssignees`, or handoff) plans it:
     the task moves to `now`.
4. **Unassigned** — `list=now`, no assignees (only shown if non-empty, or always as a small item — UI's call).
5. **Projects** — each project shows its tasks (all lists, grouped Now / Later).
6. **Completed** — done tasks, newest first.
7. Tag filter — tapping a tag shows tasks with that tag.

Creating a task inside a view pre-fills sensible context (assignee, list, project) but **nothing is
required** — an empty task is valid.

### Active project (site-wide)

Each user has one **active project** (`users.active_project_id`, `null` = All projects), chosen in a
single selector in the app menu. It is the only project control in the main UI:
- Every view (My Tasks and its segments, the teammate's list, Later, Unassigned, Completed, tags,
  search) and all sidebar counts are scoped to it via `projectId=` on `GET /api/tasks`,
  `GET /api/counts`, and `GET /api/tags`. "All projects" omits the filter.
- New tasks (typed, `+`, drop, paste, photo) get the active project; with "All projects" they get none.
- Only `PATCH /api/me { activeProjectId }` changes it (unknown project: 400; null = All). Deleting the
  project nulls it via the foreign key. Task POST/PATCH never change it, and the server never
  defaults `projectId` on task POST, so API clients stay explicit.
- A task's own project can still be changed in its detail panel (moving a task between projects).

"Pass on / hand off" = exclusive reassignment to the chosen recipient (default: my teammate).
All previous assignees are replaced with exactly `[to]`, including when `to` is `"me"`, or the
task was shared or unassigned.

## REST API

All JSON. Timestamps ISO 8601. Errors: `{ "error": string, "details"?: any }` with proper status codes.
Unknown body fields are ignored. Everything is camelCase.

### Meta
- `GET /api/health` → `{ ok: true }`
- `GET /api/agent` → **text/markdown** instructions for AI agents (no auth). See "Agent instructions".

### Auth
- `POST /api/auth/login` `{ username, password }` → `{ user }` + sets cookie. `username` accepts the username or the user's email, case-insensitively.
- `POST /api/auth/logout` → `{ ok: true }`
- `GET /api/me` → `{ user, teammate }` (current `user` also includes `activeProjectId: uuid | null`, `email: string | null`, `emailNotifications: boolean`, `emailPreferences: { assigned, completed, updates, achievements, afk, seasons }` (all booleans, default `true`), `githubLogin: string | null`, `birthday: "MM-DD" | null`; the teammate's email, GitHub login and birthday are never returned anywhere)
- `PATCH /api/me` `{ displayName?, password?, currentPassword?, activeProjectId?: uuid | null, email?: string | null, emailNotifications?: boolean, emailPreferences?: Partial<{ assigned, completed, updates, achievements, afk, seasons }>, githubLogin?: string | null, birthday?: string | null }` → `{ user }` (`emailPreferences` is merged into the stored preferences, unknown keys or non-booleans → 400; password change requires currentPassword; email is trimmed, `""`/`null` clears it, invalid → 400, used by the other user → 409; `githubLogin` accepts `name`, `@name` or a github.com profile URL, `""`/`null` unlinks, invalid → 400, linked to the other user → 409; `birthday` is `MM-DD` (a real calendar day, Feb 29 allowed), `""`/`null` clears it, otherwise 400)
- `GET /api/users` → `{ users: User[] }` (both users)
- `GET /api/tokens` → `{ tokens: [{ id, name, scope: "full" | "create", projectId: uuid | null, assigneeId: uuid | null, createdAt, lastUsedAt }] }` (mine only)
- `POST /api/tokens` `{ name?, scope?, projectId?, assignee? }` → `{ token: { id, name, scope, projectId, assigneeId, createdAt }, secret: "tdr_..." }` (secret shown once).
  `scope` defaults to `"full"`. `scope: "create"` requires `projectId` and returns a `tdc_...` secret; a `projectId` or `assignee` without it → 400.
  `assignee` (user identifier) is who the token's reports are assigned to by default.
- `DELETE /api/tokens/:id` → `{ ok: true }`

### Tasks
- `GET /api/tasks` query params (all optional, combinable):
  - `view` = `mine` | `mine_created` | `mine_from_teammate` | `teammate` | `later` | `unassigned` | `completed` | `all`
  - `assignee` = username | user id | `me` | `teammate`
  - `createdBy` = username | user id | `me` | `teammate`
  - `list` = `now` | `later`
  - `done` = `true` | `false` | `all` (default `false`, except `view=completed` → true)
  - `projectId`, `tag` (tag name or id), `q` (case-insensitive search in title + notes)
  - `limit` (default 200, max 1000)
  → `{ tasks: Task[] }` ordered by `position desc, createdAt desc` (completed: `doneAt desc`).
- `GET /api/tasks/:id` → `{ task }`
- `POST /api/tasks` — **JSON or multipart/form-data**:
  - JSON body (every field optional): `{ title, notes, list, dueDate, priority, projectId, done,
    assignees: string[], tags: string[] }`
  - `assignees` entries may be user ids, usernames, display names (case-insensitive), `"me"` or `"teammate"`.
  - `tags` entries are tag names (created if missing) or tag ids.
  - If `assignees` is omitted entirely → defaults to `[me]`. If `[]` → unassigned.
  - multipart: same fields as form fields (`assignees` / `tags` may be repeated fields or a JSON
    array string) plus one or more `files` parts (images) → creates the task with attachments in one request.
    To explicitly leave a multipart task unassigned, send `assignees=""` (for example,
    `formData.append('assignees', '')`) or `assignees="[]"`; both mean an empty array.
    Omitting the field entirely still defaults to `[me]`.
    Empty optional scalar fields (`list`, `priority`, `done`, `dueDate`, `projectId`) are ignored;
    empty `title` and `notes` remain empty strings. Literal `"null"` sets dueDate/projectId to null.
    UTF-8 attachment filenames are preserved.
    This powers drag-and-drop: drop images → one request → one task.
  → `201 { task }`
  - `externalId` with a full token or session → 400 (it only works with a create-only token; see **Reports**).
- `PATCH /api/tasks/:id` — any subset of the POST JSON fields. `assignees`/`tags` replace the full set.
  Also accepts `addAssignees`, `removeAssignees`, `addTags`, `removeTags` (same identifier rules),
  and `position`. Transitioning false→true sets `doneAt`; repeating `done: true` preserves it.
  Setting `done: false` clears `doneAt`. → `{ task }`
- `POST /api/tasks/:id/handoff` `{ to?: identifier }` (default: the other user) → `{ task }`.
  Replaces all assignees with exactly `[to]`.
- `DELETE /api/tasks/:id` → `{ ok: true }` (deletes attachments' files too)
- `POST /api/tasks/:id/attachments` multipart `files` → `{ task }`
- `DELETE /api/attachments/:id` → `{ ok: true }`
- `GET /api/attachments/:id/file` → the image bytes

### Reports (create-only tokens)

Another server (e.g. CustomsAI, passing on error reports from brokers) creates tasks with a create-only
token. Such a token can only call `POST /api/tasks`, always in the project it was created for; any other
request → 403. Deleting the project revokes its create-only tokens.

- Body: JSON only (anything else → 415), all fields optional: `{ title, notes, list, dueDate, priority,
  assignees, tags, externalId, reportedBy }`. `projectId` may be sent if it is the token's project (otherwise 403).
  Any other field, such as `done`, → 400. `title` is at most 500 characters and kept to one line.
- `externalId` (at most 200 characters): the sender's own report id. An id already received for that
  project creates nothing, also when the first task was edited, moved to another project or deleted, and
  with any create-only token of that project. Systems sharing a project should prefix their ids.
- `reportedBy` (at most 200 characters): stored as the task's `reportedBy`, defaulting to the token's name.
- `assignees` defaults to the token's `assignee`, or nobody if it has none (never the token's owner). An explicit
  `assignees` (including `[]`) wins. Assignees get the usual email, attributed to todoer.
- `tags` attaches existing tags; unknown names are skipped rather than created.
- → `201 { task: { id, webUrl? }, duplicate: false }`, or `200` with the original task's id and
  `duplicate: true` for a repeated `externalId`. The stored task is never returned.
- A report's `createdBy` is the token's owner, but it counts as nobody's own: it is left out of
  `mine_created` and `mine_from_teammate` (and their counts), and of the created/assigned-to-teammate
  stats and achievements. The task panel says "Reported by …" instead of "Created by …".

### Projects
- `GET /api/projects` → `{ projects: (Project & { openCount: number })[] }`
- `POST /api/projects` `{ name?, color?, emoji?, githubRepos? }` → `201 { project }` (name defaults to "New Project")
- `PATCH /api/projects/:id` `{ name?, color?, emoji?, position?, githubRepos? }` → `{ project }`
  (`githubRepos` = the project's GitHub repos, so a project split across repos (e.g. backend + frontend) lists
  them all. Each entry is `"owner/name"` or a github.com URL, normalized to `owner/name`; blank entries are dropped,
  case-insensitive duplicates collapse, order is kept; `[]`/`null` clears; any invalid entry → 400. Shown as links on
  the project page. Informational: AFK activity comes from whichever repos have the webhook, not from this field.
  Legacy: `githubRepo` (a single string) is still accepted and sets a one-repo list; responses also carry
  `githubRepo` = the first repo or `null`.)
- `DELETE /api/projects/:id` → `{ ok: true }`

### Tags
- `GET /api/tags` → `{ tags: (Tag & { count: number })[] }`
- `POST /api/tags` `{ name, color? }` → `201 { tag }` (returns existing tag if name exists, 200)
- `PATCH /api/tags/:id`, `DELETE /api/tags/:id`

### Counts (sidebar badges)
- `GET /api/counts?projectId=` (optional scope) → `{ mine, mineCreated, mineFromTeammate, teammate, later, unassigned, completed }`

### Good boy score
- `GET /api/score` → `{ me: Entry, teammate: Entry | null, leader: "me" | "teammate" | null, lead: number }`
  where `Entry = { user, score (0-100 integer), label, trend, doneThisWeek, overdue, afkPenaltyThisWeek, activity }`. Not scoped by project.
  `activity = { day, completed, commits, merges, active, atRisk, githubLinked }` is today's AFK check so far:
  tasks completed, commits pushed and PRs merged today; `atRisk` = open assigned Now tasks and no activity yet.
  `leader` is null when tied; `lead` is the integer point gap.
  The response also has `season: Season` (see **Seasons**):
  `Season = { id: "YYYY-MM", number, name: "November 2026", startsAt, endsAt, daysLeft, tally: { me, teammate, ties }, previous: SeasonResult | null }`,
  where `tally` counts finished seasons won by each side and `previous` is the season that ended last.
  `SeasonResult = { id, number, name, startsAt, endsAt, winner: "me" | "teammate" | null, me: Final, teammate: Final | null }`,
  `Final = { score, label, carriedOver }`: the score frozen when the season ended, and the score the person
  started the next season with after the reset (always 15).
- `GET /api/stats` → the Stats page data, from the caller's point of view, not scoped by project:
  ```
  { generatedAt, timezone, season: Season, seasons: SeasonResult[] (finished, newest first),
    history: [{ day, me, teammate }] (end-of-day scores, oldest first: today and up to 364 days back, from the first scored day),
    me: PersonStats, teammate: PersonStats | null,
    achievements: Achievement[] }                                     // see **Achievements**
  PersonStats = { user, score, label, open, overdue,
    best: { score, day } | null, worst: { score, day } | null,       // over `history`
    streak: { current, best },                                       // consecutive active days (AFK definition)
    bestDay: { day, completed } | null,                              // most assigned tasks completed in one day
    season: Totals & { daysLed },                                    // this season so far; daysLed counts finished days ended ahead
    allTime: Totals & { created, assignedToTeammate, medianHoursToDone },
    weekdays: [Mon..Sun completions], hours: [0..23 completions],    // all time, local time
    activity: [{ day, completed, commits, merges }] }                // the last 182 days, oldest first
  Totals = { completed, onTime, onTimeRate (0-1 | null), afkDays, afkPoints, commits, merges, activeDays }
  ```
  "Completed" means assigned Now tasks the person completed (the same tasks the score uses, empty ones
  excluded); `onTime` = completed by the deadline. Days and hours use `SCORE_TIMEZONE`.
- See the **Good boy score** section for how it is computed.

### Task JSON shape
```json
{
  "id": "uuid", "title": "", "notes": "", "done": false, "doneAt": null,
  "list": "now", "dueDate": null, "priority": 0, "projectId": null,
  "project": { "id": "...", "name": "...", "color": "blue", "emoji": null } | null,
  "createdBy": { "id": "...", "username": "maxim", "displayName": "Maxim", "color": "blue" },
  "reportedBy": null,
  "assignees": [User], "tags": [{ "id": "...", "name": "bug", "color": "red" }],
  "attachments": [{ "id": "...", "filename": "shot.png", "mimeType": "image/png", "size": 1234,
                    "width": 800, "height": 600, "url": "/api/attachments/<id>/file" }],
  "position": 1729000000000, "createdAt": "...", "updatedAt": "..."
}
```

## Agent instructions (`GET /api/agent`)

Plain markdown written for an LLM agent (e.g. Claude) that will call the API with `curl`. Must include:
- Include a task’s `webUrl` as a clickable link when reporting a task created or found. The field is omitted when `PUBLIC_WEB_URL` is unset; never infer the web URL from the API origin.
- What the app is, the two users, and that "me" means the token owner.
- How to authenticate (Bearer token, where to get one: Settings → Agent tokens in the web app).
- The base URL: use `PUBLIC_API_URL` when set (preferred direct production API base), otherwise
  derive from the request protocol and host, e.g. `http://localhost:4000`. Omit localhost hints
  when `PUBLIC_API_URL` is set. All examples use this chosen base.
- Every endpoint above with concise examples, emphasising the identifier shortcuts
  (`"me"`, `"teammate"`, usernames, display names, tag names).
- Ready-made recipes: "list everything", "list my tasks", "add a task", "assign this to my teammate"
  (`POST /api/tasks/:id/handoff` for exclusive reassignment; `PATCH` with `addAssignees` to share), "mark done", "delete", "move to Later",
  "find a task by text" (`q=`), "add tags".
- A note that destructive actions (delete) should be confirmed with the human first.
- A short natural-language request → endpoint mapping, including taking a task, sharing with both,
  Later, mine, mine_from_teammate, and search/confirm/delete. Explain that `q=` searches title + notes
  and should be used before creating duplicates. Present tasks concisely with title, assignees, tags, due date, and list.
The web app also exposes this at `http://localhost:3000/agent` (simple rewrite/redirect to the API).

## UX requirements (frontend)

- **Apple-style**: feel like Apple Reminders / Things on macOS & iOS. SF Pro system font stack,
  generous whitespace, vibrancy/blur sidebar, subtle hairline separators, rounded corners,
  round checkbox circles, spring-y micro-animations, light **and** dark mode (follow system).
- **Responsive & great on mobile**: sidebar on desktop; on phones a list-of-lists home screen
  (like Reminders iOS) or bottom tab bar, large titles, safe-area insets, 44pt touch targets,
  bottom sheets for task details, no hover-only affordances.
- **Friction-free capture**: an always-available "new task" input at the top/bottom of each list —
  with a 24px gap below it (plus the safe-area inset on mobile).
  Type and hit Enter, done. Inline quick syntax is a nice bonus (e.g. `#tag`, `@teammate`/`@me`,
  `!` priority, "later" toggle) but must never block plain text. Empty title allowed.
  Keyboard shortcut `N` (or Cmd/Ctrl+N where possible) to focus new task. Enter on a fresh empty
  input can still create an empty task only if the user explicitly wants (e.g. pressing the + button).
- **Drag & drop images**: dropping image file(s) anywhere on the window shows a full-window drop
  overlay; releasing creates a new task in the current view containing the image(s). Dropping onto
  an open task's detail attaches to that task. Pasting an image (Cmd/Ctrl+V) creates a task too;
  pasting inside an open task's detail (including its notes) attaches to that task.
  On mobile, a camera/photo button in the composer does the same.
- Task row: checkbox, title (clicking it opens the task, like the rest of the row), metadata line (assignee avatars, tags as pills,
  due date, project, image thumbnail count). Click → detail panel (right side on desktop, sheet on mobile)
  with all fields editable, assignee toggles for both users, "Pass to <Teammate>" button,
  move to Later/Now, tags editor (type to create), image gallery with a full-screen lightbox, delete. The lightbox scales images to fill the available viewport while preserving their aspect ratio, with pinch/wheel zoom, drag to pan, and visible close/navigation controls.
- Completing a task animates and it leaves the list after a short delay (with undo toast).
- Data freshness: revalidate on window focus and poll every ~10 s so the two users see each other's changes.
- Settings: change display name/password, email and email notifications (master switch plus per-type toggles), manage agent tokens (create with full access or create-only in one project, copy once, revoke),
  link to `/agent` instructions, logout.

## Email notifications

- Each user may set an email (Settings or `PATCH /api/me`). It doubles as a login identifier.
- Settings shows a master email switch and six per-type switches. The per-type switches save
  immediately and are disabled until an email is saved and the master switch is on. Turning off
  the master switch preserves the per-type settings.
- When one user creates, edits, completes/reopens, hands off, adds images to, or deletes a task that
  involves the other user (assigned to them before or after the change, or created by them), the
  change is queued for the other user, if they have an email and `emailNotifications` is on.
  Reordering alone is not reported. Own changes are not emailed except when taking a task from Later.
- Every Later-to-person assignment queues an email for the assignee, including manual self-assignment
  and automatic two-week reviews. Automatic reviews are attributed to todoer and explain that the
  task returned from Later for review. Existing email preferences and digest timing apply; manual
  assignments do not create duplicate events for the same recipient.
- Per-type preferences (`emailPreferences`, Settings → Email) sit under the `emailNotifications` master
  switch, which turns everything off. Each email type checks its own key: `assigned` (a task assigned
  to you, including Later reviews and self-claims from Later; creating the task or moving it to Now as
  part of that counts as the assignment), `completed` (completed/reopened, with the good boy score
  section), `updates` (every other task change), `achievements`, `afk`, `seasons`. Task digests keep
  only the change lines the recipient wants, both when queueing and again when sending (so a change of
  mind during the batching window applies); a batch with nothing left is dropped unsent.
- The API process batches a recipient's queued changes into one digest email once they have been
  quiet for 2 minutes (or 10 minutes after the first change), one block per task with each change
  listed once and a link to `/tasks/:id`. Sent via Resend (`RESEND_API_KEY`, `EMAIL_FROM`); disabled
  when either is unset. Failed sends are retried with the same idempotency key; undelivered changes
  are dropped after 2 days.

## Automatic Later review

Open Later tasks automatically move to Now after 14 days (336 hours) and are assigned exclusively to one of the two users, chosen independently at random each time. The timer starts at creation for tasks created in Later, or when a task moves back into Later; ordinary edits and repeated `list: "later"` patches do not reset it. Completed tasks are skipped. Resurfacing preserves future/current due dates and sets a fresh seven-day deadline when the date is missing or past, just like manual planning. A background worker checks at startup and every minute (up to 100 tasks per pass), including after downtime. Existing Later tasks use their creation date for their first review. The read-only `resurfacedAt` timestamp records the latest automatic return (null for tasks never automatically returned). It persists through edits and completion; the UI shows a purple boxed “From Later” label matching the Later icon outside Later. Earlier automatic returns cannot be identified retroactively. The task retains its project, content, tags, and attachments; either user can move it back to Later for another two weeks.

## Good boy score

A competition between the two users: each has a 0-100 rating of how well they handle the tasks
assigned to them, shown on My Tasks and on the teammate's tasks view and included in emails when a
task is completed. It is derived on the fly from the tasks (nothing stored), so reopening a task or
editing a due date is always reflected.

- **Scored tasks**: `list=now` tasks the user is assigned to (done or open). A task assigned to both
  people counts for both. Later tasks have no assignees and never count.
- **Deadline** of a task = the end of its due date; with no due date, the end of the day 7 days after it
  was created (in `SCORE_TIMEZONE`).
- **Grade** of one task: completed on time = 100; completed late = `max(30, 90 - 10 * lateDays)`;
  still open and overdue = `max(0, 60 - 10 * overdueDays)` (so completing an overdue task always
  improves the score). Open tasks that are not overdue are neutral.
- **Weight** = `1 + 0.5 * priority`; ×0.25 for a task completed within 10 minutes of being created;
  0 for a task with an empty title and notes.
- **Score** = running weighted average of the grades in chronological order, starting from a neutral
  50 that counts as 5 tasks and capped at a memory of 15 task-weights:
  `W = min(W + weight, 15); score += weight / W * (grade - score)`. Someone with no task events keeps
  exactly their score; the other person's workload never changes it.
- **Label** by score: 100 Perfect boy (the card turns gold), ≥90 Best boy ever, ≥75 Very good boy, ≥60 Good boy, ≥45 Doing okay,
  ≥30 Naughty, ≥1 Bad boy, otherwise (0, the floor) FIRED. Score cards use a white surface in light mode and a neutral dark surface in dark mode, with higher-contrast supporting text. The border, label, and score are colored by tier: Bad boy and FIRED red, Naughty coral, Doing okay amber, Good boy lime, Very good boy green, Best boy ever emerald. Perfect boy keeps its full gold card.
- `trend` = score now minus the score computed as of 7 days ago; `doneThisWeek` = tasks completed in the
  last 7 days; `overdue` = open assigned Now tasks past their deadline; `afkPenaltyThisWeek` = AFK points
  taken in the last 7 days.
- **AFK penalty**: at the end of every day (in `SCORE_TIMEZONE`), a user who had open tasks assigned in
  Now at the end of that day but had **no activity** during it loses **5 points**, every such day in a
  row. Activity = completing an assigned task, pushing commits to any branch of a connected GitHub repo,
  or merging a PR there (see **GitHub activity**). Days with nothing assigned never count. Penalties are stored in `afk_days`
  (one row per user per finished day, decided once, never retroactive; counting starts the day the
  feature shipped) and subtract directly from the running score at the moment the day ended (floored
  at 0); later good work recovers it as usual. Both users are emailed "AFK penalty applied" (the
  penalized user with a nudge, the other as news) with the current scores, if they have an email and
  notifications on. The API process checks every minute.
- **GitHub activity**: connected repos have a webhook (push + pull_request events, JSON, secret
  `GITHUB_WEBHOOK_SECRET`) to `POST /api/github/webhook` (public, authenticated by the
  `X-Hub-Signature-256` HMAC; 503 when the secret is unset, 401 on a bad signature). Pushes with at least
  one commit (any branch; branch deletions ignored) and merged PRs are stored in `github_events`
  (idempotent per `X-GitHub-Delivery`; bots ignored) with the authenticated sender's login and the
  delivery time. They count for whoever has that login linked (`users.github_login`, set in Settings,
  matched case-insensitively). Only events from repos attached to a project (`githubRepos`, matched
  case-insensitively) count, everywhere: AFK activity, stats, streaks and achievements. Events from other repos
  that send the webhook are still stored but ignored, and attaching or detaching a repo takes effect immediately
  (already decided AFK days and earned achievements stay as they are). Repos send events once the webhook is installed (`deploy/github-webhooks.sh`).
- **Seasons**: the competition runs in monthly seasons. Each season is a calendar month in
  `SCORE_TIMEZONE`, and the first one, Season 1, is November 2026 (it carries all earlier history).
  At midnight on the 1st (`SEASONS_START`, default `2026-12-01`, is the first reset) the season ends:
  - The result is **frozen** in `seasons`: each person's score at that moment (including the AFK penalty
    for the last day), and the winner (higher score; equal scores are a tie). Later edits to old tasks
    never change a finished season.
  - Then a **hard reset**: both scores are set to exactly **15** (`SCORE.resetScore`), whatever they
    were, and the running-average memory drops back to the 5-task prior, so both people start the new
    season level and its first tasks move the score noticeably. Like everything else, the reset is part
    of the derived score (it is replayed at every boundary). Before the first reset the neutral prior is 50.
  - `trend` never reaches back past the start of the current season, so the reset doesn't read as a drop.
  - Both users are emailed "Season results" (winner, final scores, overall tally, new starting scores)
    if they have an email and notifications on. The AFK worker decides seasons right after the day's
    penalties, every minute.
- **Emails**: a digest that contains a task completion ends with a "Good boy score" block: each
  person's score and label, the net change across the batch, and who leads. Edits and reopening alone
  carry no score block.

## Achievements

54 badges per person, shown on Stats. They are derived from the same data as the score and Stats
(assigned Now tasks, AFK days, GitHub events, frozen seasons; "completed" excludes empty tasks;
"active" = the AFK definition: a completion, a push with commits, or a merged PR), then **stored the
first time they are earned** (`achievements`: user, id, `unlocked_at` = the derived moment it was
earned), so reopening a task, editing a date or a season reset never takes one away. GitHub activity
counts wherever a task equivalent exists (it is merged into that badge rather than duplicated).

| id | Title | Earned when |
|---|---|---|
| `score-80` / `-90` / `-95` / `-100` | Good Boy / Very Good Boy / Elite Boy / Perfect Boy | the score reaches 80 / 90 / 95 / 100 (checked after every completion and AFK penalty, at the end of every day, and now) |
| `streak-7` / `-30` / `-100` | On a Roll / Unstoppable / Iron Will | 7 / 30 / 100 active days in a row; earned at the first activity of the last day |
| `first-bone` | First Bone | the first completed task or pushed commit |
| `century` / `half-grand` / `thousand-club` | Century / Half a Grand / Thousand Club | the 100th / 500th / 1,000th completed task |
| `zoomies` / `overdrive` | Zoomies / Overdrive | 10 / 20 tasks completed, or 25 / 50 commits pushed, in one day |
| `speedrun` | Speedrun | 25 tasks completed between 10 minutes and an hour after being created |
| `clockwork` / `swiss-watch` | Clockwork / Swiss Watch | 20 / 100 completions in a row, all on time (by the deadline) |
| `clean-slate` / `spotless-month` | Clean Slate / Spotless Month | 7 / 30 finished days in a row, each with a scored task open at some point that day and none overdue (none still open past its deadline at the end of the day, none completed late during it); earned at the end of the last day |
| `season-champion` / `dynasty` / `seasons-6` | Season Champion / Dynasty / Hat Trick of Hat Tricks | win a season / 3 consecutive seasons / 6 seasons |
| `comeback-kid` | Comeback Kid | win a season after ending one of its days 15+ points behind |
| `top-dog` | Top Dog | win a season while ahead at the end of every one of its days |
| `commit-champion` | Commit Champion | push more commits than the teammate during a finished season (at least one) |
| `delegator` | Delegator | 25 tasks you created assigned only to your teammate (the Stats `assignedToTeammate` count) |
| `dynamic-duo` | Dynamic Duo | a task assigned to both people is completed (both earn it) |
| `same-wavelength` | Same Wavelength | both people active on the same day, 30 days in a row (both earn it) |
| `tag-team` | Tag Team | both people push to the same repo on the same day (both earn it) |
| `commits-100` / `-500` / `-1000` / `-2500` / `-5000` | Centurion Coder / Keyboard Warrior / Commit Legend / Code Titan / Git Immortal | 100 / 500 / 1,000 / 2,500 / 5,000 commits pushed |
| `commit-machine` | Commit Machine | 100 commits pushed within 7 days (rolling) |
| `polyglot` | Polyglot | pushes to 4 different repos within 7 days (rolling) |
| `branch-explorer` | Branch Explorer | pushes to 5 different branches (repo + branch) |
| `shipper` / `release-train` | Shipper / Release Train | 10 / 50 merged pull requests |
| `redemption-arc` | Redemption Arc | reach 80 after having been under 45 |
| `night-owl` / `early-bird` | Night Owl / Early Bird | complete a task or push a commit between 00:00–04:59 / 05:00–06:59 |
| `weekend-warrior` | Weekend Warrior | 5 tasks completed on one Saturday + Sunday, or commits pushed on both days of one weekend |
| `back-from-later` | Back from Later | 10 completed tasks that had come back from Later (`tasks.left_later_at`, set when a task leaves Later) |

Days and hours use `SCORE_TIMEZONE`; GitHub times are delivery times.

**Hidden achievements**: some achievements (category `secret`) are hidden. Their rules live only in
`apps/api/src/lib/achievements.js` (`hidden: true`) and are deliberately not listed here. Until a
person earns one, the API sends them a placeholder (`id: "secret-N"`, `title`/`description`/`target`/
`progress` null) that only says whether and when their teammate earned it, plus its icon: the web app
shows "???" with the real badge art (locked like any locked badge), so people can guess. Hidden art is
served from `/achievements/s/<hash>.png` (sha256 of `todoer-secret:<id>`, first 16 hex) so the URL never
gives the secret away. Unlock emails describe a hidden achievement only to people who have it; others
read "A secret achievement" with its icon. Some of them use an optional private birthday
(`users.birthday`, `MM-DD`, `PATCH /api/me {birthday}`, set in Settings, never shown to the teammate).

- `GET /api/stats` → `achievements: [{ id, category ("score" | "streak" | "volume" | "punctuality" |
  "competition" | "team" | "code" | "fun" | "secret"), hidden, art (image path), title, description, target (number | null),
  me: State, teammate: State | null }]` in catalog order, `State = { unlocked, unlockedAt (ISO | null),
  progress: { current, target } | null }`. `progress` is null for yes/no achievements; `current` is capped
  at `target` (for score badges it is the best score so far). Building the response also records anything
  newly earned.
- The AFK worker (every minute) records new unlocks right after deciding seasons, then emails **both
  people** one "Achievement unlocked" message per batch (who earned what, each badge's pixel art as an
  inline image attachment from `apps/web/public/achievements/<id>.png`, link to Stats), if they have an
  email and notifications on. Unlocks that were already more than 3 days old when first recorded (the
  initial backfill) are stored as announced and never emailed. A failed send retries on the next tick.

## Web routes

The persistent App Router workspace shell uses client navigation and keeps composer state and SWR
cache across list/detail/settings navigation. Unknown paths use Next’s not-found page.

| Page | URL |
|---|---|
| Home (mobile lists; desktop My Tasks) | `/` |
| My Tasks (All / Made by me / From teammate) | `/my`, `/my?show=created`, `/my?show=from-teammate` |
| Person’s tasks | `/people/:username` (viewer canonicalizes to `/my`; unknown username is not found) |
| Shared lists | `/later`, `/unassigned`, `/completed` |
| Project | `/projects/:id` |
| Tag | `/tags/:name` (URL-encoded name) |
| Search all tasks | `/search?q=…` |
| Task | `/tasks/:id` |
| Stats (season standings, score history, records, achievements) | `/stats` |
| Settings | `/settings` |
| Login | `/login?next=<original path+query>` |

Task/settings overlays retain the originating list and close through browser Back. Direct task
links fall back to My Tasks if assigned to the viewer, otherwise the sole other assignee’s person
page, otherwise Later, then its project, then Unassigned. Direct settings fall back to My Tasks.
A missing task renders a full friendly state with a My Tasks link and stops fetching that id.
Sidebar/home entries are native anchors. Mobile Lists returns Back or pushes `/` for a deep link.
Login accepts only same-origin relative `next` paths (starting `/`, excluding `//`, backslashes,
control characters and `/login`); default `/`. No protected UI is shown before authentication.
Page titles reflect the private view in the browser only. OpenGraph/Twitter metadata stays generic.
Task details offer Copy link and mobile native Share with a copy fallback.

### Task presentation
- Task details groups due date, priority, project, tags, and the creation/delete footer in an “Extra options” disclosure, collapsed by default. Its arrow points right when collapsed and down when expanded. Images stay visible above the disclosure, and main task actions remain visible.
- Capture has no helper tagline or photo button; image paste and task-detail attachments remain available. Pasting an image into the composer while text is typed creates one task titled with that text (quick syntax applies) plus the image, rather than dropping the text.
- The visible task count sits beside the list title. Task details has a prominent heading.
- The detail panel uses “I ain’t doing all that rn” to move to Later, with “Send it back to Later” explanatory text and the two-week random review, and offers “Okay, let’s do this” to move back to Now and assign it to yourself.
- Priority uses named None/Low/Medium/High choices, prominent coloured labels above the title in rows and task details, and orange/red row accents for medium/high priority. Project names and tags remain below the title. Existing sorting and scoring semantics remain unchanged.

### Completion rewards
- Tasks have a visible Done button in their row and a “Nailed it. Mark as done” action in details, alongside the existing checkbox, Space shortcut, and swipe gesture. Completed details offer Reopen.
- Completing a task crosses out its title, shows a blue tick and a “Nailed it!” stamp that stays for 2.5 seconds before the row leaves the list, without colouring the row green. After a successful save, a celebratory toast offers Undo alongside a screen-wide shower of 200 confetti pieces lasting up to 3.5 seconds. The confetti layer never intercepts clicks. Reduced-motion preferences disable animation and confetti.

Completing an open task with `PATCH /api/tasks/:id {done:true}` also returns `scoreChange: {before, after, delta}` for the authenticated user's Good boy rating. The comparison holds all other tasks and the scoring time constant, isolating this task edit's contribution; it is not a fixed points award. Zero and negative deltas are valid. Already-completed tasks, reopening, and unrelated edits omit this field. Completing a teammate-only or Later task does not raise your own rating.

Completion celebrations say “Who’s a good boy?” and display the server-reported rating delta and before/after scores. Zero reads “Goodboy rating unchanged”; a negative value keeps its minus sign. If a server omits the optional delta, completion and Undo still work without a rating badge.

Open Now tasks show a deadline warning above the title in rows and details when due within three calendar days (browser-local dates). Two or three days away: “Future you is watching.” Tomorrow: “Don’t make us say bad boy.” Today: “Good boys don’t leave it till tomorrow.” Overdue: the number of days late and “Who’s being a bad boy?” Warnings use amber for approaching/today and red for overdue, update at local midnight, and are absent for completed, undated, distant, or Later tasks. These are visual reminders; scoring and sort order are unchanged.

Stats includes a responsive Achievements collection grouped by category, with per-person earned counts and a person switch, muted locked art, earned dates, counted progress, and keyboard-accessible tooltips in both themes.

### Stats chart inspection
- Activity days, weekday bars, hour bars and score history show exact values in styled tooltips on hover, focus or tap. Outside taps and Escape dismiss them without blocking controls.
- Heatmaps and bar charts each have one tab stop; arrow keys move between values (heatmap left/right moves a week, up/down a day), with Home/End for the first/last value. Score history has one focus target, left/right day navigation and Home/End; its guide selects the nearest day and shows both available users’ scores. Hour ranges use the Stats timezone. Tooltips fit the viewport in both themes and have no motion.
