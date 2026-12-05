// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference lib="dom" />

export {};

const TOKEN_KEY = 'nanofluxer_admin_token';

interface StatusResponse {
  version: string;
  uptime_seconds: number;
  counts: { users: number; guilds: number; channels: number; messages: number };
  server: { host: string; port: number; publicUrl: string; webEnabled: boolean };
  registration: { mode: string; requireEmailVerification: boolean };
  email: { driver: string; from: string };
  oidc: { enabled: boolean; providerName: string; issuerUrl: string };
  voice: { enabled: boolean; livekitUrl: string; tcpPort: number; udpPort: number };
}

interface AdminUserItem {
  id: string;
  username: string;
  discriminator: string;
  email: string | null;
  is_instance_admin: boolean;
  disabled: boolean;
}

interface AdminGuildItem {
  id: string;
  name: string;
  owner_id: string;
  member_count: number;
}

interface AdminAuditLogItem {
  id: string;
  guild_id: string;
  action_type: number;
  user_id: string | null;
  target_id: string | null;
  reason?: string;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function getToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY);
}

function setToken(token: string | null): void {
  if (token) {
    sessionStorage.setItem(TOKEN_KEY, token);
  } else {
    sessionStorage.removeItem(TOKEN_KEY);
  }
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = (errBody as { message?: string }).message ?? `HTTP ${res.status}`;
    throw new Error(msg);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function setDashboardError(message: string | null): void {
  byId('dashboard-error').textContent = message ?? '';
}

function showView(authenticated: boolean): void {
  byId('login-view').classList.toggle('hidden', authenticated);
  byId('dashboard-view').classList.toggle('hidden', !authenticated);
  byId('logout-btn').classList.toggle('hidden', !authenticated);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadOverview(): Promise<void> {
  const status = await apiFetch<StatusResponse>('/admin/api/status');
  byId('version-badge').textContent = `v${status.version}`;
  byId('status-stats').innerHTML = [
    ['Users', String(status.counts.users)],
    ['Guilds', String(status.counts.guilds)],
    ['Channels', String(status.counts.channels)],
    ['Messages', String(status.counts.messages)],
    ['Uptime', `${status.uptime_seconds}s`],
  ]
    .map(
      ([label, value]) =>
        `<div class="stat"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(value)}</div></div>`,
    )
    .join('');
  byId('status-details').textContent = JSON.stringify(status, null, 2);
}

async function loadUsers(): Promise<void> {
  const data = await apiFetch<{ users: AdminUserItem[] }>('/admin/api/users');
  const tbody = byId('users-tbody');
  tbody.innerHTML = data.users
    .map(
      (u) => `
      <tr>
        <td>${escapeHtml(u.username)}#${escapeHtml(u.discriminator)}</td>
        <td>${escapeHtml(u.email ?? '-')}</td>
        <td>${u.is_instance_admin ? '<span class="badge ok">Admin</span>' : '<span class="badge">User</span>'}</td>
        <td>${u.disabled ? 'Disabled' : 'Active'}</td>
        <td>
          <button type="button" class="secondary" data-toggle-admin="${escapeHtml(u.id)}" data-next="${String(!u.is_instance_admin)}">
            ${u.is_instance_admin ? 'Demote' : 'Promote'}
          </button>
          <button type="button" class="danger" data-toggle-disable="${escapeHtml(u.id)}" data-next="${String(!u.disabled)}">
            ${u.disabled ? 'Enable' : 'Disable'}
          </button>
        </td>
      </tr>`,
    )
    .join('');

  tbody.querySelectorAll<HTMLButtonElement>('[data-toggle-admin]').forEach((btn) => {
    btn.onclick = async () => {
      setDashboardError(null);
      try {
        await apiFetch(`/admin/api/users/${btn.dataset.toggleAdmin}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_instance_admin: btn.dataset.next === 'true' }),
        });
        await loadUsers();
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to update user role');
      }
    };
  });

  tbody.querySelectorAll<HTMLButtonElement>('[data-toggle-disable]').forEach((btn) => {
    btn.onclick = async () => {
      setDashboardError(null);
      try {
        await apiFetch(`/admin/api/users/${btn.dataset.toggleDisable}`, {
          method: 'PATCH',
          body: JSON.stringify({ disabled: btn.dataset.next === 'true' }),
        });
        await loadUsers();
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to update user status');
      }
    };
  });
}

async function loadGuilds(): Promise<void> {
  const data = await apiFetch<{ guilds: AdminGuildItem[] }>('/admin/api/guilds');
  const tbody = byId('guilds-tbody');
  tbody.innerHTML = data.guilds
    .map(
      (g) => `
      <tr>
        <td>${escapeHtml(g.name)}</td>
        <td><code>${escapeHtml(g.id)}</code></td>
        <td>${g.member_count}</td>
        <td><button type="button" class="danger" data-delete-guild="${escapeHtml(g.id)}">Delete</button></td>
      </tr>`,
    )
    .join('');

  tbody.querySelectorAll<HTMLButtonElement>('[data-delete-guild]').forEach((btn) => {
    btn.onclick = async () => {
      setDashboardError(null);
      try {
        await apiFetch(`/admin/api/guilds/${btn.dataset.deleteGuild}`, { method: 'DELETE' });
        await loadGuilds();
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to delete guild');
      }
    };
  });
}

async function loadAuditLogs(): Promise<void> {
  const data = await apiFetch<{ audit_log_entries: AdminAuditLogItem[] }>('/admin/api/audit-logs');
  const tbody = byId('audit-tbody');
  tbody.innerHTML = data.audit_log_entries
    .map(
      (entry) => `
      <tr>
        <td><code>${escapeHtml(entry.id)}</code></td>
        <td><code>${escapeHtml(entry.guild_id)}</code></td>
        <td>${entry.action_type}</td>
        <td>${escapeHtml(entry.user_id ?? '-')}</td>
        <td>${escapeHtml(entry.target_id ?? '-')}</td>
        <td>${escapeHtml(entry.reason ?? '')}</td>
      </tr>`,
    )
    .join('');
}

async function activateTab(tab: string): Promise<void> {
  setDashboardError(null);
  for (const name of ['overview', 'users', 'guilds', 'audit']) {
    byId(`tab-${name}`).classList.toggle('hidden', name !== tab);
  }
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.classList.toggle('secondary', btn.dataset.tab !== tab);
  });
  try {
    if (tab === 'overview') await loadOverview();
    if (tab === 'users') await loadUsers();
    if (tab === 'guilds') await loadGuilds();
    if (tab === 'audit') await loadAuditLogs();
  } catch (err) {
    setDashboardError(err instanceof Error ? err.message : 'Failed to load tab');
  }
}

async function bootstrap(): Promise<void> {
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      void activateTab(btn.dataset.tab ?? 'overview');
    };
  });

  byId<HTMLButtonElement>('logout-btn').onclick = () => {
    setToken(null);
    showView(false);
  };

  const errorEl = byId('login-error');

  // Handle OIDC SSO callback on /admin?code=...&state=...
  const params = new URLSearchParams(window.location.search);
  const ssoCode = params.get('code');
  const ssoState = params.get('state');
  const clientBinding = sessionStorage.getItem('nf_admin_sso_binding');
  if (ssoCode && ssoState && clientBinding) {
    sessionStorage.removeItem('nf_admin_sso_binding');
    window.history.replaceState({}, '', '/admin');
    try {
      const res = await fetch('/v1/auth/sso/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: ssoCode,
          state: ssoState,
          client_binding: clientBinding,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(err.message ?? `SSO login failed (${res.status})`);
      }
      const data = (await res.json()) as { token: string };
      setToken(data.token);
      await loadOverview();
      showView(true);
      return;
    } catch (err) {
      setToken(null);
      errorEl.textContent = err instanceof Error ? err.message : 'SSO login failed';
    }
  }

  try {
    const wellKnownRes = await fetch('/.well-known/fluxer');
    if (wellKnownRes.ok) {
      const wellKnown = (await wellKnownRes.json()) as {
        registration_mode?: string;
        sso?: { enabled?: boolean; enforced?: boolean; display_name?: string | null };
      };
      const ssoEnabled = Boolean(wellKnown.sso?.enabled);
      const ssoOnly = wellKnown.registration_mode === 'sso_only' || Boolean(wellKnown.sso?.enforced);
      if (ssoEnabled || ssoOnly) {
        const ssoSection = byId('sso-login-section');
        const ssoBtn = byId<HTMLButtonElement>('sso-login-btn');
        const ssoHint = byId('sso-hint');
        ssoSection.classList.remove('hidden');
        if (wellKnown.sso?.display_name) {
          ssoBtn.textContent = `Sign in with ${wellKnown.sso.display_name}`;
        }
        if (ssoOnly) {
          byId('login-form').classList.add('hidden');
          ssoHint.textContent = 'Local password sign-in is disabled (sso_only).';
        }
        ssoBtn.onclick = async () => {
          errorEl.textContent = '';
          try {
            const startRes = await fetch('/v1/auth/sso/start', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                redirect_uri: `${window.location.origin}/admin`,
              }),
            });
            if (!startRes.ok) {
              const err = (await startRes.json().catch(() => ({}))) as { message?: string };
              throw new Error(err.message ?? `SSO start failed (${startRes.status})`);
            }
            const startData = (await startRes.json()) as {
              authorization_url: string;
              client_binding: string;
            };
            sessionStorage.setItem('nf_admin_sso_binding', startData.client_binding);
            window.location.href = startData.authorization_url;
          } catch (err) {
            errorEl.textContent = err instanceof Error ? err.message : 'SSO start failed';
          }
        };
      }
    }
  } catch {
    // Ignore discovery failure; password login remains available
  }

  byId<HTMLFormElement>('login-form').onsubmit = async (event) => {
    event.preventDefault();
    errorEl.textContent = '';
    const login = byId<HTMLInputElement>('login-email').value.trim();
    const password = byId<HTMLInputElement>('login-password').value;
    try {
      const res = await fetch('/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login, password }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(err.message ?? `Login failed (${res.status})`);
      }
      const data = (await res.json()) as { token: string };
      setToken(data.token);
      await loadOverview();
      showView(true);
    } catch (err) {
      setToken(null);
      errorEl.textContent = err instanceof Error ? err.message : 'Login failed';
    }
  };

  if (getToken()) {
    try {
      await loadOverview();
      showView(true);
      return;
    } catch {
      setToken(null);
    }
  }
  showView(false);
}

void bootstrap();
