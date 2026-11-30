// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from 'node:crypto';
import type { Socket, SocketHandler } from 'bun';
import type { AppConfig } from '../config/Config';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  from?: string;
}

export interface EmailDriver {
  readonly kind: 'none' | 'resend' | 'smtp';
  send(msg: EmailMessage): Promise<void>;
}

/** No-op email driver used when `email.driver === 'none'`. */
export class NoopEmailDriver implements EmailDriver {
  readonly kind = 'none' as const;

  async send(_msg: EmailMessage): Promise<void> {
    // Intentionally a no-op when email delivery is disabled.
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ResendEmailDriverOptions {
  apiKey: string;
  from: string;
  fetchFn?: FetchLike;
  apiBaseUrl?: string;
}

/** Transactional email driver backed by Resend's HTTP API using native fetch(). */
export class ResendEmailDriver implements EmailDriver {
  readonly kind = 'resend' as const;
  private readonly apiKey: string;
  private readonly from: string;
  private readonly fetchFn: FetchLike;
  private readonly apiBaseUrl: string;

  constructor(options: ResendEmailDriverOptions) {
    if (!options.apiKey) {
      throw new Error('ResendEmailDriver requires an apiKey');
    }
    this.apiKey = options.apiKey;
    this.from = options.from;
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.resend.com').replace(/\/+$/, '');
  }

  async send(msg: EmailMessage): Promise<void> {
    const payload: Record<string, unknown> = {
      from: msg.from ?? this.from,
      to: [msg.to],
      subject: msg.subject,
      text: msg.text,
    };
    if (msg.html !== undefined) {
      payload.html = msg.html;
    }

    const response = await this.fetchFn(`${this.apiBaseUrl}/emails`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`Resend API error (${response.status}): ${errorText || response.statusText}`);
    }
  }
}

export interface SmtpEmailDriverOptions {
  host: string;
  port: number;
  secure: boolean;
  username?: string;
  password?: string;
  from: string;
  ehloDomain?: string;
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
}

interface SmtpResponse {
  code: number;
  lines: string[];
  message: string;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeEnvelopeAddress(address: string): string {
  const trimmed = address.trim();
  const angleMatch = trimmed.match(/<([^<>]+)>/);
  const bare = (angleMatch ? angleMatch[1] : trimmed).replace(/[\r\n<>]/g, '').trim();
  if (!bare || !bare.includes('@')) {
    throw new Error(`Invalid SMTP email address: ${address}`);
  }
  return bare;
}

function extractDomain(address: string): string {
  const at = address.lastIndexOf('@');
  if (at === -1) return 'localhost';
  const domain = address.slice(at + 1).replace(/[^a-zA-Z0-9.-]/g, '');
  return domain || 'localhost';
}

function dotStuffAndNormalizeCrlf(input: string): string {
  const normalized = input.replace(/\r?\n/g, '\r\n');
  return normalized
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

function buildMimeMessage(fromHeader: string, toHeader: string, msg: EmailMessage): string {
  const safeFrom = sanitizeHeaderValue(fromHeader);
  const safeTo = sanitizeHeaderValue(toHeader);
  const safeSubject = sanitizeHeaderValue(msg.subject);
  const domain = extractDomain(sanitizeEnvelopeAddress(safeFrom));
  const messageId = `<${randomUUID()}@${domain}>`;
  const dateHeader = new Date().toUTCString();

  const headers = [
    `From: ${safeFrom}`,
    `To: ${safeTo}`,
    `Subject: ${safeSubject}`,
    `Date: ${dateHeader}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
  ];

  if (msg.html !== undefined) {
    const boundary = `----=_Part_${randomUUID().replace(/-/g, '')}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const body = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      msg.text,
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      msg.html,
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return `${headers.join('\r\n')}\r\n\r\n${dotStuffAndNormalizeCrlf(body)}`;
  }

  headers.push('Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit');
  return `${headers.join('\r\n')}\r\n\r\n${dotStuffAndNormalizeCrlf(msg.text)}`;
}

function parseEhloCapabilities(lines: string[]): Set<string> {
  const caps = new Set<string>();
  for (const line of lines.slice(1)) {
    const text = line.slice(4).trim().toUpperCase();
    if (!text) continue;
    const parts = text.split(/\s+/);
    caps.add(parts[0]!);
    if (parts[0] === 'AUTH') {
      for (const mech of parts.slice(1)) {
        caps.add(`AUTH:${mech}`);
      }
    }
  }
  return caps;
}

class SmtpConnection {
  private socket: Socket<undefined> | null = null;
  private readonly replacedSockets = new WeakSet<Socket<undefined>>();
  private buffer = '';
  private pendingLines: string[] = [];
  private completedResponses: SmtpResponse[] = [];
  private waiter: {
    resolve: (res: SmtpResponse) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private drainWaiter: {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private handshakeWaiter: {
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private closed = false;
  private fatalError: Error | null = null;

  constructor(private readonly timeoutMs: number) {}

  private createHandler(): SocketHandler<undefined> {
    return {
      data: (sock, chunk) => {
        if (this.replacedSockets.has(sock)) return;
        this.onData(Buffer.from(chunk).toString('utf8'));
      },
      drain: (sock) => {
        if (this.replacedSockets.has(sock)) return;
        const waiter = this.drainWaiter;
        this.drainWaiter = null;
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve();
        }
      },
      handshake: (sock, success, authorizationError) => {
        if (this.replacedSockets.has(sock)) return;
        const waiter = this.handshakeWaiter;
        this.handshakeWaiter = null;
        if (!waiter) return;
        clearTimeout(waiter.timer);
        if (!success || authorizationError) {
          waiter.reject(authorizationError ?? new Error('SMTP TLS handshake failed'));
        } else {
          waiter.resolve();
        }
      },
      error: (sock, err) => {
        if (this.replacedSockets.has(sock)) return;
        this.fail(err);
      },
      close: (sock, err) => {
        if (this.replacedSockets.has(sock)) return;
        this.closed = true;
        this.fail(err ?? new Error('SMTP connection closed unexpectedly'));
      },
      timeout: (sock) => {
        if (this.replacedSockets.has(sock)) return;
        this.fail(new Error('SMTP socket timed out'));
      },
    };
  }

  async connect(host: string, port: number, secure: boolean, rejectUnauthorized: boolean): Promise<void> {
    this.socket = await Bun.connect({
      hostname: host,
      port,
      tls: secure ? { serverName: host, rejectUnauthorized } : undefined,
      socket: this.createHandler(),
    });
  }

  async upgradeTls(host: string, rejectUnauthorized: boolean): Promise<void> {
    if (!this.socket || this.closed) {
      throw new Error('Cannot upgrade closed SMTP socket');
    }
    const previousSocket = this.socket;
    this.replacedSockets.add(previousSocket);
    this.buffer = '';
    this.pendingLines = [];
    const handshakePromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handshakeWaiter = null;
        reject(new Error(`SMTP TLS handshake timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.handshakeWaiter = { resolve, reject, timer };
    });
    const [_raw, tlsSocket] = previousSocket.upgradeTLS({
      tls: { serverName: host, rejectUnauthorized },
      socket: this.createHandler(),
    });
    this.socket = tlsSocket;
    await handshakePromise;
  }

  private fail(err: Error): void {
    this.fatalError = err;
    if (this.waiter) {
      const { reject, timer } = this.waiter;
      this.waiter = null;
      clearTimeout(timer);
      reject(err);
    }
    if (this.handshakeWaiter) {
      const { reject, timer } = this.handshakeWaiter;
      this.handshakeWaiter = null;
      clearTimeout(timer);
      reject(err);
    }
    if (this.drainWaiter) {
      const { reject, timer } = this.drainWaiter;
      this.drainWaiter = null;
      clearTimeout(timer);
      reject(err);
    }
  }

  private onData(text: string): void {
    this.buffer += text;
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIndex + 1);
      this.pendingLines.push(rawLine);

      const match = rawLine.match(/^(\d{3})([ -])(.*)$/);
      if (match && match[2] === ' ') {
        const res: SmtpResponse = {
          code: Number(match[1]),
          lines: this.pendingLines,
          message: this.pendingLines.join('\n'),
        };
        this.pendingLines = [];
        if (this.waiter) {
          const { resolve, timer } = this.waiter;
          this.waiter = null;
          clearTimeout(timer);
          resolve(res);
        } else {
          this.completedResponses.push(res);
        }
      }
      newlineIndex = this.buffer.indexOf('\n');
    }
  }

  async readResponse(expectedCodes: number[]): Promise<SmtpResponse> {
    let res: SmtpResponse;
    if (this.completedResponses.length > 0) {
      res = this.completedResponses.shift()!;
    } else if (this.fatalError) {
      throw this.fatalError;
    } else if (this.closed) {
      throw new Error('SMTP connection closed unexpectedly');
    } else {
      res = await new Promise<SmtpResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiter = null;
          reject(new Error(`SMTP response timed out after ${this.timeoutMs}ms`));
        }, this.timeoutMs);
        this.waiter = { resolve, reject, timer };
      });
    }

    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP error ${res.code}: ${res.message}`);
    }
    return res;
  }

  async writeAll(payload: string): Promise<void> {
    if (!this.socket || this.closed) {
      throw this.fatalError ?? new Error('SMTP socket is not writable');
    }
    const bytes = Buffer.from(payload, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      if (!this.socket || this.closed) {
        throw this.fatalError ?? new Error('SMTP connection closed mid-write');
      }
      const written = this.socket.write(bytes.subarray(offset));
      if (written < 0) {
        throw new Error('SMTP socket write failed');
      }
      if (written > 0) {
        offset += written;
      } else {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.drainWaiter = null;
            reject(new Error(`SMTP write timed out after ${this.timeoutMs}ms`));
          }, this.timeoutMs);
          this.drainWaiter = { resolve, reject, timer };
        });
      }
    }
  }

