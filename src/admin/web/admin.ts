// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference lib="dom" />

export {};

const TOKEN_KEY = 'nanofluxer_admin_token';
const SSO_BINDING_KEY = 'nf_admin_sso_binding';

type NavTab =
  | 'overview'
  | 'system-dm'
  | 'settings'
  | 'users'
  | 'guilds'
  | 'invites'
  | 'applications'
  | 'reports'
  | 'messages'
  | 'voice'
  | 'bans'
  | 'audit';

const TAB_TITLES: Record<NavTab, string> = {
  overview: 'Overview',
  'system-dm': 'System DM',
  settings: 'Instance Settings',
  users: 'Users',
  guilds: 'Guilds',
  invites: 'Invites',
  applications: 'OAuth2 Applications',
  reports: 'Reports',
  messages: 'Messages',
  voice: 'Live Voice',
  bans: 'Bans',
  audit: 'Audit Logs',
};

interface StatusResponse {
  version: string;
  uptime_seconds: number;
  server: { host: string; port: number; publicUrl: string; webEnabled: boolean };
  registration: { mode: string; requireEmailVerification: boolean };
  email: { driver: string; from: string };
  oidc: { enabled: boolean; providerName: string; issuerUrl: string };
  voice: { enabled: boolean; livekitUrl: string; tcpPort: number; udpPort: number };
  media: {
    dataDir: string;
    maxFileSizeBytes: number;
    signedReadUrls: boolean;
    readUrlTtlSeconds: number;
    uploadUrlTtlSeconds: number;
    publicCaddyServe: boolean;
  };
  push: { enabled: boolean };
  counts: {
    users: number;
    guilds: number;
    channels: number;
    messages: number;
    active_sessions: number;
    open_reports: number;
    active_voice_users: number;
    applications?: number;
    active_stages?: number;
    webhooks?: number;
  };
}

interface AdminUserItem {
  id: string;
  username: string;
  discriminator: string;
  global_name: string | null;
  email: string | null;
  email_verified: boolean;
  is_instance_admin: boolean;
  is_bot: boolean;
  disabled: boolean;
  created_at: string;
}

interface AdminUserDetailResponse {
  user: AdminUserItem;
  mfa?: { totp_enabled: boolean; webauthn_count: number };
  oidc_links: Array<{ id: string; issuer: string; subject: string; email: string | null; created_at: string }>;
  sessions: Array<{
    id: string;
    user_agent: string | null;
    ip_address: string | null;
    expires_at: string | null;
    created_at: string;
    last_used_at: string | null;
  }>;
  guilds: Array<{ id: string; name: string; owner_id: string; nick: string | null; joined_at: string }>;
  mobile_devices?: Array<{
    id: string;
    platform: string;
    app_id: string | null;
    provider_environment: string;
    user_agent: string | null;
    created_at: string;
  }>;
  favorites_summary?: {
    count: number;
    stored_count: number;
    total_bytes: number;
  };
}

interface AdminGuildItem {
  id: string;
  name: string;
  owner_id: string;
  created_at: string;
  member_count: number;
  channel_count: number;
}

interface AdminGuildDetailResponse {
  guild: { id: string; name: string; owner_id: string; created_at: string };
  channels: Array<{ id: string; type: number; name: string; position: number; nsfw: number }>;
  roles: Array<{ id: string; name: string; color: number; permissions: string; position: number }>;
  members: Array<{
    user_id: string;
    username: string;
    discriminator: string;
    global_name: string | null;
    nick: string | null;
    joined_at: string;
  }>;
  invites: Array<{ code: string; uses: number; max_uses: number; expires_at: string | null }>;
  bans: Array<{ user_id: string; username: string; reason: string | null; created_at: string }>;
  webhooks?: Array<{
    id: string;
    channel_id: string;
    channel_name: string | null;
    creator_id: string | null;
    creator_username: string | null;
    name: string;
    type: number;
    created_at: string;
  }>;
  message_count: number;
  discovery_listed?: boolean;
  vanity_code?: string | null;
}

interface AdminInviteItem {
  code: string;
  type: number;
  guild_id: string | null;
  guild_name: string | null;
  channel_id: string;
  inviter_id: string | null;
  inviter_username: string | null;
  max_uses: number;
  uses: number;
  max_age: number;
  expires_at: string | null;
  created_at: string;
}

interface AdminReportItem {
  id: string;
  reporter_id: string;
  reporter_username: string | null;
  target_type: string;
  target_id: string;
  guild_id: string | null;
  channel_id: string | null;
  reason: string;
  status: 'open' | 'resolved' | 'dismissed';
  resolved_by: string | null;
  resolved_by_username: string | null;
  resolution_note: string | null;
  created_at: string;
  resolved_at: string | null;
  submission?: {
    revision_hash: string;
    steps: Array<Record<string, unknown>>;
  } | null;
}

interface AdminStageInstanceItem {
  id: string;
  guild_id: string;
  guild_name: string | null;
  channel_id: string;
  channel_name: string | null;
  topic: string;
  privacy_level: number;
  discoverable_disabled: boolean;
  created_at: string;
}

interface AdminApplicationItem {
  id: string;
  name: string;
  description: string | null;
  owner_id: string;
  owner_username: string | null;
  bot_user_id: string | null;
  bot_username: string | null;
  flags: number;
  intents: number;
  has_client_secret: boolean;
  redirect_uris: string[];
  active_token_count: number;
  authorization_count: number;
  created_at: string;
}

interface AdminMessageItem {
  id: string;
  channel_id: string;
  guild_id: string | null;
  author_id: string;
  type: number;
  content: string;
  pinned: number;
  created_at: string;
  edited_timestamp: string | null;
  author_username: string | null;
  channel_name: string | null;
  guild_name: string | null;
}

interface AdminVoiceStateItem {
  user_id: string;
  username: string | null;
  guild_id: string | null;
  guild_name: string | null;
  channel_id: string;
  channel_name: string | null;
  dm_call: boolean;
  session_id: string;
  deaf: boolean;
  mute: boolean;
  self_deaf: boolean;
  self_mute: boolean;
  self_stream: boolean;
  self_video: boolean;
  suppress: boolean;
  updated_at: string;
}

interface AdminBanItem {
  guild_id: string;
  guild_name: string | null;
  user_id: string;
  username: string | null;
  reason: string | null;
  banned_by: string | null;
  banned_by_username: string | null;
  created_at: string;
}

interface AdminAuditLogItem {
  id: string;
  guild_id: string;
  action_type: number;
  user_id: string | null;
  actor_type: string;
  target_id: string | null;
  target_type: string | null;
  reason?: string;
  created_at: string;
}

