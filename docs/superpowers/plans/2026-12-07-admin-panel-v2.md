# Nanofluxer `/admin` Panel v2 & `v0.2.0` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade Nanofluxer to `v0.2.0` with a complete, self-contained, single-binary `/admin` v2 web console covering System & Hot Backup, Users, Guilds, Invites, Live Voice, Messages, Bans, Audit Logs, Reports (`0002_admin_reports.sql`), and System DM.

**Architecture:** All `/admin` assets (`src/admin/web/index.html`, `src/admin/web/admin.ts`) remain embedded via `with { type: 'text' }` and transpiled once at runtime via `Bun.Transpiler` (zero external CDN/npm UI dependencies). `AdminController` receives the existing core services (`AuthService`, `OidcService`, `LiveKitService`, `GuildService`, `AttachmentService`, `EphemeralStore`, `EventBus`) via `src/app.ts` and adds `0002_admin_reports.sql` for `reports`.

**Tech Stack:** Bun `1.4.4+` (`bun:sqlite`, `Bun.Transpiler`, `Bun.password`, `bun build --compile`), Hono, Zod, Vanilla TypeScript + CSS Design System.

**Spec:** [2026-12-07-admin-panel-v2-design.md](file:///c:/Users/ersan/flight/docs/superpowers/specs/2026-12-07-admin-panel-v2-design.md)

---

## Global Constraints

- **Project & SemVer:** Package/binary name `nanofluxer`, bumped to version `0.2.0` (`package.json`, `Config.ts`, `CliCommands.ts`, `deploy/install.sh`, `packaging/*`).
- **License:** AGPLv3 (`SPDX-License-Identifier: AGPL-3.0-or-later` on all new `.ts`/`.sql` files).
- **Single-Binary Compatibility:** Zero Node-only packages or external UI CDN dependencies. Embed assets with `with { type: 'text' }`.
- **Auth & `--cli-only` Guard:** When `admin.webEnabled === false`, `GET /admin` and `/admin/api/*` MUST return `404`. When enabled, all `/admin/api/*` routes MUST enforce `requireInstanceAdmin` (`401`/`403`).
- **SQLite Safety:** Multi-statement mutations use `db.writeTransaction(...)`. Forward-only migration `0002_admin_reports.sql`.

## Review Focus

1. **User deletion FK safety:** Deleting a user who owns a guild MUST return `409 Conflict` rather than throwing a 500 SQLite FK error, and self-deletion/self-disable/self-demote MUST be rejected (`400`).
2. **Duplicate open report prevention:** `POST /v1/reports` MUST return `404` for non-existent targets and `409` if the same user already has an `open` report for the same target.
3. **XSS safety in `/admin` DOM:** Every user-controlled field (username, email, guild name, message content, report reason, audit reason) MUST be escaped via `escapeHtml` before `innerHTML` interpolation.
4. **Hot backup cleanup:** `GET /admin/api/backup` MUST create a valid SQLite backup via `VACUUM INTO`, stream it, and remove the temporary file afterward.
5. **CLI-only guard:** `admin.webEnabled === false` MUST still return `404` for all new `/admin/api/*` endpoints.

---

### Task 1: `v0.2.0` Version Bump, `0002_admin_reports.sql` Migration & `POST /reports`

**Files:**
- Modify: `package.json`, `src/config/Config.ts`, `src/admin/CliCommands.ts`, `deploy/install.sh`, `packaging/winget/nanofluxer.yaml`, `packaging/chocolatey/nanofluxer.nuspec`
- Create: `src/db/migrations/0002_admin_reports.sql`
- Modify: `src/db/Database.ts`, `src/app.ts`
- Modify: `tests/core/Config.test.ts`, `tests/admin/CliAndAdminWeb.test.ts`, `tests/db/Database.test.ts`

**Interfaces:**
- Produces: `reports` SQLite table (`0002_admin_reports.sql`), `POST /reports` & `POST /v1/reports`, version `0.2.0`.

- [ ] **Step 1: Write failing tests** for `0.2.0` version, `reports` table in `Database.test.ts`, and `POST /v1/reports` (`201`, `404` missing target, `409` duplicate open report).
- [ ] **Step 2: Run tests to verify failure** (`bun test tests/core/Config.test.ts tests/db/Database.test.ts tests/admin/CliAndAdminWeb.test.ts`).
- [ ] **Step 3: Implement** `0.2.0` bump, `0002_admin_reports.sql`, `Database.ts` migration registration, and `POST /reports` + `POST /v1/reports` in `src/app.ts` (or dedicated helper).
- [ ] **Step 4: Run tests to verify pass and commit** (`feat: bump version to 0.2.0 and add reports migration + endpoint`).

---

### Task 2: `/admin/api/*` Part 1 — System, Hot Backup, Users, Guilds & Invites

**Files:**
- Modify: `src/admin/AdminController.ts`, `src/app.ts`
- Create: `tests/admin/AdminPanelV2Api.test.ts`

**Interfaces:**
- Consumes: `AppConfig`, `AppDatabase`, `AuthService`, `OidcService`, `GuildService`, `EphemeralStore`, `EventBus`, `SnowflakeGenerator`.
- Produces:
  - `GET /admin/api/status`, `POST /admin/api/setup-token`, `POST /admin/api/oidc/test`, `POST /admin/api/email/test`, `GET /admin/api/backup`
  - `GET /admin/api/users`, `POST /admin/api/users`, `GET /admin/api/users/:id`, `PATCH /admin/api/users/:id`, `DELETE /admin/api/users/:id/sessions/:session_id`, `DELETE /admin/api/users/:id`
  - `GET /admin/api/guilds`, `GET /admin/api/guilds/:id`, `DELETE /admin/api/guilds/:id`
  - `GET /admin/api/invites`, `POST /admin/api/invites`, `DELETE /admin/api/invites/:code`

- [ ] **Step 1: Write failing tests** in `tests/admin/AdminPanelV2Api.test.ts` for system/backup/OIDC/email test, user create/detail/session revoke/password reset/409 guild-owner delete, guild detail, and invite CRUD.
- [ ] **Step 2: Run test to verify failure** (`bun test tests/admin/AdminPanelV2Api.test.ts`).
- [ ] **Step 3: Implement** endpoints in `src/admin/AdminController.ts` and wire dependencies in `src/app.ts`.
- [ ] **Step 4: Run tests to verify pass and commit** (`feat(admin): add system, backup, user detail, guild detail, and invite admin APIs`).

---

### Task 3: `/admin/api/*` Part 2 — Live Voice, Messages, Bans, Reports & System DM

**Files:**
- Modify: `src/admin/AdminController.ts`, `src/app.ts`
- Modify: `tests/admin/AdminPanelV2Api.test.ts`

**Interfaces:**
- Consumes: `LiveKitService`, `AttachmentService`, `EphemeralStore`, `EventBus`, `SearchService` (or sanitized FTS5 query).
- Produces:
  - `GET /admin/api/voice`, `DELETE /admin/api/voice/users/:user_id`
  - `GET /admin/api/messages`, `DELETE /admin/api/messages/:id`
  - `GET /admin/api/bans`, `DELETE /admin/api/bans/:guild_id/:user_id`
  - `GET /admin/api/reports`, `PATCH /admin/api/reports/:id`
  - `POST /admin/api/system-dm`

- [ ] **Step 1: Write failing tests** in `tests/admin/AdminPanelV2Api.test.ts` for live voice list/kick, FTS5 message search & delete, bans list/unban, reports list/resolve/dismiss, and `system-dm` single/broadcast `MESSAGE_CREATE` emission.
- [ ] **Step 2: Run test to verify failure** (`bun test tests/admin/AdminPanelV2Api.test.ts`).
- [ ] **Step 3: Implement** remaining endpoints in `src/admin/AdminController.ts` and wire `liveKitService` + `attachmentService` in `src/app.ts`.
- [ ] **Step 4: Run tests to verify pass and commit** (`feat(admin): add live voice, message search, bans, reports, and system DM APIs`).

---

### Task 4: `/admin` v2 Web Console UI (`impeccable` Operate Design) & Full Verification

**Files:**
- Modify: `src/admin/web/index.html`, `src/admin/web/admin.ts`
- Modify: `tests/admin/CliAndAdminWeb.test.ts`

**Interfaces:**
- Consumes: All `/admin/api/*` endpoints from Tasks 2–3 and `/.well-known/fluxer`.
- Produces: Complete self-contained `/admin` v2 console (9 modules, left sidebar rail, slide-over detail drawers, inline confirmations, responsive mobile drawer, inline SVG icons).

- [ ] **Step 1: Implement `src/admin/web/index.html` and `src/admin/web/admin.ts`** following `impeccable` Operate craft rules (contrast, tabular numerals, custom scrollbars/focus rings, inline SVG icons, escaped DOM rendering).
- [ ] **Step 2: Run `impeccable` mechanical detector** (`node C:/Users/ersan/.gemini/config/skills/impeccable/scripts/detect.mjs --json src/admin/web/index.html src/admin/web/admin.ts`) and fix any findings.
- [ ] **Step 3: Update/add SPA checks** in `tests/admin/CliAndAdminWeb.test.ts`, run `bun x tsc --noEmit`, `bun test`, and `bun build --compile src/index.ts --outfile dist/nanofluxer` (`--version` -> `0.2.0`).
- [ ] **Step 4: Commit** (`feat(admin): redesign /admin web console v2 with all 9 operational modules`).