  async command(line: string, expectedCodes: number[]): Promise<SmtpResponse> {
    const clean = line.replace(/[\r\n]/g, '');
    await this.writeAll(`${clean}\r\n`);
    return this.readResponse(expectedCodes);
  }

  close(): void {
    this.closed = true;
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      this.waiter = null;
    }
    if (this.handshakeWaiter) {
      clearTimeout(this.handshakeWaiter.timer);
      this.handshakeWaiter = null;
    }
    if (this.drainWaiter) {
      clearTimeout(this.drainWaiter.timer);
      this.drainWaiter = null;
    }
    const active = this.socket;
    this.socket = null;
    active?.end();
  }
}

/** Zero-dependency SMTP email driver built on Bun.connect (TLS + STARTTLS + AUTH PLAIN/LOGIN). */
export class SmtpEmailDriver implements EmailDriver {
  readonly kind = 'smtp' as const;
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly username?: string;
  private readonly password?: string;
  private readonly from: string;
  private readonly ehloDomain: string;
  private readonly rejectUnauthorized: boolean;
  private readonly timeoutMs: number;

  constructor(options: SmtpEmailDriverOptions) {
    this.host = options.host;
    this.port = options.port;
    this.secure = options.secure;
    this.username = options.username;
    this.password = options.password;
    this.from = options.from;
    this.ehloDomain = sanitizeHeaderValue(options.ehloDomain ?? 'localhost');
    this.rejectUnauthorized = options.rejectUnauthorized ?? true;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async send(msg: EmailMessage): Promise<void> {
    const fromHeader = msg.from ?? this.from;
    const envelopeFrom = sanitizeEnvelopeAddress(fromHeader);
    const envelopeTo = sanitizeEnvelopeAddress(msg.to);
    const mimeBody = buildMimeMessage(fromHeader, msg.to, msg);

    const conn = new SmtpConnection(this.timeoutMs);
    try {
      await conn.connect(this.host, this.port, this.secure, this.rejectUnauthorized);
      await conn.readResponse([220]);

      let ehlo = await conn.command(`EHLO ${this.ehloDomain}`, [250]);
      let caps = parseEhloCapabilities(ehlo.lines);

      if (!this.secure && caps.has('STARTTLS')) {
        await conn.command('STARTTLS', [220]);
        await conn.upgradeTls(this.host, this.rejectUnauthorized);
        ehlo = await conn.command(`EHLO ${this.ehloDomain}`, [250]);
        caps = parseEhloCapabilities(ehlo.lines);
      }

      if (this.username !== undefined && this.password !== undefined) {
        await this.authenticate(conn, caps, this.username, this.password);
      }

      await conn.command(`MAIL FROM:<${envelopeFrom}>`, [250]);
      await conn.command(`RCPT TO:<${envelopeTo}>`, [250, 251]);
      await conn.command('DATA', [354]);
      await conn.writeAll(`${mimeBody}\r\n.\r\n`);
      await conn.readResponse([250]);

      await conn.command('QUIT', [221, 250]).catch(() => undefined);
    } finally {
      conn.close();
    }
  }

  private async authenticate(
    conn: SmtpConnection,
    caps: Set<string>,
    username: string,
    password: string,
  ): Promise<void> {
    if (caps.has('AUTH:PLAIN') || !caps.has('AUTH:LOGIN')) {
      const token = Buffer.from(`\0${username}\0${password}`, 'utf8').toString('base64');
      await conn.command(`AUTH PLAIN ${token}`, [235]);
      return;
    }

    await conn.command('AUTH LOGIN', [334]);
    await conn.command(Buffer.from(username, 'utf8').toString('base64'), [334]);
    await conn.command(Buffer.from(password, 'utf8').toString('base64'), [235]);
  }
}

/** Instantiates the configured EmailDriver from AppConfig (`none` | `resend` | `smtp`). */
export function createEmailDriver(cfg: AppConfig): EmailDriver {
  switch (cfg.email.driver) {
    case 'none':
      return new NoopEmailDriver();
    case 'resend': {
      if (!cfg.email.resendApiKey) {
        throw new Error('email.resendApiKey is required when email.driver is "resend"');
      }
      return new ResendEmailDriver({
        apiKey: cfg.email.resendApiKey,
        from: cfg.email.from,
      });
    }
    case 'smtp': {
      if (!cfg.email.smtp) {
        throw new Error('email.smtp configuration is required when email.driver is "smtp"');
      }
      return new SmtpEmailDriver({
        host: cfg.email.smtp.host,
        port: cfg.email.smtp.port,
        secure: cfg.email.smtp.secure,
        username: cfg.email.smtp.username,
        password: cfg.email.smtp.password,
        from: cfg.email.from,
      });
    }
  }
}