let activeTab: NavTab = 'overview';
const latestReportsById = new Map<string, AdminReportItem>();

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function showToast(message: string, tone: 'ok' | 'danger' | 'neutral' = 'ok'): void {
  const container = byId('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${tone}`;
  const textSpan = document.createElement('span');
  textSpan.textContent = message;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'ghost sm';
  closeBtn.textContent = 'Close';
  closeBtn.onclick = () => toast.remove();
  toast.append(textSpan, closeBtn);
  container.appendChild(toast);
  window.setTimeout(() => {
    toast.remove();
  }, 4500);
}

function setDashboardError(message: string | null): void {
  const banner = byId('dashboard-error');
  const text = byId('dashboard-error-text');
  if (message) {
    text.textContent = message;
    banner.classList.remove('hidden');
  } else {
    text.textContent = '';
    banner.classList.add('hidden');
  }
}

function setLoginError(message: string | null): void {
  const el = byId('login-error');
  if (message) {
    el.textContent = message;
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
}

function showView(authenticated: boolean): void {
  byId('login-view').classList.toggle('hidden', authenticated);
  byId('dashboard-view').classList.toggle('hidden', !authenticated);
  byId('logout-btn').classList.toggle('hidden', !authenticated);
}

function closeMobileSidebar(): void {
  byId('sidebar').classList.remove('open');
  byId('sidebar-backdrop').classList.add('hidden');
}

function openMobileSidebar(): void {
  byId('sidebar').classList.add('open');
  byId('sidebar-backdrop').classList.remove('hidden');
}

function openDrawer(title: string, htmlContent: string): void {
  byId('drawer-title').textContent = title;
  byId('drawer-body').innerHTML = htmlContent;
  byId('drawer-backdrop').classList.remove('hidden');
  byId('detail-drawer').classList.remove('hidden');
}

function closeDrawer(): void {
  byId('detail-drawer').classList.add('hidden');
  byId('drawer-backdrop').classList.add('hidden');
  byId('drawer-body').innerHTML = '';
}

function attachInlineConfirm(
  container: ParentNode,
  triggerSelector: string,
  confirmLabel: string,
  onConfirm: (trigger: HTMLButtonElement) => Promise<void>,
): void {
  container.querySelectorAll<HTMLButtonElement>(triggerSelector).forEach((btn) => {
    btn.onclick = () => {
      const parent = btn.parentElement;
      if (!parent) return;
      if (parent.querySelector('.inline-confirm')) return;

      btn.classList.add('hidden');
      const wrap = document.createElement('span');
      wrap.className = 'inline-confirm';

      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'danger-solid sm';
      confirmBtn.textContent = confirmLabel;

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'ghost sm';
      cancelBtn.textContent = 'Cancel';

      cancelBtn.onclick = () => {
        wrap.remove();
        btn.classList.remove('hidden');
      };

      confirmBtn.onclick = async () => {
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        try {
          await onConfirm(btn);
        } finally {
          if (wrap.isConnected) {
            wrap.remove();
            btn.classList.remove('hidden');
          }
        }
      };

      wrap.append(confirmBtn, cancelBtn);
      parent.appendChild(wrap);
    };
  });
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

// ======================== OVERVIEW & SYSTEM ========================

async function loadOverview(): Promise<void> {
  const status = await apiFetch<StatusResponse>('/admin/api/status');
  byId('version-badge').textContent = `v${status.version}`;

  const kpis: Array<[string, string]> = [
    ['Users', String(status.counts.users)],
    ['Guilds', String(status.counts.guilds)],
    ['Channels', String(status.counts.channels)],
    ['Messages', String(status.counts.messages)],
    ['Active Sessions', String(status.counts.active_sessions)],
    ['Open Reports', String(status.counts.open_reports)],
    ['Live Voice', String(status.counts.active_voice_users)],
    ...(typeof status.counts.active_stages === 'number'
      ? [['Active Stages', String(status.counts.active_stages)] as [string, string]]
      : []),
    ...(typeof status.counts.applications === 'number'
      ? [['OAuth2 Apps', String(status.counts.applications)] as [string, string]]
      : []),
    ['Uptime', formatDuration(status.uptime_seconds)],
  ];

  byId('status-kpis').innerHTML = kpis
    .map(
      ([label, value]) => `
      <div class="kpi-tile">
        <div class="kpi-label">${escapeHtml(label)}</div>
        <div class="kpi-value">${escapeHtml(value)}</div>
      </div>`,
    )
    .join('');

  const subsystems: Array<{ name: string; status: string; tone: 'ok' | 'warn' | 'neutral'; meta: string }> = [
    {
      name: 'Server',
      status: status.server.webEnabled ? 'Online' : 'CLI Only',
      tone: 'ok',
      meta: `${status.server.host}:${status.server.port} · ${status.server.publicUrl}`,
    },
    {
      name: 'Registration',
      status: status.registration.mode,
      tone: status.registration.mode === 'closed' ? 'warn' : 'ok',
      meta: status.registration.requireEmailVerification ? 'Email verification required' : 'Verification optional',
    },
    {
      name: 'Email',
      status: status.email.driver === 'none' ? 'Disabled' : status.email.driver.toUpperCase(),
      tone: status.email.driver === 'none' ? 'neutral' : 'ok',
      meta: `From: ${status.email.from || '-'}`,
    },
    {
      name: 'OIDC',
      status: status.oidc.enabled ? 'Enabled' : 'Disabled',
      tone: status.oidc.enabled ? 'ok' : 'neutral',
      meta: status.oidc.enabled
        ? `${status.oidc.providerName || 'OIDC'} · ${status.oidc.issuerUrl || '-'}`
        : 'Local authentication only',
    },
    {
      name: 'Voice / LiveKit',
      status: status.voice.enabled ? 'Enabled' : 'Disabled',
      tone: status.voice.enabled ? 'ok' : 'neutral',
      meta: status.voice.enabled
        ? `${status.voice.livekitUrl} (TCP ${status.voice.tcpPort}, UDP ${status.voice.udpPort})`
        : 'Voice SFU disabled',
    },
    {
      name: 'Push',
      status: status.push.enabled ? 'Enabled' : 'Disabled',
      tone: status.push.enabled ? 'ok' : 'neutral',
      meta: `Media max ${Math.round(status.media.maxFileSizeBytes / (1024 * 1024))} MB`,
    },
  ];

  byId('subsystem-health').innerHTML = subsystems
    .map(
      (s) => `
      <div class="health-item">
        <div class="health-top">
          <span class="health-name">${escapeHtml(s.name)}</span>
          <span class="badge ${s.tone === 'neutral' ? '' : s.tone}">${escapeHtml(s.status)}</span>
        </div>
        <div class="health-meta">${escapeHtml(s.meta)}</div>
      </div>`,
    )
    .join('');
}

// ======================== SYSTEM DM ========================

async function loadSettings(): Promise<void> {
  const data = await apiFetch<{
    product_name: string;
    discovery_enabled: boolean;
    registration_mode: string;
    require_email_verification: boolean;
    direct_messages_disabled: boolean;
    friends_disabled: boolean;
    guild_create_access: boolean;
    max_screen_share_resolution: number;
    max_screen_share_frame_rate: number;
    max_screen_share_bitrate: number;
    max_camera_resolution: number;
    max_attachment_size_mb: number;
    icon_url: string | null;
    logo_url: string | null;
    favicon_url: string | null;
    theme_color: string | null;
  }>('/admin/api/settings');
  byId<HTMLInputElement>('setting-product-name').value = data.product_name;
  byId<HTMLSelectElement>('setting-registration-mode').value = data.registration_mode;
  byId<HTMLInputElement>('setting-require-email-verification').checked = Boolean(data.require_email_verification);
  byId<HTMLSelectElement>('setting-screen-res').value = String(data.max_screen_share_resolution);
  byId<HTMLSelectElement>('setting-screen-fps').value = String(data.max_screen_share_frame_rate);
  byId<HTMLSelectElement>('setting-camera-res').value = String(data.max_camera_resolution);
  byId<HTMLInputElement>('setting-screen-bitrate').value = String(Math.round(data.max_screen_share_bitrate / 1_000_000));
  byId<HTMLInputElement>('setting-attachment-mb').value = String(data.max_attachment_size_mb);
  byId<HTMLInputElement>('setting-icon-url').value = data.icon_url ?? '';
  byId<HTMLInputElement>('setting-logo-url').value = data.logo_url ?? '';
  byId<HTMLInputElement>('setting-favicon-url').value = data.favicon_url ?? '';
  byId<HTMLInputElement>('setting-theme-color').value = data.theme_color ?? '';
  byId<HTMLInputElement>('setting-discovery-enabled').checked = Boolean(data.discovery_enabled);
  byId<HTMLInputElement>('setting-guild-create-access').checked = Boolean(data.guild_create_access);
  byId<HTMLInputElement>('setting-dm-disabled').checked = Boolean(data.direct_messages_disabled);
  byId<HTMLInputElement>('setting-friends-disabled').checked = Boolean(data.friends_disabled);
}

function bindSettingsForm(): void {
  const form = byId<HTMLFormElement>('instance-settings-form');
  const resultEl = byId('settings-result');
  form.onsubmit = async (event) => {
    event.preventDefault();
    setDashboardError(null);
    resultEl.classList.add('hidden');
    try {
      const bitrateMbps = Number(byId<HTMLInputElement>('setting-screen-bitrate').value || '50');
      const attachmentMb = Number(byId<HTMLInputElement>('setting-attachment-mb').value || '25');
      const iconUrl = byId<HTMLInputElement>('setting-icon-url').value.trim();
      const logoUrl = byId<HTMLInputElement>('setting-logo-url').value.trim();
      const faviconUrl = byId<HTMLInputElement>('setting-favicon-url').value.trim();
      const themeColor = byId<HTMLInputElement>('setting-theme-color').value.trim();
      await apiFetch('/admin/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          product_name: byId<HTMLInputElement>('setting-product-name').value.trim(),
          registration_mode: byId<HTMLSelectElement>('setting-registration-mode').value,
          require_email_verification: byId<HTMLInputElement>('setting-require-email-verification').checked,
          max_screen_share_resolution: Number(byId<HTMLSelectElement>('setting-screen-res').value),
          max_screen_share_frame_rate: Number(byId<HTMLSelectElement>('setting-screen-fps').value),
          max_camera_resolution: Number(byId<HTMLSelectElement>('setting-camera-res').value),
          max_screen_share_bitrate: Math.min(50, Math.max(1, bitrateMbps)) * 1_000_000,
          max_attachment_size_mb: Math.min(500, Math.max(1, attachmentMb)),
          icon_url: iconUrl || null,
          logo_url: logoUrl || null,
          favicon_url: faviconUrl || null,
          theme_color: themeColor || null,
          discovery_enabled: byId<HTMLInputElement>('setting-discovery-enabled').checked,
          guild_create_access: byId<HTMLInputElement>('setting-guild-create-access').checked,
          direct_messages_disabled: byId<HTMLInputElement>('setting-dm-disabled').checked,
          friends_disabled: byId<HTMLInputElement>('setting-friends-disabled').checked,
        }),
      });
      resultEl.textContent = 'Instance settings saved. Clients will pick up updated limits on next discovery refresh.';
      resultEl.classList.remove('hidden');
      showToast('Instance settings saved', 'ok');
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to save settings');
    }
  };
}

