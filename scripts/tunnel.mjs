/**
 * Tunnel supervisor for the Relay ingress.
 *
 * A cloudflared quick tunnel gets a **new hostname every restart**. That used to
 * mean editing .env and restarting two processes, and every provider webhook
 * silently 404ing in between.
 *
 * This script owns the tunnel: it starts cloudflared, reads the hostname it is
 * given, and writes it to `.public-url`. Relay resolves its public base from
 * that file on every use, so the Channels card and any webhook registration
 * follow automatically — no restart, no stale URL.
 *
 * What it cannot fix: the URL configured inside a provider dashboard (e.g.
 * LoopMessage's Sandbox Webhook URL) still has to be re-pasted when the
 * hostname changes. Nothing on our side can reach into their settings.
 *
 *   npm run tunnel:ingress
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const port = process.env.INGRESS_PORT ?? '4000';
const binary = process.env.CLOUDFLARED ?? join(root, '.tools', 'cloudflared.exe');
const urlFile = join(root, '.public-url');
const hostPattern = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

let currentUrl = null;
let attempts = 0;

function start() {
  attempts += 1;
  console.log(`[tunnel] starting cloudflared → http://localhost:${port} (attempt ${attempts})`);

  const child = spawn(
    binary,
    ['tunnel', '--url', `http://localhost:${port}`, '--no-autoupdate', '--protocol', 'http2'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const inspect = (chunk) => {
    const match = chunk.toString().match(hostPattern);
    if (!match || match[0] === currentUrl) return;

    currentUrl = match[0];
    writeFileSync(urlFile, `${currentUrl}\n`, 'utf8');

    console.log(`[tunnel] public URL: ${currentUrl}`);
    console.log('[tunnel] written to .public-url — Relay picks it up without a restart.');
    console.log('[tunnel] re-paste this URL into any provider dashboard that calls Relay.');
  };

  child.stdout.on('data', inspect);
  child.stderr.on('data', inspect);

  child.on('error', (error) => {
    console.error(`[tunnel] could not start cloudflared: ${error.message}`);
  });

  child.on('exit', (code) => {
    console.log(`[tunnel] cloudflared exited (${code ?? 'signal'}); restarting in 5s`);
    setTimeout(start, 5_000);
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`[tunnel] ${signal} — stopping`);
    process.exit(0);
  });
}

start();
