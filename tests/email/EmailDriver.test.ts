// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../../src/config/Config';
import {
  createEmailDriver,
  type FetchLike,
  NoopEmailDriver,
  ResendEmailDriver,
  SmtpEmailDriver,
} from '../../src/email/EmailDriver';

describe('EmailDriver', () => {
  test('createEmailDriver returns NoopEmailDriver for driver=none', async () => {
    const cfg = loadConfig({ email: { driver: 'none' } });
    const driver = createEmailDriver(cfg);
    expect(driver).toBeInstanceOf(NoopEmailDriver);
    expect(driver.kind).toBe('none');
    await expect(
      driver.send({
        to: 'alice@example.com',
        subject: 'Hello',
        text: 'Body',
      }),
    ).resolves.toBeUndefined();
  });

  test('createEmailDriver validates required resendApiKey and smtp config', () => {
    const resendMissing = loadConfig({ email: { driver: 'resend' } });
    expect(() => createEmailDriver(resendMissing)).toThrow();

    const smtpMissing = loadConfig({ email: { driver: 'smtp' } });
    expect(() => createEmailDriver(smtpMissing)).toThrow();
  });

  test('ResendEmailDriver posts expected JSON and Bearer token to https://api.resend.com/emails', async () => {
    const captured: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      captured.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ id: 'email_123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const driver = new ResendEmailDriver({
      apiKey: 're_test_secret_key',
      from: 'Nanofluxer <noreply@example.com>',
      fetchFn: mockFetch,
    });

    expect(driver.kind).toBe('resend');
    await driver.send({
      to: 'bob@example.com',
      subject: 'Verify your email',
      text: 'Your code is 123456',
      html: '<p>Your code is <strong>123456</strong></p>',
    });

    expect(captured.length).toBe(1);
    expect(captured[0]?.url).toBe('https://api.resend.com/emails');
    expect(captured[0]?.init.method).toBe('POST');
    const headers = captured[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer re_test_secret_key');
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(captured[0]?.init.body))).toEqual({
      from: 'Nanofluxer <noreply@example.com>',
      to: ['bob@example.com'],
      subject: 'Verify your email',
      text: 'Your code is 123456',
      html: '<p>Your code is <strong>123456</strong></p>',
    });

    const failingFetch: FetchLike = async () =>
      new Response('{"message":"Invalid API key"}', { status: 401 });
    const failingDriver = new ResendEmailDriver({
      apiKey: 're_bad',
      from: 'noreply@example.com',
      fetchFn: failingFetch,
    });
    await expect(
      failingDriver.send({ to: 'bob@example.com', subject: 'Hi', text: 'Test' }),
    ).rejects.toThrow(/401/);
  });

  test('SmtpEmailDriver speaks EHLO, AUTH PLAIN, MAIL FROM, RCPT TO, DATA (with dot-stuffing), and QUIT via Bun.connect', async () => {
    const commands: string[] = [];
    let dataBuffer = '';
    let inData = false;

    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.write('220 localhost ESMTP Mock\r\n');
        },
        data(socket, chunk) {
          const text = Buffer.from(chunk).toString('utf8');
          if (inData) {
            dataBuffer += text;
            if (dataBuffer.includes('\r\n.\r\n')) {
              inData = false;
              socket.write('250 2.0.0 Ok: queued\r\n');
            }
            return;
          }
          const lines = text.split('\r\n').filter((line) => line.length > 0);
          for (const line of lines) {
            commands.push(line);
            const upper = line.toUpperCase();
            if (upper.startsWith('EHLO ')) {
              socket.write('250-localhost\r\n250-SIZE 10485760\r\n250 AUTH PLAIN LOGIN\r\n');
            } else if (upper.startsWith('AUTH PLAIN ')) {
              socket.write('235 2.7.0 Authentication successful\r\n');
            } else if (upper.startsWith('MAIL FROM:')) {
              socket.write('250 2.1.0 Ok\r\n');
            } else if (upper.startsWith('RCPT TO:')) {
              socket.write('250 2.1.5 Ok\r\n');
            } else if (upper === 'DATA') {
              inData = true;
              socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
            } else if (upper === 'QUIT') {
              socket.write('221 2.0.0 Bye\r\n');
              socket.end();
            } else {
              socket.write('502 Command not implemented\r\n');
            }
          }
        },
      },
    });

    try {
      const driver = new SmtpEmailDriver({
        host: '127.0.0.1',
        port: server.port,
        secure: false,
        username: 'smtp-user',
        password: 'smtp-password',
        from: 'noreply@example.com',
        ehloDomain: 'nanofluxer.local',
      });
      expect(driver.kind).toBe('smtp');

      await driver.send({
        to: 'recipient@example.com',
        subject: 'Password Reset',
        text: 'Hello\n.leading-dot-line\nBye',
      });

      const expectedPlain = Buffer.from('\0smtp-user\0smtp-password', 'utf8').toString('base64');
      expect(commands).toEqual([
        'EHLO nanofluxer.local',
        `AUTH PLAIN ${expectedPlain}`,
        'MAIL FROM:<noreply@example.com>',
        'RCPT TO:<recipient@example.com>',
        'DATA',
        'QUIT',
      ]);

      expect(dataBuffer).toContain('From: noreply@example.com\r\n');
      expect(dataBuffer).toContain('To: recipient@example.com\r\n');
      expect(dataBuffer).toContain('Subject: Password Reset\r\n');
      expect(dataBuffer).toContain('\r\n..leading-dot-line\r\n');
      expect(dataBuffer.endsWith('\r\n.\r\n')).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test('SmtpEmailDriver supports AUTH LOGIN when PLAIN is not offered and rejects on SMTP error codes', async () => {
    const commands: string[] = [];
    let authStage = 0;

    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.write('220 localhost ESMTP LoginMock\r\n');
        },
        data(socket, chunk) {
          const lines = Buffer.from(chunk)
            .toString('utf8')
            .split('\r\n')
            .filter((l) => l.length > 0);
          for (const line of lines) {
            commands.push(line);
            const upper = line.toUpperCase();
            if (authStage === 1) {
              authStage = 2;
              socket.write('334 UGFzc3dvcmQ6\r\n');
            } else if (authStage === 2) {
              authStage = 0;
              socket.write('535 5.7.8 Authentication credentials invalid\r\n');
            } else if (upper.startsWith('EHLO ')) {
              socket.write('250-localhost\r\n250 AUTH LOGIN\r\n');
            } else if (upper === 'AUTH LOGIN') {
              authStage = 1;
              socket.write('334 VXNlcm5hbWU6\r\n');
            }
          }
        },
      },
    });

    try {
      const driver = new SmtpEmailDriver({
        host: '127.0.0.1',
        port: server.port,
        secure: false,
        username: 'user1',
        password: 'wrong',
        from: 'noreply@example.com',
      });

      await expect(
        driver.send({ to: 'a@example.com', subject: 'Test', text: 'Body' }),
      ).rejects.toThrow(/535/);

      expect(commands).toEqual([
        'EHLO localhost',
        'AUTH LOGIN',
        Buffer.from('user1').toString('base64'),
        Buffer.from('wrong').toString('base64'),
      ]);
    } finally {
      server.stop(true);
    }
  });

  test('SmtpEmailDriver formats multipart/alternative HTML messages and extracts envelope addresses from display names', async () => {
    const commands: string[] = [];
    let dataBuffer = '';
    let inData = false;

    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.write('220 localhost ESMTP Mock\r\n');
        },
        data(socket, chunk) {
          const text = Buffer.from(chunk).toString('utf8');
          if (inData) {
            dataBuffer += text;
            if (dataBuffer.includes('\r\n.\r\n')) {
              inData = false;
              socket.write('250 2.0.0 Ok\r\n');
            }
            return;
          }
          for (const line of text.split('\r\n').filter((l) => l.length > 0)) {
            commands.push(line);
            const upper = line.toUpperCase();
            if (upper.startsWith('EHLO ')) socket.write('250 localhost\r\n');
            else if (upper.startsWith('MAIL FROM:')) socket.write('250 Ok\r\n');
            else if (upper.startsWith('RCPT TO:')) socket.write('250 Ok\r\n');
            else if (upper === 'DATA') {
              inData = true;
              socket.write('354 End data\r\n');
            } else if (upper === 'QUIT') {
              socket.write('221 Bye\r\n');
              socket.end();
            }
          }
        },
      },
    });

    try {
      const driver = new SmtpEmailDriver({
        host: '127.0.0.1',
        port: server.port,
        secure: false,
        from: 'Nanofluxer <noreply@example.com>',
      });

      await driver.send({
        to: 'Alice <alice@example.com>',
        subject: 'Welcome',
        text: 'Plain body',
        html: '<p>HTML body</p>',
      });

      expect(commands).toContain('MAIL FROM:<noreply@example.com>');
      expect(commands).toContain('RCPT TO:<alice@example.com>');
      expect(dataBuffer).toContain('Content-Type: multipart/alternative;');
      expect(dataBuffer).toContain('Plain body');
      expect(dataBuffer).toContain('<p>HTML body</p>');
    } finally {
      server.stop(true);
    }
  });

  test('SmtpEmailDriver rejects promptly without hanging on premature close during STARTTLS or secure TLS handshake', async () => {
    const startTlsDropServer = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.write('220 localhost ESMTP StartTlsDrop\r\n');
        },
        data(socket, chunk) {
          const text = Buffer.from(chunk).toString('utf8');
          if (text.toUpperCase().startsWith('EHLO ')) {
            socket.write('250-localhost\r\n250 STARTTLS\r\n');
          } else if (text.toUpperCase().startsWith('STARTTLS')) {
            socket.write('220 Ready to start TLS\r\n');
            // Drop TCP socket immediately before completing TLS handshake
            socket.end();
          }
        },
      },
    });

    const implicitTlsDropServer = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          // Close immediately on implicit TLS connection without sending TLS ServerHello
          socket.end();
        },
        data() {
          // Required by Bun.listen
        },
      },
    });

    try {
      const startTlsDriver = new SmtpEmailDriver({
        host: '127.0.0.1',
        port: startTlsDropServer.port,
        secure: false,
        from: 'noreply@example.com',
        rejectUnauthorized: false,
        timeoutMs: 1000,
      });

      await expect(
        startTlsDriver.send({ to: 'a@example.com', subject: 'Test', text: 'Body' }),
      ).rejects.toThrow(/closed|TLS|handshake|error/i);

      const implicitTlsDriver = new SmtpEmailDriver({
        host: '127.0.0.1',
        port: implicitTlsDropServer.port,
        secure: true,
        from: 'noreply@example.com',
        rejectUnauthorized: false,
        timeoutMs: 1000,
      });

      await expect(
        implicitTlsDriver.send({ to: 'a@example.com', subject: 'Test', text: 'Body' }),
      ).rejects.toThrow(/closed|TLS|handshake|error|ECONNRESET|reset/i);
    } finally {
      startTlsDropServer.stop(true);
      implicitTlsDropServer.stop(true);
    }
  });

  test('SmtpEmailDriver rejects promptly when socket drops mid-DATA write', async () => {
    const midDataDropServer = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.write('220 localhost ESMTP MidDataDrop\r\n');
        },
        data(socket, chunk) {
          const text = Buffer.from(chunk).toString('utf8');
          const upper = text.toUpperCase();
          if (upper.startsWith('EHLO ')) socket.write('250 localhost\r\n');
          else if (upper.startsWith('MAIL FROM:')) socket.write('250 Ok\r\n');
          else if (upper.startsWith('RCPT TO:')) socket.write('250 Ok\r\n');
          else if (upper === 'DATA\r\n') {
            socket.write('354 Start mail input\r\n');
          } else {
            // Drop abruptly as message body starts arriving
            socket.end();
          }
        },
      },
    });

    try {
      const driver = new SmtpEmailDriver({
        host: '127.0.0.1',
        port: midDataDropServer.port,
        secure: false,
        from: 'noreply@example.com',
        timeoutMs: 1000,
      });

      await expect(
        driver.send({ to: 'a@example.com', subject: 'Test', text: 'A'.repeat(4096) }),
      ).rejects.toThrow(/closed|SMTP/i);
    } finally {
      midDataDropServer.stop(true);
    }
  });
});