function initSystemDm(): void {
  const form = byId<HTMLFormElement>('system-dm-form');
  const radios = form.querySelectorAll<HTMLInputElement>('input[name="dm-mode"]');
  const userField = byId('dm-user-id-field');
  const userIdInput = byId<HTMLInputElement>('dm-user-id');
  const contentInput = byId<HTMLTextAreaElement>('dm-content');
  const confirmBar = byId('dm-confirm-bar');
  const resultEl = byId('dm-result');

  let pendingBroadcastConfirm = false;

  const getMode = (): 'single' | 'all' => {
    const checked = form.querySelector<HTMLInputElement>('input[name="dm-mode"]:checked');
    return checked?.value === 'all' ? 'all' : 'single';
  };

  const resetConfirmBar = (): void => {
    pendingBroadcastConfirm = false;
    confirmBar.innerHTML = '<button type="submit">Send System DM</button>';
  };

  radios.forEach((r) => {
    r.onchange = () => {
      const mode = getMode();
      userField.classList.toggle('hidden', mode === 'all');
      userIdInput.required = mode === 'single';
      resetConfirmBar();
    };
  });

  const submitDm = async (): Promise<void> => {
    setDashboardError(null);
    resultEl.classList.add('hidden');
    const mode = getMode();
    const content = contentInput.value.trim();
    if (!content) return;

    const payload = mode === 'all' ? { all: true, content } : { user_id: userIdInput.value.trim(), content };
    const res = await apiFetch<{ sent_count: number; channel_ids: string[] }>('/admin/api/system-dm', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    resultEl.textContent = `Delivered system DM to ${res.sent_count} recipient(s).`;
    resultEl.classList.remove('hidden');
    contentInput.value = '';
    resetConfirmBar();
    showToast(`Delivered to ${res.sent_count} recipient(s)`);
  };

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (getMode() === 'all' && !pendingBroadcastConfirm) {
      pendingBroadcastConfirm = true;
      confirmBar.innerHTML = `
        <span class="inline-confirm">
          <span class="inline-confirm-label">Broadcast to every active user?</span>
          <button id="dm-confirm-send" type="button" class="danger-solid sm">Confirm Broadcast</button>
          <button id="dm-cancel-send" type="button" class="ghost sm">Cancel</button>
        </span>`;
      byId<HTMLButtonElement>('dm-cancel-send').onclick = resetConfirmBar;
      byId<HTMLButtonElement>('dm-confirm-send').onclick = async () => {
        try {
          await submitDm();
        } catch (err) {
          setDashboardError(err instanceof Error ? err.message : 'Failed to send system DM');
        }
      };
      return;
    }

    try {
      await submitDm();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to send system DM');
    }
  };
}

// ======================== USERS ========================

