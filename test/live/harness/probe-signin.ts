// The sign-in probe: does X grant an upload to a token that has the `media` scope and not
// `media.write`, and what does revoking one token do to the other? Owned by the live-test slice;
// the rules of harness/probes.ts apply.
//
// The tokens it asks about are its own. It runs one more sign-in, which the human approves in the
// browser, keeps that pair in memory and revokes it on every way out. The stored sign-in is only
// read at the end, to see whether it outlived the revocations. No token is ever printed: the
// OAuth answers are logged as a status and an error code, never as a body.

import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { REVOKE_ENDPOINT_PATH } from '../../../src/cli/revoke.js';
import { createSystemBrowserOpener } from '../../../src/cli/authorize.js';
import { TOKEN_ENDPOINT_PATH } from '../../../src/api/oauth2/index.js';
import {
  DEFAULT_CALLBACK_TIMEOUT_MS,
  createFetchTokenExchangeHttp,
  createNodeLoopbackListen,
  runLoopbackSignIn,
  sanitizeOAuthCode,
} from '../../../src/api/oauth2/signin.js';
import type { LoopbackListen, TokenEndpointResponse } from '../../../src/api/oauth2/signin.js';
import { getMe } from '../../../src/api/endpoints/users.js';
import { XError } from '../../../src/core/errors.js';
import type { Dispatcher, TokenPair } from '../../../src/core/ports.js';
import { SIGN_IN_PORT } from '../../../src/mcp/compose.js';

import { withCleanup } from './cleanup.js';
import { createProber, signedInId, uploadPng } from './probes.js';
import type { Prober } from './probes.js';
import type { LiveSpendGuard } from './spend.js';

export interface SignInProbeOptions {
  /** The handle from X_MCP_LIVE_ACCOUNT. */
  readonly account: string | undefined;
  readonly guard: LiveSpendGuard;
  /** Test-only: an undici `MockAgent`. */
  readonly dispatcher?: Dispatcher;
  /** Test-only seams of the browser sign-in; the defaults are the real ones. */
  readonly listen?: LoopbackListen;
  readonly openBrowser?: (url: string) => Promise<boolean>;
  /** `keepAlive: false` lets the process end while the wait is still running. */
  readonly wait?: (ms: number, keepAlive: boolean) => Promise<void>;
}

/** The scope under test, then the one the server asks for today. */
const UPLOAD_SCOPES = ['media', 'media.write'] as const;

/** How long a revocation gets to reach the API before it is asked about. */
const SETTLE_MS = 5000;

function oauthErrorCode(body: unknown): string {
  const code = (body as { error?: unknown } | undefined)?.error;
  return typeof code === 'string' ? sanitizeOAuthCode(code) : 'no error code';
}

