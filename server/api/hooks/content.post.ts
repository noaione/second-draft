import { createHmac, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join } from 'node:path';

/**
 * GitHub webhook receiver that pulls the content repo on the server.
 *
 * Replaces the old "CI SSHes into the box and runs git pull" deploy step.
 * Configure on the CONTENT repository (not this one):
 *   Payload URL: https://<host>/api/hooks/content
 *   Content type: application/json
 *   Secret: $CONTENT_HOOK_SECRET
 *   Events: push only
 */

const MIN_SECRET_LENGTH = 16;
const GIT_TIMEOUT_MS = 60_000;

interface PullResult {
  updated: boolean;
  head: string;
}

let inflightPull: Promise<PullResult> | null = null;

function git(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { timeout: GIT_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || '').trim() || error.message;
        reject(new Error(`git ${args.join(' ')} failed: ${detail}`));
        return;
      }
      resolve(String(stdout).trim());
    });
  });
}

function isValidSignature(payload: string, header: string | undefined, secret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;

  const expected = `sha256=${createHmac('sha256', secret).update(payload, 'utf-8').digest('hex')}`;
  const actualBuf = Buffer.from(header, 'utf-8');
  const expectedBuf = Buffer.from(expected, 'utf-8');

  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

async function pullContentRepo(contentDir: string): Promise<PullResult> {
  const before = await git(['-C', contentDir, 'rev-parse', 'HEAD']);
  await git(['-C', contentDir, 'pull', '--ff-only']);
  const head = await git(['-C', contentDir, 'rev-parse', 'HEAD']);
  return { updated: before !== head, head };
}

export default defineEventHandler(async (event) => {
  const secret = process.env.CONTENT_HOOK_SECRET ?? '';
  if (secret.length < MIN_SECRET_LENGTH) {
    // Fail closed: never accept unsigned pulls, and make the misconfiguration loud.
    throw createError({
      statusCode: 503,
      message: 'Content hook is not configured (CONTENT_HOOK_SECRET missing)',
    });
  }

  const payload = (await readRawBody(event, 'utf-8')) ?? '';
  if (!isValidSignature(payload, getHeader(event, 'x-hub-signature-256'), secret)) {
    throw createError({ statusCode: 401, message: 'Invalid signature' });
  }

  const githubEvent = getHeader(event, 'x-github-event');
  if (githubEvent === 'ping') {
    return { ok: true, ping: true };
  }
  if (githubEvent && githubEvent !== 'push') {
    return { ok: true, skipped: githubEvent };
  }

  // Coalesce concurrent deliveries into a single pull.
  if (!inflightPull) {
    // `content-store.ts` reads from `process.cwd()/content`, so resolve it the
    // same way the app does instead of trusting a build-time absolute path.
    const contentDir = join(process.cwd(), 'content');
    inflightPull = pullContentRepo(contentDir).finally(() => {
      inflightPull = null;
    });
  }

  const result = await inflightPull;
  return { ok: true, ...result };
});