async function openUserDrawer(userId: string): Promise<void> {
  const detail = await apiFetch<AdminUserDetailResponse>(`/admin/api/users/${encodeURIComponent(userId)}`);
  const u = detail.user;

  const oidcHtml =
    detail.oidc_links.length === 0
      ? '<div class="cell-sub">No OIDC links</div>'
      : detail.oidc_links
          .map(
            (l) => `
          <div class="drawer-list-item">
            <div class="cell-stack">
              <strong>${escapeHtml(l.issuer)}</strong>
              <span class="cell-sub mono">${escapeHtml(l.subject)}${l.email ? ` · ${escapeHtml(l.email)}` : ''}</span>
            </div>
            <button type="button" class="danger sm" data-unlink-oidc="${escapeHtml(l.id)}">Unlink</button>
          </div>`,
          )
          .join('');

  const sessionsHtml =
    detail.sessions.length === 0
      ? '<div class="cell-sub">No active sessions</div>'
      : detail.sessions
          .map(
            (s) => `
          <div class="drawer-list-item">
            <div class="cell-stack">
              <span class="mono">${escapeHtml(s.id)}</span>
              <span class="cell-sub">${escapeHtml(s.ip_address ?? 'unknown IP')} · ${escapeHtml(s.user_agent ?? 'unknown agent')}</span>
              <span class="cell-sub">Last used: ${escapeHtml(formatTime(s.last_used_at ?? s.created_at))}</span>
            </div>
            <button type="button" class="danger sm" data-revoke-session="${escapeHtml(s.id)}">Revoke</button>
          </div>`,
          )
          .join('');

  const guildsHtml =
    detail.guilds.length === 0
      ? '<div class="cell-sub">Not a member of any guild</div>'
      : detail.guilds
          .map(
            (g) => `
          <div class="drawer-list-item">
            <div class="cell-stack">
              <strong>${escapeHtml(g.name)}</strong>
              <span class="cell-sub mono">${escapeHtml(g.id)}</span>
            </div>
            <span class="cell-sub">${g.owner_id === u.id ? '<span class="badge accent">Owner</span>' : 'Member'}</span>
          </div>`,
          )
          .join('');

  const mobileDevices = detail.mobile_devices ?? [];
  const favorites = detail.favorites_summary ?? { count: 0, stored_count: 0, total_bytes: 0 };

  const mobileDevicesHtml =
    mobileDevices.length === 0
      ? '<div class="cell-sub">No registered mobile push devices</div>'
      : mobileDevices
          .map(
            (d) => `
          <div class="drawer-list-item">
            <div class="cell-stack">
              <div class="inline-row">
                <span class="badge accent">${escapeHtml(d.platform)}</span>
                <span class="badge">${escapeHtml(d.provider_environment)}</span>
                ${d.app_id ? `<span class="cell-sub mono">${escapeHtml(d.app_id)}</span>` : ''}
              </div>
              <span class="cell-sub">${escapeHtml(d.user_agent ?? 'unknown device')} · ${escapeHtml(formatTime(d.created_at))}</span>
            </div>
            <button type="button" class="danger sm" data-remove-mobile-device="${escapeHtml(d.id)}">Remove</button>
          </div>`,
          )
          .join('');

  openDrawer(
    `${u.username}#${u.discriminator}`,
    `
    <div class="drawer-section">
      <div class="drawer-section-title">Account Profile</div>
      <div class="kv-grid">
        <div class="kv-key">User ID</div><div class="kv-val mono">${escapeHtml(u.id)}</div>
        <div class="kv-key">Username</div><div class="kv-val">${escapeHtml(u.username)}#${escapeHtml(u.discriminator)}</div>
        <div class="kv-key">Email</div><div class="kv-val">${escapeHtml(u.email ?? '-')}</div>
        <div class="kv-key">Status</div>
        <div class="kv-val inline-row">
          ${u.is_instance_admin ? '<span class="badge accent">Admin</span>' : '<span class="badge">User</span>'}
          ${u.email_verified ? '<span class="badge ok">Verified</span>' : '<span class="badge warn">Unverified</span>'}
          ${u.disabled ? '<span class="badge danger">Disabled</span>' : '<span class="badge ok">Active</span>'}
        </div>
        <div class="kv-key">Created</div><div class="kv-val tabular">${escapeHtml(formatTime(u.created_at))}</div>
      </div>
      <div class="inline-row" style="margin-top: 6px;">
        <button id="drawer-toggle-admin" type="button" class="secondary sm">${u.is_instance_admin ? 'Demote Admin' : 'Promote Admin'}</button>
        <button id="drawer-toggle-verify" type="button" class="secondary sm">${u.email_verified ? 'Mark Unverified' : 'Mark Verified'}</button>
        <button id="drawer-toggle-disable" type="button" class="danger sm">${u.disabled ? 'Enable Account' : 'Disable Account'}</button>
      </div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Reset Password</div>
      <form id="drawer-reset-password-form" class="inline-row">
        <input id="drawer-new-password" type="password" minlength="8" maxlength="128" required placeholder="New password (min 8 chars)" style="flex: 1;" />
        <button type="submit" class="secondary sm">Update</button>
      </form>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Security & MFA</div>
      <div class="inline-row" style="justify-content: space-between;">
        <div class="inline-row">
          <span class="badge ${detail.mfa?.totp_enabled ? 'ok' : ''}">TOTP: ${detail.mfa?.totp_enabled ? 'Enabled' : 'Off'}</span>
          <span class="badge">Passkeys: ${detail.mfa?.webauthn_count ?? 0}</span>
        </div>
        <button id="drawer-reset-mfa" type="button" class="danger sm">Reset MFA</button>
      </div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">OIDC Links (${detail.oidc_links.length})</div>
      <div class="drawer-list" id="drawer-oidc-list">${oidcHtml}</div>
    </div>

    <div class="drawer-section">
      <div class="inline-row" style="justify-content: space-between; margin-bottom: 8px;">
        <div class="drawer-section-title" style="margin-bottom: 0;">Active Sessions (${detail.sessions.length})</div>
        ${detail.sessions.length > 0 ? '<button id="drawer-revoke-other-sessions" type="button" class="danger sm">Revoke Other Sessions</button>' : ''}
      </div>
      <div class="drawer-list" id="drawer-sessions-list">${sessionsHtml}</div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Favorites Storage</div>
      <div class="kv-grid">
        <div class="kv-key">Total Items</div><div class="kv-val tabular">${favorites.count}</div>
        <div class="kv-key">Stored Locally</div><div class="kv-val tabular">${favorites.stored_count}</div>
        <div class="kv-key">Storage Used</div><div class="kv-val tabular">${escapeHtml(formatBytes(favorites.total_bytes))}</div>
      </div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Mobile Push Devices (${mobileDevices.length})</div>
      <div class="drawer-list" id="drawer-mobile-devices-list">${mobileDevicesHtml}</div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Guild Memberships (${detail.guilds.length})</div>
      <div class="drawer-list">${guildsHtml}</div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Danger Zone</div>
      <div class="inline-row">
        <button id="drawer-delete-user" type="button" class="danger sm" data-delete-user="${escapeHtml(u.id)}">Delete User</button>
      </div>
    </div>
    `,
  );

  const patchAndRefresh = async (body: Record<string, unknown>, toastMsg: string): Promise<void> => {
    setDashboardError(null);
    try {
      await apiFetch(`/admin/api/users/${encodeURIComponent(u.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      showToast(toastMsg);
      await loadUsers();
      await openUserDrawer(u.id);
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to update user');
    }
  };

  byId<HTMLButtonElement>('drawer-toggle-admin').onclick = () =>
    patchAndRefresh({ is_instance_admin: !u.is_instance_admin }, 'Updated administrator role');
  byId<HTMLButtonElement>('drawer-toggle-verify').onclick = () =>
    patchAndRefresh({ email_verified: !u.email_verified }, 'Updated email verification');
  byId<HTMLButtonElement>('drawer-toggle-disable').onclick = () =>
    patchAndRefresh({ disabled: !u.disabled }, u.disabled ? 'Account enabled' : 'Account disabled');

  byId<HTMLFormElement>('drawer-reset-password-form').onsubmit = async (event) => {
    event.preventDefault();
    const pwd = byId<HTMLInputElement>('drawer-new-password').value;
    await patchAndRefresh({ password: pwd }, 'Password updated');
  };

  byId<HTMLButtonElement>('drawer-reset-mfa').onclick = async () => {
    setDashboardError(null);
    try {
      await apiFetch(`/admin/api/users/${encodeURIComponent(u.id)}/mfa/reset`, { method: 'POST' });
      showToast('User MFA reset');
      await openUserDrawer(u.id);
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to reset MFA');
    }
  };

  byId('drawer-oidc-list')
    .querySelectorAll<HTMLButtonElement>('[data-unlink-oidc]')
    .forEach((btn) => {
      btn.onclick = async () => {
        setDashboardError(null);
        try {
          const linkId = btn.dataset.unlinkOidc ?? '';
          await apiFetch(`/admin/api/users/${encodeURIComponent(u.id)}/oidc/${encodeURIComponent(linkId)}`, {
            method: 'DELETE',
          });
          showToast('OIDC link removed');
          await openUserDrawer(u.id);
        } catch (err) {
          setDashboardError(err instanceof Error ? err.message : 'Failed to unlink OIDC');
        }
      };
    });

  const revokeOthersBtn = document.getElementById('drawer-revoke-other-sessions') as HTMLButtonElement | null;
  if (revokeOthersBtn) {
    revokeOthersBtn.onclick = async () => {
      setDashboardError(null);
      try {
        const res = await apiFetch<{ revoked: number }>(
          `/admin/api/users/${encodeURIComponent(u.id)}/sessions/revoke-others`,
          { method: 'POST' },
        );
        showToast(`Revoked ${res.revoked} session(s)`);
        await openUserDrawer(u.id);
        await loadOverview();
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to revoke sessions');
      }
    };
  }

  byId('drawer-sessions-list')
    .querySelectorAll<HTMLButtonElement>('[data-revoke-session]')
    .forEach((btn) => {
      btn.onclick = async () => {
        setDashboardError(null);
        try {
          const sid = btn.dataset.revokeSession ?? '';
          await apiFetch(`/admin/api/users/${encodeURIComponent(u.id)}/sessions/${encodeURIComponent(sid)}`, {
            method: 'DELETE',
          });
          showToast('Session revoked');
          await openUserDrawer(u.id);
        } catch (err) {
          setDashboardError(err instanceof Error ? err.message : 'Failed to revoke session');
        }
      };
    });

  attachInlineConfirm(byId('drawer-mobile-devices-list'), '[data-remove-mobile-device]', 'Confirm Remove', async (btn) => {
    setDashboardError(null);
    try {
      const deviceId = btn.dataset.removeMobileDevice ?? '';
      await apiFetch(`/admin/api/users/${encodeURIComponent(u.id)}/mobile-devices/${encodeURIComponent(deviceId)}`, {
        method: 'DELETE',
      });
      showToast('Mobile push device removed');
      await openUserDrawer(u.id);
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to remove mobile device');
    }
  });

  attachInlineConfirm(byId('drawer-body'), '[data-delete-user]', 'Confirm Delete', async () => {
    try {
      await apiFetch(`/admin/api/users/${encodeURIComponent(u.id)}`, { method: 'DELETE' });
      closeDrawer();
      showToast('User deleted');
      await loadUsers();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to delete user');
    }
  });
}

async function loadUsers(): Promise<void> {
  const q = byId<HTMLInputElement>('users-search-q').value.trim();
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  const query = params.toString();
  const data = await apiFetch<{ users: AdminUserItem[] }>(`/admin/api/users${query ? `?${query}` : ''}`);
  const tbody = byId('users-tbody');

  if (data.users.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No users matched the current filter.</td></tr>';
    return;
  }

  tbody.innerHTML = data.users
    .map(
      (u) => `
      <tr>
        <td>
          <div class="cell-stack">
            <strong>${escapeHtml(u.username)}#${escapeHtml(u.discriminator)}</strong>
            <span class="cell-sub mono">${escapeHtml(u.id)}</span>
          </div>
        </td>
        <td>${escapeHtml(u.email ?? '-')}</td>
        <td>
          <div class="inline-row">
            ${u.is_instance_admin ? '<span class="badge accent">Admin</span>' : '<span class="badge">User</span>'}
            ${u.email_verified ? '<span class="badge ok">Verified</span>' : '<span class="badge warn">Unverified</span>'}
            ${u.disabled ? '<span class="badge danger">Disabled</span>' : ''}
            ${u.is_bot ? '<span class="badge">Bot</span>' : ''}
          </div>
        </td>
        <td class="tabular">${escapeHtml(formatTime(u.created_at))}</td>
        <td>
          <button type="button" class="secondary sm" data-inspect-user="${escapeHtml(u.id)}">Inspect</button>
        </td>
      </tr>`,
    )
    .join('');

  tbody.querySelectorAll<HTMLButtonElement>('[data-inspect-user]').forEach((btn) => {
    btn.onclick = async () => {
      setDashboardError(null);
      try {
        await openUserDrawer(btn.dataset.inspectUser ?? '');
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to load user details');
      }
    };
  });
}

// ======================== GUILDS ========================

async function openGuildDrawer(guildId: string): Promise<void> {
  const detail = await apiFetch<AdminGuildDetailResponse>(`/admin/api/guilds/${encodeURIComponent(guildId)}`);
  const g = detail.guild;

  const channelsHtml =
    detail.channels.length === 0
      ? '<div class="cell-sub">No channels</div>'
      : detail.channels
          .map(
            (c) => `
          <div class="drawer-list-item">
            <span>#${escapeHtml(c.name)}</span>
            <span class="cell-sub mono">${escapeHtml(c.id)} · type ${c.type}</span>
          </div>`,
          )
          .join('');

  const rolesHtml =
    detail.roles.length === 0
      ? '<div class="cell-sub">No roles</div>'
      : detail.roles
          .map(
            (r) => `
          <div class="drawer-list-item">
            <span>${escapeHtml(r.name)}</span>
            <span class="cell-sub mono">pos ${r.position}</span>
          </div>`,
          )
          .join('');

  const membersHtml =
    detail.members.length === 0
      ? '<div class="cell-sub">No members</div>'
      : detail.members
          .map(
            (m) => `
          <div class="drawer-list-item">
            <div class="cell-stack">
              <span>${escapeHtml(m.username)}#${escapeHtml(m.discriminator)}</span>
              <span class="cell-sub mono">${escapeHtml(m.user_id)}</span>
            </div>
            <span class="cell-sub">${escapeHtml(m.nick ?? '')}</span>
          </div>`,
          )
          .join('');

  const webhooks = detail.webhooks ?? [];
  const webhooksHtml =
    webhooks.length === 0
      ? '<div class="cell-sub">No webhooks configured</div>'
      : webhooks
          .map(
            (w) => `
          <div class="drawer-list-item">
            <div class="cell-stack">
              <strong>${escapeHtml(w.name)}</strong>
              <span class="cell-sub">#${escapeHtml(w.channel_name ?? w.channel_id)} · ${escapeHtml(w.creator_username ?? 'unknown creator')}</span>
              <span class="cell-sub mono">${escapeHtml(w.id)}</span>
            </div>
            <button type="button" class="danger sm" data-delete-webhook="${escapeHtml(w.id)}">Delete</button>
          </div>`,
          )
          .join('');

  openDrawer(
    g.name,
    `
    <div class="drawer-section">
      <div class="drawer-section-title">Guild Summary</div>
      <div class="kv-grid">
        <div class="kv-key">Guild ID</div><div class="kv-val mono">${escapeHtml(g.id)}</div>
        <div class="kv-key">Owner ID</div><div class="kv-val mono">${escapeHtml(g.owner_id)}</div>
        <div class="kv-key">Messages</div><div class="kv-val tabular">${detail.message_count}</div>
        <div class="kv-key">Invites / Bans</div><div class="kv-val tabular">${detail.invites.length} invites · ${detail.bans.length} bans</div>
        <div class="kv-key">Created</div><div class="kv-val tabular">${escapeHtml(formatTime(g.created_at))}</div>
        <div class="kv-key">Discovery</div><div class="kv-val">${detail.discovery_listed ? 'Listed' : 'Unlisted'}</div>
        <div class="kv-key">Vanity URL</div><div class="kv-val mono">${detail.vanity_code ? `/invite/${escapeHtml(detail.vanity_code)}` : '-'}</div>
      </div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Admin Actions</div>
      <div class="inline-row" style="margin-bottom: 10px;">
        <button type="button" class="secondary sm" id="drawer-toggle-discovery">
          ${detail.discovery_listed ? 'Unlist from Discovery' : 'List in Discovery'}
        </button>
      </div>
      <div class="inline-row" style="margin-bottom: 10px;">
        <input id="drawer-vanity-code" type="text" value="${escapeHtml(detail.vanity_code ?? '')}" placeholder="Vanity code (2-32 chars)" style="max-width: 220px;" />
        <button type="button" class="secondary sm" id="drawer-save-vanity-btn">Save Vanity</button>
        ${detail.vanity_code ? '<button type="button" class="danger sm" id="drawer-clear-vanity-btn">Clear</button>' : ''}
      </div>
      <div class="inline-row">
        <input id="drawer-transfer-owner-id" type="text" placeholder="New Owner User ID" style="max-width: 220px;" />
        <button type="button" class="secondary sm" id="drawer-transfer-owner-btn">Transfer Ownership</button>
      </div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Channels (${detail.channels.length})</div>
      <div class="drawer-list">${channelsHtml}</div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Roles (${detail.roles.length})</div>
      <div class="drawer-list">${rolesHtml}</div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Members (showing ${detail.members.length})</div>
      <div class="drawer-list">${membersHtml}</div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Webhooks (${webhooks.length})</div>
      <div class="drawer-list" id="drawer-webhooks-list">${webhooksHtml}</div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Danger Zone</div>
      <div class="inline-row">
        <button type="button" class="danger sm" data-delete-guild="${escapeHtml(g.id)}">Delete Guild</button>
      </div>
    </div>
    `,
  );

  const toggleDiscoveryBtn = document.getElementById('drawer-toggle-discovery');
  if (toggleDiscoveryBtn) {
    toggleDiscoveryBtn.onclick = async () => {
      try {
        const nextListed = !Boolean((detail as unknown as { discovery_listed?: boolean }).discovery_listed);
        await apiFetch(`/admin/api/guilds/${encodeURIComponent(g.id)}/discovery`, {
          method: 'PATCH',
          body: JSON.stringify({ listed: nextListed }),
        });
        showToast(nextListed ? 'Guild listed in Discovery' : 'Guild unlisted from Discovery');
        await openGuildDrawer(g.id);
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to update discovery');
      }
    };
  }

  const saveVanityBtn = document.getElementById('drawer-save-vanity-btn');
  if (saveVanityBtn) {
    saveVanityBtn.onclick = async () => {
      const codeInput = document.getElementById('drawer-vanity-code') as HTMLInputElement | null;
      const code = codeInput?.value.trim() ?? '';
      try {
        await apiFetch(`/admin/api/guilds/${encodeURIComponent(g.id)}/vanity-url`, {
          method: 'PATCH',
          body: JSON.stringify({ code: code.length > 0 ? code : null }),
        });
        showToast(code.length > 0 ? 'Vanity URL updated' : 'Vanity URL cleared');
        await openGuildDrawer(g.id);
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to update vanity URL');
      }
    };
  }

  const clearVanityBtn = document.getElementById('drawer-clear-vanity-btn');
  if (clearVanityBtn) {
    clearVanityBtn.onclick = async () => {
      try {
        await apiFetch(`/admin/api/guilds/${encodeURIComponent(g.id)}/vanity-url`, { method: 'DELETE' });
        showToast('Vanity URL cleared');
        await openGuildDrawer(g.id);
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to clear vanity URL');
      }
    };
  }

  const transferOwnerBtn = document.getElementById('drawer-transfer-owner-btn');
  if (transferOwnerBtn) {
    transferOwnerBtn.onclick = async () => {
      const ownerInput = document.getElementById('drawer-transfer-owner-id') as HTMLInputElement | null;
      const ownerId = ownerInput?.value.trim() ?? '';
      if (!ownerId) return;
      try {
        await apiFetch(`/admin/api/guilds/${encodeURIComponent(g.id)}/transfer-ownership`, {
          method: 'POST',
          body: JSON.stringify({ owner_id: ownerId }),
        });
        showToast('Guild ownership transferred');
        await openGuildDrawer(g.id);
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to transfer ownership');
      }
    };
  }

  attachInlineConfirm(byId('drawer-webhooks-list'), '[data-delete-webhook]', 'Confirm', async (btn) => {
    setDashboardError(null);
    try {
      const webhookId = btn.dataset.deleteWebhook ?? '';
      await apiFetch(`/admin/api/guilds/${encodeURIComponent(g.id)}/webhooks/${encodeURIComponent(webhookId)}`, {
        method: 'DELETE',
      });
      showToast('Webhook deleted');
      await openGuildDrawer(g.id);
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to delete webhook');
    }
  });

  attachInlineConfirm(byId('drawer-body'), '[data-delete-guild]', 'Confirm Delete', async () => {
    try {
      await apiFetch(`/admin/api/guilds/${encodeURIComponent(g.id)}`, { method: 'DELETE' });
      closeDrawer();
      showToast('Guild deleted');
      await loadGuilds();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to delete guild');
    }
  });
}

async function loadGuilds(): Promise<void> {
  const q = byId<HTMLInputElement>('guilds-search-q').value.trim();
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  const query = params.toString();
  const data = await apiFetch<{ guilds: AdminGuildItem[] }>(`/admin/api/guilds${query ? `?${query}` : ''}`);
  const tbody = byId('guilds-tbody');

  if (data.guilds.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No guilds matched the current filter.</td></tr>';
    return;
  }

  tbody.innerHTML = data.guilds
    .map(
      (g) => `
      <tr>
        <td><strong>${escapeHtml(g.name)}</strong></td>
        <td class="mono">${escapeHtml(g.id)}</td>
        <td class="mono">${escapeHtml(g.owner_id)}</td>
        <td class="tabular">${g.member_count}</td>
        <td class="tabular">${g.channel_count}</td>
        <td>
          <div class="inline-row">
            <button type="button" class="secondary sm" data-inspect-guild="${escapeHtml(g.id)}">Inspect</button>
            <button type="button" class="danger sm" data-delete-guild-row="${escapeHtml(g.id)}">Delete</button>
          </div>
        </td>
      </tr>`,
    )
    .join('');

  tbody.querySelectorAll<HTMLButtonElement>('[data-inspect-guild]').forEach((btn) => {
    btn.onclick = async () => {
      setDashboardError(null);
      try {
        await openGuildDrawer(btn.dataset.inspectGuild ?? '');
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to load guild details');
      }
    };
  });

  attachInlineConfirm(tbody, '[data-delete-guild-row]', 'Confirm', async (btn) => {
    setDashboardError(null);
    try {
      await apiFetch(`/admin/api/guilds/${encodeURIComponent(btn.dataset.deleteGuildRow ?? '')}`, {
        method: 'DELETE',
      });
      showToast('Guild deleted');
      await loadGuilds();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to delete guild');
    }
  });
}

// ======================== INVITES ========================

async function loadInvites(): Promise<void> {
  const guildId = byId<HTMLInputElement>('invites-guild-id').value.trim();
  const params = new URLSearchParams();
  if (guildId) params.set('guild_id', guildId);
  const query = params.toString();
  const data = await apiFetch<{ invites: AdminInviteItem[] }>(`/admin/api/invites${query ? `?${query}` : ''}`);
  const tbody = byId('invites-tbody');

  if (data.invites.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No invites found.</td></tr>';
    return;
  }

  tbody.innerHTML = data.invites
    .map(
      (inv) => `
      <tr>
        <td class="mono"><strong>${escapeHtml(inv.code)}</strong></td>
        <td>
          <div class="cell-stack">
            <span>${escapeHtml(inv.guild_name ?? '-')}</span>
            <span class="cell-sub mono">${escapeHtml(inv.guild_id ?? '-')}</span>
          </div>
        </td>
        <td>${escapeHtml(inv.inviter_username ?? inv.inviter_id ?? '-')}</td>
        <td class="tabular">${inv.uses} / ${inv.max_uses === 0 ? 'unlimited' : inv.max_uses}</td>
        <td class="tabular">${inv.expires_at ? escapeHtml(formatTime(inv.expires_at)) : 'Never'}</td>
        <td>
          <button type="button" class="danger sm" data-revoke-invite="${escapeHtml(inv.code)}">Revoke</button>
        </td>
      </tr>`,
    )
    .join('');

  attachInlineConfirm(tbody, '[data-revoke-invite]', 'Confirm', async (btn) => {
    setDashboardError(null);
    try {
      await apiFetch(`/admin/api/invites/${encodeURIComponent(btn.dataset.revokeInvite ?? '')}`, {
        method: 'DELETE',
      });
      showToast('Invite revoked');
      await loadInvites();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to revoke invite');
    }
  });
}

// ======================== OAUTH2 APPLICATIONS ========================

async function loadApplications(): Promise<void> {
  const q = byId<HTMLInputElement>('applications-search-q').value.trim();
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  const query = params.toString();
  const data = await apiFetch<{ applications: AdminApplicationItem[] }>(
    `/admin/api/applications${query ? `?${query}` : ''}`,
  );
  const tbody = byId('applications-tbody');

  if (data.applications.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No OAuth2 applications found.</td></tr>';
    return;
  }

  tbody.innerHTML = data.applications
    .map((app) => {
      const redirectsHtml =
        app.redirect_uris.length === 0
          ? '<span class="cell-sub">-</span>'
          : app.redirect_uris
              .map((uri) => `<span class="cell-sub mono">${escapeHtml(uri)}</span>`)
              .join('');

      return `
      <tr>
        <td>
          <div class="cell-stack">
            <div class="inline-row">
              <strong>${escapeHtml(app.name)}</strong>
              ${app.bot_user_id ? '<span class="badge accent">Bot</span>' : ''}
              ${app.has_client_secret ? '<span class="badge">Secret</span>' : ''}
            </div>
            <span class="cell-sub mono">${escapeHtml(app.id)}</span>
          </div>
        </td>
        <td>
          <div class="cell-stack">
            <span>${escapeHtml(app.owner_username ?? 'Unknown')}</span>
            <span class="cell-sub mono">${escapeHtml(app.owner_id)}</span>
          </div>
        </td>
        <td><div class="cell-stack">${redirectsHtml}</div></td>
        <td class="tabular">${app.active_token_count} active · ${app.authorization_count} grants</td>
        <td class="tabular">${escapeHtml(formatTime(app.created_at))}</td>
        <td>
          <div class="inline-row">
            <button type="button" class="secondary sm" data-revoke-app-tokens="${escapeHtml(app.id)}">Revoke Tokens</button>
            <button type="button" class="danger sm" data-delete-app="${escapeHtml(app.id)}">Delete</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');

  attachInlineConfirm(tbody, '[data-revoke-app-tokens]', 'Confirm Revoke', async (btn) => {
    setDashboardError(null);
    try {
      const appId = btn.dataset.revokeAppTokens ?? '';
      const res = await apiFetch<{ revoked: number }>(`/admin/api/applications/${encodeURIComponent(appId)}/revoke-tokens`, {
        method: 'POST',
      });
      showToast(`Revoked ${res.revoked} OAuth2 token(s)`);
      await loadApplications();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to revoke application tokens');
    }
  });

  attachInlineConfirm(tbody, '[data-delete-app]', 'Confirm Delete', async (btn) => {
    setDashboardError(null);
    try {
      const appId = btn.dataset.deleteApp ?? '';
      await apiFetch(`/admin/api/applications/${encodeURIComponent(appId)}`, {
        method: 'DELETE',
      });
      showToast('Application deleted');
      await loadApplications();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to delete application');
    }
  });
}

// ======================== REPORTS ========================

function openReportDrawer(report: AdminReportItem): void {
  const steps = report.submission?.steps ?? [];
  const stepsHtml =
    steps.length === 0
      ? '<div class="cell-sub">No structured report steps attached</div>'
      : steps
          .map((step, idx) => {
            const node = typeof step.node === 'string' ? step.node : `Step ${idx + 1}`;
            const entries = Object.entries(step)
              .filter(([k]) => k !== 'node')
              .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
            return `
            <div class="drawer-list-item">
              <div class="cell-stack">
                <strong>${escapeHtml(node)}</strong>
                <span class="cell-sub mono">${escapeHtml(entries.join(' · ') || 'submitted')}</span>
              </div>
            </div>`;
          })
          .join('');

  openDrawer(
    `Report ${report.id}`,
    `
    <div class="drawer-section">
      <div class="drawer-section-title">Report Summary</div>
      <div class="kv-grid">
        <div class="kv-key">Report ID</div><div class="kv-val mono">${escapeHtml(report.id)}</div>
        <div class="kv-key">Status</div><div class="kv-val">${escapeHtml(report.status)}</div>
        <div class="kv-key">Target</div><div class="kv-val mono">${escapeHtml(report.target_type)} · ${escapeHtml(report.target_id)}</div>
        <div class="kv-key">Reporter</div><div class="kv-val">${escapeHtml(report.reporter_username ?? 'Unknown')} (${escapeHtml(report.reporter_id)})</div>
        <div class="kv-key">Reason</div><div class="kv-val">${escapeHtml(report.reason)}</div>
        <div class="kv-key">Revision Hash</div><div class="kv-val mono">${escapeHtml(report.submission?.revision_hash ?? '-')}</div>
        <div class="kv-key">Created</div><div class="kv-val tabular">${escapeHtml(formatTime(report.created_at))}</div>
      </div>
    </div>

    <div class="drawer-section">
      <div class="drawer-section-title">Submission Flow Steps (${steps.length})</div>
      <div class="drawer-list">${stepsHtml}</div>
    </div>
    `,
  );
}

async function loadReports(): Promise<void> {
  const statusFilter = byId<HTMLSelectElement>('reports-status-filter').value;
  const params = new URLSearchParams();
  if (statusFilter) params.set('status', statusFilter);
  const query = params.toString();
  const data = await apiFetch<{ reports: AdminReportItem[] }>(`/admin/api/reports${query ? `?${query}` : ''}`);
  const tbody = byId('reports-tbody');
  latestReportsById.clear();
  for (const r of data.reports) {
    latestReportsById.set(r.id, r);
  }

  if (data.reports.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No reports match this status filter.</td></tr>';
    return;
  }

  const badgeForStatus = (s: AdminReportItem['status']): string => {
    if (s === 'open') return '<span class="badge warn">Open</span>';
    if (s === 'resolved') return '<span class="badge ok">Resolved</span>';
    return '<span class="badge">Dismissed</span>';
  };

  tbody.innerHTML = data.reports
    .map(
      (r) => `
      <tr>
        <td>${badgeForStatus(r.status)}</td>
        <td>
          <div class="cell-stack">
            <span>${escapeHtml(r.target_type)}</span>
            <span class="cell-sub mono">${escapeHtml(r.target_id)}</span>
          </div>
        </td>
        <td>
          <div class="cell-stack">
            <span>${escapeHtml(r.reporter_username ?? 'Unknown')}</span>
            <span class="cell-sub mono">${escapeHtml(r.reporter_id)}</span>
          </div>
        </td>
        <td class="msg-preview">
          <div class="cell-stack">
            <span>${escapeHtml(r.reason)}</span>
            ${
              r.submission && r.submission.steps.length > 0
                ? `<div class="inline-row" style="margin-top: 4px;">
                    <span class="badge accent">Flow (${r.submission.steps.length} steps)</span>
                    <button type="button" class="ghost sm" data-inspect-report="${escapeHtml(r.id)}">Details</button>
                  </div>`
                : ''
            }
          </div>
        </td>
        <td class="tabular">${escapeHtml(formatTime(r.created_at))}</td>
        <td>
          ${
            r.status === 'open'
              ? `
              <div class="inline-row">
                <input type="text" placeholder="Resolution note..." data-report-note="${escapeHtml(r.id)}" style="width: 170px;" />
                <button type="button" class="secondary sm" data-report-action="resolved" data-report-id="${escapeHtml(r.id)}">Resolve</button>
                <button type="button" class="ghost sm" data-report-action="dismissed" data-report-id="${escapeHtml(r.id)}">Dismiss</button>
              </div>`
              : `
              <div class="cell-stack">
                <span class="cell-sub">${escapeHtml(r.resolution_note ?? 'No note')}</span>
                <div>
                  <button type="button" class="ghost sm" data-report-action="open" data-report-id="${escapeHtml(r.id)}">Reopen</button>
                </div>
              </div>`
          }
        </td>
      </tr>`,
    )
    .join('');

  tbody.querySelectorAll<HTMLButtonElement>('[data-inspect-report]').forEach((btn) => {
    btn.onclick = () => {
      const report = latestReportsById.get(btn.dataset.inspectReport ?? '');
      if (report) openReportDrawer(report);
    };
  });

  tbody.querySelectorAll<HTMLButtonElement>('[data-report-action]').forEach((btn) => {
    btn.onclick = async () => {
      setDashboardError(null);
      const reportId = btn.dataset.reportId ?? '';
      const nextStatus = btn.dataset.reportAction as 'open' | 'resolved' | 'dismissed';
      const noteInput = tbody.querySelector<HTMLInputElement>(`[data-report-note="${CSS.escape(reportId)}"]`);
      const resolutionNote = noteInput ? noteInput.value.trim() || null : null;
      try {
        await apiFetch(`/admin/api/reports/${encodeURIComponent(reportId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus, resolution_note: resolutionNote }),
        });
        showToast(`Report marked ${nextStatus}`);
        await loadReports();
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to update report');
      }
    };
  });
}

// ======================== MESSAGES ========================

async function loadMessages(): Promise<void> {
  const q = byId<HTMLInputElement>('msg-q').value.trim();
  const channelId = byId<HTMLInputElement>('msg-channel-id').value.trim();
  const authorId = byId<HTMLInputElement>('msg-author-id').value.trim();
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (channelId) params.set('channel_id', channelId);
  if (authorId) params.set('author_id', authorId);
  const query = params.toString();

  const data = await apiFetch<{ messages: AdminMessageItem[] }>(`/admin/api/messages${query ? `?${query}` : ''}`);
  const tbody = byId('messages-tbody');

  if (data.messages.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No messages matched your query.</td></tr>';
    return;
  }

  tbody.innerHTML = data.messages
    .map(
      (m) => `
      <tr>
        <td>
          <div class="cell-stack">
            <strong>${escapeHtml(m.author_username ?? 'Unknown')}</strong>
            <span class="cell-sub mono">${escapeHtml(m.author_id)}</span>
          </div>
        </td>
        <td>
          <div class="cell-stack">
            <span>${m.guild_name ? `${escapeHtml(m.guild_name)} · #${escapeHtml(m.channel_name ?? m.channel_id)}` : `DM · ${escapeHtml(m.channel_id)}`}</span>
            <span class="cell-sub mono">${escapeHtml(m.id)}</span>
          </div>
        </td>
        <td class="msg-preview">${escapeHtml(m.content || '(empty)')}</td>
        <td class="tabular">${escapeHtml(formatTime(m.created_at))}</td>
        <td>
          <button type="button" class="danger sm" data-delete-message="${escapeHtml(m.id)}">Delete</button>
        </td>
      </tr>`,
    )
    .join('');

  attachInlineConfirm(tbody, '[data-delete-message]', 'Confirm', async (btn) => {
    setDashboardError(null);
    try {
      await apiFetch(`/admin/api/messages/${encodeURIComponent(btn.dataset.deleteMessage ?? '')}`, {
        method: 'DELETE',
      });
      showToast('Message deleted');
      await loadMessages();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to delete message');
    }
  });
}

// ======================== LIVE VOICE ========================

async function loadVoice(): Promise<void> {
  const data = await apiFetch<{
    voice_states: AdminVoiceStateItem[];
    stage_instances?: AdminStageInstanceItem[];
  }>('/admin/api/voice');
  const tbody = byId('voice-tbody');
  const stagesBody = byId('stages-tbody');
  const stages = data.stage_instances ?? [];

  if (stages.length === 0) {
    stagesBody.innerHTML = '<tr><td colspan="5" class="empty-state">No active stage instances right now.</td></tr>';
  } else {
    stagesBody.innerHTML = stages
      .map(
        (s) => `
        <tr>
          <td><strong>${escapeHtml(s.topic)}</strong></td>
          <td>
            <div class="cell-stack">
              <span>${escapeHtml(s.guild_name ?? s.guild_id)} / #${escapeHtml(s.channel_name ?? s.channel_id)}</span>
              <span class="cell-sub mono">${escapeHtml(s.channel_id)}</span>
            </div>
          </td>
          <td>
            <div class="inline-row">
              <span class="badge ${s.privacy_level === 1 ? 'accent' : ''}">${s.privacy_level === 1 ? 'Public' : 'Guild Only'}</span>
              ${s.discoverable_disabled ? '<span class="badge">Unlisted</span>' : ''}
            </div>
          </td>
          <td class="tabular">${escapeHtml(formatTime(s.created_at))}</td>
          <td>
            <button type="button" class="danger sm" data-end-stage="${escapeHtml(s.channel_id)}">End Stage</button>
          </td>
        </tr>`,
      )
      .join('');

    attachInlineConfirm(stagesBody, '[data-end-stage]', 'Confirm End', async (btn) => {
      setDashboardError(null);
      try {
        const channelId = btn.dataset.endStage ?? '';
        await apiFetch(`/admin/api/voice/stages/${encodeURIComponent(channelId)}`, {
          method: 'DELETE',
        });
        showToast('Stage instance ended');
        await loadVoice();
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to end stage instance');
      }
    });
  }

  if (data.voice_states.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No active voice participants right now.</td></tr>';
    return;
  }

  tbody.innerHTML = data.voice_states
    .map((v) => {
      const flags: string[] = [];
      if (v.mute || v.self_mute) flags.push('<span class="badge warn">Muted</span>');
      if (v.deaf || v.self_deaf) flags.push('<span class="badge warn">Deafened</span>');
      if (v.self_video) flags.push('<span class="badge accent">Video</span>');
      if (v.self_stream) flags.push('<span class="badge ok">Streaming</span>');
      if (v.suppress) flags.push('<span class="badge danger">Suppressed</span>');
      if (flags.length === 0) flags.push('<span class="badge ok">Speaking / Ready</span>');

      const location = v.dm_call
        ? `<span class="badge accent">DM Call</span> <span class="mono">${escapeHtml(v.channel_id)}</span>`
        : `${escapeHtml(v.guild_name ?? v.guild_id ?? '-')} / #${escapeHtml(v.channel_name ?? v.channel_id)}`;

      return `
        <tr>
          <td>
            <div class="cell-stack">
              <strong>${escapeHtml(v.username ?? 'Unknown')}</strong>
              <span class="cell-sub mono">${escapeHtml(v.user_id)}</span>
            </div>
          </td>
          <td>${location}</td>
          <td><div class="inline-row">${flags.join('')}</div></td>
          <td class="tabular">${escapeHtml(formatTime(v.updated_at))}</td>
          <td>
            <div class="inline-row">
              <button type="button" class="secondary sm" data-voice-mute="${escapeHtml(v.user_id)}" data-next-mute="${v.mute ? '0' : '1'}">${v.mute ? 'Unmute' : 'Mute'}</button>
              <button type="button" class="secondary sm" data-voice-deaf="${escapeHtml(v.user_id)}" data-next-deaf="${v.deaf ? '0' : '1'}">${v.deaf ? 'Undeafen' : 'Deafen'}</button>
              <button type="button" class="danger sm" data-disconnect-voice="${escapeHtml(v.user_id)}">Disconnect</button>
            </div>
          </td>
        </tr>`;
    })
    .join('');

  tbody.querySelectorAll<HTMLButtonElement>('[data-voice-mute]').forEach((btn) => {
    btn.onclick = async () => {
      setDashboardError(null);
      try {
        const uid = btn.dataset.voiceMute ?? '';
        const mute = btn.dataset.nextMute === '1';
        await apiFetch(`/admin/api/voice/users/${encodeURIComponent(uid)}`, {
          method: 'PATCH',
          body: JSON.stringify({ mute }),
        });
        showToast(mute ? 'Participant server-muted' : 'Participant unmuted');
        await loadVoice();
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to update voice mute');
      }
    };
  });

  tbody.querySelectorAll<HTMLButtonElement>('[data-voice-deaf]').forEach((btn) => {
    btn.onclick = async () => {
      setDashboardError(null);
      try {
        const uid = btn.dataset.voiceDeaf ?? '';
        const deaf = btn.dataset.nextDeaf === '1';
        await apiFetch(`/admin/api/voice/users/${encodeURIComponent(uid)}`, {
          method: 'PATCH',
          body: JSON.stringify({ deaf }),
        });
        showToast(deaf ? 'Participant server-deafened' : 'Participant undeafened');
        await loadVoice();
      } catch (err) {
        setDashboardError(err instanceof Error ? err.message : 'Failed to update voice deafen');
      }
    };
  });

  attachInlineConfirm(tbody, '[data-disconnect-voice]', 'Confirm', async (btn) => {
    setDashboardError(null);
    try {
      await apiFetch(`/admin/api/voice/users/${encodeURIComponent(btn.dataset.disconnectVoice ?? '')}`, {
        method: 'DELETE',
      });
      showToast('Participant disconnected from voice');
      await loadVoice();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to disconnect voice user');
    }
  });
}

// ======================== BANS ========================

async function loadBans(): Promise<void> {
  const guildId = byId<HTMLInputElement>('bans-guild-id').value.trim();
  const params = new URLSearchParams();
  if (guildId) params.set('guild_id', guildId);
  const query = params.toString();
  const data = await apiFetch<{ bans: AdminBanItem[] }>(`/admin/api/bans${query ? `?${query}` : ''}`);
  const tbody = byId('bans-tbody');

  if (data.bans.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No active guild bans found.</td></tr>';
    return;
  }

  tbody.innerHTML = data.bans
    .map(
      (b) => `
      <tr>
        <td>
          <div class="cell-stack">
            <strong>${escapeHtml(b.username ?? 'Unknown')}</strong>
            <span class="cell-sub mono">${escapeHtml(b.user_id)}</span>
          </div>
        </td>
        <td>
          <div class="cell-stack">
            <span>${escapeHtml(b.guild_name ?? '-')}</span>
            <span class="cell-sub mono">${escapeHtml(b.guild_id)}</span>
          </div>
        </td>
        <td>${escapeHtml(b.reason ?? '-')}</td>
        <td>${escapeHtml(b.banned_by_username ?? b.banned_by ?? '-')}</td>
        <td class="tabular">${escapeHtml(formatTime(b.created_at))}</td>
        <td>
          <button type="button" class="secondary sm" data-unban-guild="${escapeHtml(b.guild_id)}" data-unban-user="${escapeHtml(b.user_id)}">Unban</button>
        </td>
      </tr>`,
    )
    .join('');

  attachInlineConfirm(tbody, '[data-unban-user]', 'Confirm Unban', async (btn) => {
    setDashboardError(null);
    try {
      const gid = btn.dataset.unbanGuild ?? '';
      const uid = btn.dataset.unbanUser ?? '';
      await apiFetch(`/admin/api/bans/${encodeURIComponent(gid)}/${encodeURIComponent(uid)}`, {
        method: 'DELETE',
      });
      showToast('Ban removed');
      await loadBans();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to remove ban');
    }
  });
}

// ======================== AUDIT LOGS ========================

async function loadAuditLogs(): Promise<void> {
  const guildId = byId<HTMLInputElement>('audit-guild-id').value.trim();
  const actionType = byId<HTMLInputElement>('audit-action-type').value.trim();
  const params = new URLSearchParams();
  if (guildId) params.set('guild_id', guildId);
  if (actionType) params.set('action_type', actionType);
  const query = params.toString();

  const data = await apiFetch<{ audit_log_entries: AdminAuditLogItem[] }>(
    `/admin/api/audit-logs${query ? `?${query}` : ''}`,
  );
  const tbody = byId('audit-tbody');

  if (data.audit_log_entries.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-state">No audit log entries found.</td></tr>';
    return;
  }

  tbody.innerHTML = data.audit_log_entries
    .map(
      (entry) => `
      <tr>
        <td class="mono">${escapeHtml(entry.id)}</td>
        <td class="mono">${escapeHtml(entry.guild_id)}</td>
        <td class="tabular"><span class="badge">${entry.action_type}</span></td>
        <td class="mono">${escapeHtml(entry.user_id ?? '-')}</td>
        <td class="mono">${escapeHtml(entry.target_id ?? '-')}</td>
        <td>${escapeHtml(entry.reason ?? '')}</td>
        <td class="tabular">${escapeHtml(formatTime(entry.created_at))}</td>
      </tr>`,
    )
    .join('');
}

// ======================== NAVIGATION & WIRING ========================

async function activateTab(tab: NavTab): Promise<void> {
  activeTab = tab;
  setDashboardError(null);
  closeMobileSidebar();

  document.querySelectorAll<HTMLElement>('.module-view').forEach((el) => {
    el.classList.toggle('hidden', el.id !== `view-${tab}`);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  byId('active-view-title').textContent = TAB_TITLES[tab];

  try {
    if (tab === 'overview') await loadOverview();
    if (tab === 'settings') await loadSettings();
    if (tab === 'users') await loadUsers();
    if (tab === 'guilds') await loadGuilds();
    if (tab === 'invites') await loadInvites();
    if (tab === 'applications') await loadApplications();
    if (tab === 'reports') await loadReports();
    if (tab === 'messages') await loadMessages();
    if (tab === 'voice') await loadVoice();
    if (tab === 'bans') await loadBans();
    if (tab === 'audit') await loadAuditLogs();
  } catch (err) {
    setDashboardError(err instanceof Error ? err.message : 'Failed to load view');
  }
}

function wireDashboardEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      const tab = (btn.dataset.tab ?? 'overview') as NavTab;
      void activateTab(tab);
    };
  });

  byId<HTMLButtonElement>('mobile-menu-btn').onclick = openMobileSidebar;
  byId<HTMLDivElement>('sidebar-backdrop').onclick = closeMobileSidebar;
  byId<HTMLButtonElement>('drawer-close-btn').onclick = closeDrawer;
  byId<HTMLDivElement>('drawer-backdrop').onclick = closeDrawer;
  byId<HTMLButtonElement>('dashboard-error-close').onclick = () => setDashboardError(null);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeDrawer();
      closeMobileSidebar();
    }
  });

  byId<HTMLButtonElement>('logout-btn').onclick = () => {
    setToken(null);
    closeDrawer();
    showView(false);
  };

  // Overview actions
  bindSettingsForm();
  byId<HTMLButtonElement>('refresh-status-btn').onclick = () => void activateTab('overview');

  byId<HTMLButtonElement>('download-backup-btn').onclick = async () => {
    setDashboardError(null);
    try {
      const token = getToken();
      const res = await fetch('/admin/api/backup', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error((errBody as { message?: string }).message ?? `Backup failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      a.href = url;
      a.download = `nanofluxer-backup-${ts}.db`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('SQLite backup downloaded');
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to download backup');
    }
  };

  byId<HTMLButtonElement>('gen-setup-token-btn').onclick = async () => {
    setDashboardError(null);
    try {
      const data = await apiFetch<{ token: string; created_at: string }>('/admin/api/setup-token', {
        method: 'POST',
      });
      const out = byId('setup-token-output');
      out.classList.remove('hidden');
      out.innerHTML = `
        <div class="token-box">
          <code id="generated-setup-token">${escapeHtml(data.token)}</code>
          <button id="copy-setup-token-btn" type="button" class="secondary sm">Copy</button>
        </div>`;
      byId<HTMLButtonElement>('copy-setup-token-btn').onclick = async () => {
        try {
          await navigator.clipboard.writeText(data.token);
          showToast('Setup token copied');
        } catch {
          showToast('Select and copy the token manually', 'neutral');
        }
      };
      showToast('Setup token generated');
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to generate setup token');
    }
  };

  const revokeAllBtn = byId<HTMLButtonElement>('revoke-other-sessions-btn');
  revokeAllBtn.onclick = async () => {
    setDashboardError(null);
    revokeAllBtn.disabled = true;
    try {
      const res = await apiFetch<{ revoked: number }>('/admin/api/sessions/revoke-others', {
        method: 'POST',
      });
      showToast(`Revoked ${res.revoked} other session(s)`);
      await loadOverview();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to revoke other sessions');
    } finally {
      revokeAllBtn.disabled = false;
    }
  };

  byId<HTMLButtonElement>('test-oidc-btn').onclick = async () => {
    setDashboardError(null);
    const out = byId('oidc-test-output');
    out.textContent = 'Testing OIDC discovery...';
    try {
      const res = await apiFetch<{ ok: boolean; issuer: string; authorization_endpoint: string }>('/admin/api/oidc/test', {
        method: 'POST',
      });
      out.textContent = `OK · Issuer: ${res.issuer}`;
      showToast('OIDC discovery succeeded');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OIDC discovery failed';
      out.textContent = msg;
      setDashboardError(msg);
    }
  };

  byId<HTMLFormElement>('test-email-form').onsubmit = async (event) => {
    event.preventDefault();
    setDashboardError(null);
    const to = byId<HTMLInputElement>('test-email-to').value.trim();
    try {
      const res = await apiFetch<{ ok: boolean; driver: string }>('/admin/api/email/test', {
        method: 'POST',
        body: JSON.stringify({ to }),
      });
      showToast(`Test email dispatched via ${res.driver}`);
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to send test email');
    }
  };

  // System DM
  initSystemDm();

  // Users
  byId<HTMLFormElement>('users-search-form').onsubmit = (e) => {
    e.preventDefault();
    void loadUsers();
  };
  byId<HTMLButtonElement>('toggle-create-user-btn').onclick = () => {
    byId('create-user-panel').classList.toggle('hidden');
  };
  byId<HTMLButtonElement>('close-create-user-btn').onclick = () => {
    byId('create-user-panel').classList.add('hidden');
  };
  byId<HTMLFormElement>('create-user-form').onsubmit = async (e) => {
    e.preventDefault();
    setDashboardError(null);
    try {
      await apiFetch('/admin/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: byId<HTMLInputElement>('cu-username').value.trim(),
          email: byId<HTMLInputElement>('cu-email').value.trim(),
          password: byId<HTMLInputElement>('cu-password').value,
          is_instance_admin: byId<HTMLInputElement>('cu-admin').checked,
          email_verified: byId<HTMLInputElement>('cu-verified').checked,
        }),
      });
      byId<HTMLFormElement>('create-user-form').reset();
      byId<HTMLInputElement>('cu-verified').checked = true;
      byId('create-user-panel').classList.add('hidden');
      showToast('User created');
      await loadUsers();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to create user');
    }
  };

  // Guilds
  byId<HTMLFormElement>('guilds-search-form').onsubmit = (e) => {
    e.preventDefault();
    void loadGuilds();
  };

  // Invites
  byId<HTMLFormElement>('invites-filter-form').onsubmit = (e) => {
    e.preventDefault();
    void loadInvites();
  };

  // OAuth2 Applications
  byId<HTMLFormElement>('applications-search-form').onsubmit = (e) => {
    e.preventDefault();
    void loadApplications();
  };
  byId<HTMLButtonElement>('toggle-create-invite-btn').onclick = () => {
    byId('create-invite-panel').classList.toggle('hidden');
  };
  byId<HTMLButtonElement>('close-create-invite-btn').onclick = () => {
    byId('create-invite-panel').classList.add('hidden');
  };
  byId<HTMLFormElement>('create-invite-form').onsubmit = async (e) => {
    e.preventDefault();
    setDashboardError(null);
    try {
      await apiFetch('/admin/api/invites', {
        method: 'POST',
        body: JSON.stringify({
          guild_id: byId<HTMLInputElement>('ci-guild-id').value.trim(),
          max_uses: Number(byId<HTMLInputElement>('ci-max-uses').value || 0),
          max_age_seconds: Number(byId<HTMLInputElement>('ci-max-age').value || 86400),
        }),
      });
      byId('create-invite-panel').classList.add('hidden');
      showToast('Invite generated');
      await loadInvites();
    } catch (err) {
      setDashboardError(err instanceof Error ? err.message : 'Failed to create invite');
    }
  };

  // Reports
  byId<HTMLFormElement>('reports-filter-form').onsubmit = (e) => {
    e.preventDefault();
    void loadReports();
  };
  byId<HTMLSelectElement>('reports-status-filter').onchange = () => {
    if (activeTab === 'reports') void loadReports();
  };

  // Messages
  byId<HTMLFormElement>('messages-search-form').onsubmit = (e) => {
    e.preventDefault();
    void loadMessages();
  };

  // Live Voice
  byId<HTMLButtonElement>('refresh-voice-btn').onclick = () => void loadVoice();

  // Bans
  byId<HTMLFormElement>('bans-filter-form').onsubmit = (e) => {
    e.preventDefault();
    void loadBans();
  };

  // Audit Logs
  byId<HTMLFormElement>('audit-filter-form').onsubmit = (e) => {
    e.preventDefault();
    void loadAuditLogs();
  };
}

async function bootstrap(): Promise<void> {
  wireDashboardEvents();

  // Handle OIDC SSO callback on /admin?code=...&state=...
  const params = new URLSearchParams(window.location.search);
  const ssoCode = params.get('code');
  const ssoState = params.get('state');
  const clientBinding = sessionStorage.getItem(SSO_BINDING_KEY);
  if (ssoCode && ssoState && clientBinding) {
    sessionStorage.removeItem(SSO_BINDING_KEY);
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
      await activateTab('overview');
      showView(true);
      return;
    } catch (err) {
      setToken(null);
      setLoginError(err instanceof Error ? err.message : 'SSO login failed');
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
          setLoginError(null);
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
            sessionStorage.setItem(SSO_BINDING_KEY, startData.client_binding);
            window.location.href = startData.authorization_url;
          } catch (err) {
            setLoginError(err instanceof Error ? err.message : 'SSO start failed');
          }
        };
      }
    }
  } catch {
    // Ignore discovery failure; password login remains available
  }

  byId<HTMLFormElement>('login-form').onsubmit = async (event) => {
    event.preventDefault();
    setLoginError(null);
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
      await activateTab('overview');
      showView(true);
    } catch (err) {
      setToken(null);
      setLoginError(err instanceof Error ? err.message : 'Login failed');
    }
  };

  if (getToken()) {
    try {
      await activateTab('overview');
      showView(true);
      return;
    } catch {
      setToken(null);
    }
  }
  showView(false);
}

void bootstrap();