/** Sign in with `media`, upload, then revoke the pair step by step and ask what still works. */
export async function runSignInProbes(prober: Prober, options: SignInProbeOptions): Promise<void> {
  const { config, log } = prober;
  const { guard, dispatcher } = options;
  const listen = options.listen ?? createNodeLoopbackListen();
  const openBrowser = options.openBrowser ?? createSystemBrowserOpener();
  const wait = options.wait ?? ((ms, keepAlive) => delay(ms, undefined, { ref: keepAlive }));
  const { clientId, clientSecret } = config.oauth2;
  if (clientId === undefined) throw new Error('X_MCP_CLIENT_ID is not set');
  const http = createFetchTokenExchangeHttp(dispatcher);
  const tokenUrl = new URL(TOKEN_ENDPOINT_PATH, config.baseUrl).toString();
  const charge = (label: string): void => {
    guard.authorize({ tool: `harness:${label}`, units: 1, cost: { class: 'local' } });
  };

  /** One form POST to an OAuth endpoint. A 5xx is no answer, as in the prober. */
  async function oauthPost(
    label: string,
    path: string,
    form: Readonly<Record<string, string>>,
  ): Promise<TokenEndpointResponse> {
    charge(label);
    const basic = Buffer.from(`${clientId ?? ''}:${clientSecret ?? ''}`).toString('base64');
    const answer = await http(
      new URL(path, config.baseUrl).toString(),
      { ...form, client_id: clientId ?? '' },
      clientSecret === undefined ? {} : { authorization: `Basic ${basic}` },
    );
    if (answer.status >= 500) throw new Error(`${label}: HTTP ${String(answer.status)}`);
    const accepted = answer.status < 300;
    log(
      `probe ${label}: ${accepted ? 'ACCEPTED' : 'REFUSED'} ${String(answer.status)}` +
        (accepted ? '' : ` — ${oauthErrorCode(answer.body)}`),
    );
    return answer;
  }

  async function revoke(label: string, token: string): Promise<void> {
    const { status, body } = await oauthPost(label, REVOKE_ENDPOINT_PATH, { token });
    if (status >= 300 || (body as { revoked?: unknown } | undefined)?.revoked === false) {
      throw new Error(`${label}: X did not confirm it`);
    }
  }

  /** One browser sign-in. Undefined when X or the human refused it, or nobody answered. */
  async function signIn(uploadScope: string): Promise<TokenPair | undefined> {
    const label = `sign-in with the ${uploadScope} scope`;
    charge(label);
    try {
      const { pair, scope } = await runLoopbackSignIn(
        {
          oauth: {
            clientId: clientId ?? '',
            ...(clientSecret !== undefined ? { clientSecret } : {}),
            scopes: ['tweet.read', 'users.read', uploadScope, 'offline.access'],
            tokenUrl,
          },
          http,
          clock: { now: () => Date.now() },
          random: {
            float: () => Math.random(),
            uuid: () => randomUUID(),
            bytes: (n) => new Uint8Array(randomBytes(n)),
          },
          listen,
        },
        {
          port: SIGN_IN_PORT,
          bindHint: 'Stop the program that uses it and run the probe again',
          returnTo: 'the terminal',
          present: async (url) => {
            log(`${label}: approve it in the browser, signed in as the dedicated account:`);
            log(`  ${url}`);
            await openBrowser(url).catch(() => false);
            await wait(DEFAULT_CALLBACK_TIMEOUT_MS, false);
            throw new Error('nobody answered in the browser');
          },
        },
      );
      log(`probe ${label}: ACCEPTED — granted scopes: ${scope ?? '(not reported)'}`);
      return pair;
    } catch (err) {
      // A port in use or a dead connection is not an answer about the scope.
      if (XError.is(err) && err.kind !== 'auth') throw err;
      log(`probe ${label}: NOT GRANTED — ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  await withCleanup(
    async (scope) => {
      /** Tokens not known to be revoked yet, with the name each one is reported under. */
      const live = new Map<string, string>();
      const hold = (pair: TokenPair, name: string): void => {
        live.set(pair.access_token, `${name} access token`);
        if (pair.refresh_token !== undefined) {
          live.set(pair.refresh_token, `${name} refresh token`);
        }
      };
      const revokeHeld = async (token: string): Promise<void> => {
        await revoke(`revoke the ${live.get(token) ?? 'token'}`, token);
        live.delete(token);
      };
      scope.defer('revoke the tokens of the probe sign-in', async () => {
        const failures: string[] = [];
        for (const token of [...live.keys()]) {
          await revokeHeld(token).catch((err: unknown) => {
            failures.push(err instanceof Error ? err.message : String(err));
          });
        }
        if (failures.length > 0) {
          throw new Error(
            `${failures.join('; ')} — remove the app on X under Settings, Connected apps`,
          );
        }
      });

      let pair: TokenPair | undefined;
      for (const uploadScope of UPLOAD_SCOPES) {
        pair = await signIn(uploadScope);
        if (pair !== undefined) {
          hold(pair, 'probe');
          break;
        }
      }
      if (pair === undefined) throw new Error('neither sign-in was granted; nothing was probed');

      // The pair is sent as a plain bearer: a refresh or a retry would hide the answers.
      const own = createProber({
        config: { ...config, authMode: 'app-only', bearerToken: pair.access_token },
        guard,
        log,
        ...(dispatcher !== undefined ? { dispatcher } : {}),
      });
      await signedInId(own, options.account);
      await uploadPng(own, 'tweet_image');

      const { access_token: access, refresh_token: refresh } = pair;
      if (refresh === undefined) {
        log('no refresh token was issued: the questions about revoking it are SKIPPED');
      } else {
        await revokeHeld(refresh);
        await wait(SETTLE_MS, true);
        const after = await own.probe(
          'access token after its refresh token was revoked',
          { class: 'r:user' },
          getMe,
        );
        log(`revoking the refresh token ${after.ok ? 'LEAVES' : 'ENDS'} the access token`);
        const renewed = await oauthPost('refresh with the revoked token', TOKEN_ENDPOINT_PATH, {
          grant_type: 'refresh_token',
          refresh_token: refresh,
        });
        const fresh = renewed.body as Partial<TokenPair> | undefined;
        if (renewed.status < 300 && typeof fresh?.access_token === 'string') {
          hold({ ...pair, ...fresh, access_token: fresh.access_token }, 'renewed');
        }
      }
      await revokeHeld(access);
      await wait(SETTLE_MS, true);
      await own.probe('access token after it was revoked', { class: 'r:user' }, getMe);

      const stored = await prober.probe('the stored sign-in', { class: 'r:user' }, getMe);
      log(
        stored.ok
          ? 'the stored sign-in still works'
          : 'the stored sign-in no longer works: run `npx x-mcp-ai authorize` again',
      );
    },
    { log },
  );
}
