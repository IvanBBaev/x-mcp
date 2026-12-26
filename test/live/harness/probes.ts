// One-off questions about how the X API behaves, asked with real requests. Owned by the
// live-test slice.
//
// A probe is not a test of this server. Its product is a printed ANSWER — accepted or
// refused, and with which body — so a refusal by X is a finding that is logged and does not
// fail the run. What does fail the run: a request that got no usable answer (network error,
// 5xx), a refused spend, and a cleanup that did not go through.
//
// The probes send requests the shipped tools cannot (another field parameter, a direct-message
// delete), so they call the endpoints directly and never pass the server's policy or budget.
// Two things stand in for those: the gate checks the policy cells each tier needs
// (harness/gate.ts), and every request here is authorized on the live spend guard BEFORE it is
// sent. test/live/probes.test.ts drives all of it offline, the refusals included, and pins the
// worst case under both caps.

import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

import { sendDmToParticipant } from '../../../src/api/endpoints/dm.js';
import { createLike, deleteLike } from '../../../src/api/endpoints/engagement.js';
import { createFollow, deleteFollow, searchUsers } from '../../../src/api/endpoints/graph.js';
import {
  appendSegment,
  finalizeUpload,
  initializeUpload,
} from '../../../src/api/endpoints/media.js';
import type { MediaCategory } from '../../../src/api/endpoints/media.js';
import { createPost, deletePost } from '../../../src/api/endpoints/posts.js';
import { getMe } from '../../../src/api/endpoints/users.js';
import { mapHttpError } from '../../../src/api/errors.js';
import type { ErrorMapper } from '../../../src/api/http.js';
import {
  INTERACTION_DELETE_USD,
  POST_DELETE_USD,
  USER_INTERACTION_CREATE_USD,
} from '../../../src/core/budget.js';
import type { ResolvedCost } from '../../../src/core/budget.js';
import type { Config } from '../../../src/core/config.js';
import type { Dispatcher } from '../../../src/core/ports.js';
import type { EndpointInvoker } from '../../../src/core/tooldef.js';

import { assertDedicatedAccount } from './account.js';
import { headersToRecord } from './capture.js';
import type { RawRejection } from './capture.js';
import { withCleanup } from './cleanup.js';
import type { CleanupScope } from './cleanup.js';
import { shapeOf } from './drift.js';
import { createLiveInvoker, openLiveSession } from './session.js';
import type { LiveSessionOptions } from './session.js';
import type { LiveSpendGuard } from './spend.js';

/** What X answered: a success envelope, or a 4xx recorded verbatim (headers redacted). */
export type ProbeOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly rejection: RawRejection };

export interface ProbeOptions {
  /** Print the response body as well as its shape. Only for answers about the own account. */
  readonly showBody?: boolean;
}

type Send<T> = (http: EndpointInvoker) => Promise<T>;

export interface Prober {
  readonly config: Config;
  readonly log: (line: string) => void;
  /** Send one request and log the answer. Throws only when there was no usable answer. */
  probe<T>(
    label: string,
    cost: ResolvedCost,
    send: Send<T>,
    options?: ProbeOptions,
  ): Promise<ProbeOutcome<T>>;
  /** {@link probe}, for a step the run cannot go on without: a refusal throws too. */
  must<T>(label: string, cost: ResolvedCost, send: Send<T>, options?: ProbeOptions): Promise<T>;
}

export interface ProberOptions {
  readonly config: Config;
  readonly guard: LiveSpendGuard;
  readonly log: (line: string) => void;
  /** Test-only: an undici `MockAgent`. */
  readonly dispatcher?: Dispatcher;
}

/**
 * Longest printed body. An error page can be arbitrarily long, but a refused field value is
 * answered with the list of every accepted one, and that list is the finding.
 */
const MAX_BODY_CHARS = 4000;

function printable(body: unknown): string {
  const text = typeof body === 'string' ? body : (JSON.stringify(body) ?? '(no body)');
  return text.length > MAX_BODY_CHARS ? `${text.slice(0, MAX_BODY_CHARS)}… (cut)` : text;
}

function describeShape(value: unknown): string {
  // An upload segment and a 204 answer without a body.
  if (value === undefined || value === null) return '(no body)';
  return [...shapeOf(value)].map(([path, type]) => `${path}:${type}`).join(' ') || '(empty)';
}

export function createProber(options: ProberOptions): Prober {
  const { config, guard, log, dispatcher } = options;
  let last: RawRejection | undefined;
  const mapError: ErrorMapper = (status, headers, body) => {
    last = { status, headers: headersToRecord(headers), body };
    return mapHttpError(status, headers, body);
  };
  const http = createLiveInvoker({
    config,
    mapError,
    ...(dispatcher !== undefined ? { dispatcher } : {}),
  });

  async function probe<T>(
    label: string,
    cost: ResolvedCost,
    send: Send<T>,
    { showBody = false }: ProbeOptions = {},
  ): Promise<ProbeOutcome<T>> {
    guard.authorize({ tool: `harness:${label}`, units: 1, cost });
    last = undefined;
    try {
      const value = await send(http);
      const errors = (value as { errors?: unknown } | undefined)?.errors;
      log(`probe ${label}: ACCEPTED — ${showBody ? printable(value) : describeShape(value)}`);
      if (errors !== undefined && !showBody) log(`  errors[]: ${printable(errors)}`);
      return { ok: true, value };
    } catch (err) {
      // Copied out: the compiler cannot see the mapper assign it during `send`.
      const rejection = last as RawRejection | undefined;
      // A 5xx says nothing about the question, and a write may still have gone through.
      if (rejection === undefined || rejection.status >= 500) throw err;
      log(`probe ${label}: REFUSED ${String(rejection.status)} — ${printable(rejection.body)}`);
      return { ok: false, rejection };
    }
  }

  return {
    config,
    log,
    probe,
    async must(label, cost, send, probeOptions) {
      const outcome = await probe(label, cost, send, probeOptions);
      if (outcome.ok) return outcome.value;
      throw new Error(
        `${label} was refused with HTTP ${String(outcome.rejection.status)}: ${printable(outcome.rejection.body)}`,
      );
    },
  };
}

/** Open a session, run `body` with a prober on its guard, always print the summary and close. */
export async function withProbeSession(
  body: (prober: Prober, guard: LiveSpendGuard) => Promise<void>,
  options: LiveSessionOptions = {},
): Promise<void> {
  const log = options.log ?? ((line: string) => console.log(line));
  const session = await openLiveSession(options);
  try {
    await body(
      createProber({
        config: session.config,
        guard: session.guard,
        log,
        ...(options.dispatcher !== undefined ? { dispatcher: options.dispatcher } : {}),
      }),
      session.guard,
    );
  } finally {
    await session.printSummary();
    await session.close();
  }
}

// --- Shared steps -----------------------------------------------------------------

const DELETE_POST: ResolvedCost = { class: 'w:action', usd: POST_DELETE_USD };
const INTERACTION: ResolvedCost = { class: 'w:action', usd: USER_INTERACTION_CREATE_USD };
export const UNDO_INTERACTION: ResolvedCost = { class: 'w:action', usd: INTERACTION_DELETE_USD };
/** Uploads carry no published price; the credit readings around one are there to check that. */
const UPLOAD: ResolvedCost = { class: 'local' };

function credits(prober: Prober, label: string): Promise<ProbeOutcome<unknown>> {
  return prober.probe(
    label,
    { class: 'owned' },
    (http) => http.send<unknown>({ method: 'GET', path: '/2/usage/credits' }),
    { showBody: true },
  );
}

interface CreditsAnswer {
  readonly data?: { readonly total_balance?: number };
}

/**
 * Reads the credit balance and logs how far it moved since the previous reading: the only way
 * to learn a price X does not publish. The reading itself may be charged, and X may round the
 * balance or book a charge late, so no change does not prove that a step was free.
 */
export function createMeter(prober: Prober): (after: string) => Promise<void> {
  let previous: number | undefined;
  return async (after) => {
    const read = await credits(prober, `credit balance ${after}`);
    const balance = read.ok ? (read.value as CreditsAnswer).data?.total_balance : undefined;
    if (balance !== undefined && previous !== undefined) {
      prober.log(`balance change ${after}: ${(balance - previous).toFixed(4)} USD`);
    }
    previous = balance;
  };
}

/** Text for a public post. No URL: a post with a link costs $0.20 (COST-4). */
export function probeText(nonce: string, label: string): string {
  return `x-mcp live probe ${nonce} (${label}) — automated, deleted immediately.`;
}

interface CreatedAnswer {
  readonly data?: { readonly id?: string };
}

export interface CreateStep {
  readonly label: string;
  /** In the text of what is created, so that it can be found by hand. */
  readonly nonce: string;
  readonly create: Send<CreatedAnswer>;
  readonly remove: (http: EndpointInvoker, id: string) => Promise<unknown>;
  /** Ids already due for removal: a replayed answer names one of them again. */
  readonly known?: readonly (string | undefined)[];
}

/**
 * Create a post or a draft and register its removal. Undefined when X refused it. Without an
 * id there is nothing to remove by, so then the operator is told what to look for.
 */
export async function createRemovable(
  prober: Prober,
  scope: CleanupScope,
  { label, nonce, create, remove, known = [] }: CreateStep,
): Promise<string | undefined> {
  let outcome: ProbeOutcome<CreatedAnswer>;
  try {
    outcome = await prober.probe(label, { class: 'w:post' }, create);
  } catch (err) {
    prober.log(`CHECK BY HAND: ${label} got no clear answer; look for "${nonce}" on the account`);
    throw err;
  }
  if (!outcome.ok) return undefined;
  const id = outcome.value.data?.id;
  if (id === undefined) {
    prober.log(`CHECK BY HAND: ${label} returned no id; look for "${nonce}" on the account`);
    throw new Error(`${label} was accepted but returned no id`);
  }
  if (!known.includes(id)) {
    scope.defer(`delete ${label} ${id}`, async () => {
      const outcome = await prober.probe(`delete ${label}`, DELETE_POST, (http) =>
        remove(http, id),
      );
      // Gone already is what was wanted: deleting an edited post may take its older version along.
      if (!outcome.ok && outcome.rejection.status !== 404) {
        throw new Error(`refused with HTTP ${String(outcome.rejection.status)}`);
      }
    });
  }
  return id;
}

/** The signed-in account's id, once it is proven to be the account the operator named. */
export async function signedInId(prober: Prober, account: string | undefined): Promise<string> {
  const me = await prober.must('who am I', { class: 'r:user' }, getMe);
  assertDedicatedAccount(account, me.data?.username);
  const id = me.data?.id;
  if (id === undefined) throw new Error('GET /2/users/me returned no user id');
  return id;
}

/**
 * Send a write that has an undo. The undo is registered when the write went through and also
 * when its result is unknown; a refusal left nothing to undo.
 */
async function reversible(
  prober: Prober,
  scope: CleanupScope,
  label: string,
  write: Send<unknown>,
  undo: Send<unknown>,
): Promise<void> {
  const deferUndo = (): void => {
    scope.defer(`undo ${label}`, async () => {
      await prober.must(`undo ${label}`, UNDO_INTERACTION, undo);
    });
  };
  let outcome: ProbeOutcome<unknown>;
  try {
    outcome = await prober.probe(label, INTERACTION, write);
  } catch (err) {
    deferUndo();
    throw err;
  }
  if (outcome.ok) deferUndo();
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** A 64×64 single-colour greyscale PNG, so no image file has to live in the repo. */
export function probePng(): Buffer {
  const side = 64;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8; // bit depth; colour type 0 (greyscale) and the other fields stay 0
  // Each row is one filter byte (0 = none) followed by the pixels.
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(side, 0x99)]);
  const pixels = Buffer.concat(Array.from({ length: side }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Upload the generated image. Undefined when X refused a step; the log says which one. */
export async function uploadPng(
  prober: Prober,
  category: MediaCategory,
): Promise<string | undefined> {
  const png = probePng();
  const opened = await prober.probe(`${category} upload: initialize`, UPLOAD, (http) =>
    initializeUpload(http, {
      totalBytes: png.length,
      mediaType: 'image/png',
      mediaCategory: category,
    }),
  );
  if (!opened.ok) return undefined;
  const mediaId = opened.value.data?.id;
  if (mediaId === undefined) throw new Error('the upload was opened but returned no media id');
  const appended = await prober.probe(`${category} upload: append`, UPLOAD, (http) =>
    appendSegment(http, { mediaId, segmentIndex: 0, segment: png }),
  );
  if (!appended.ok) return undefined;
  const closed = await prober.probe(`${category} upload: finalize`, UPLOAD, (http) =>
    finalizeUpload(http, { mediaId }),
  );
  return closed.ok ? mediaId : undefined;
}

// --- Read probes --------------------------------------------------------------------

/** The oldest public post on X: it will not be edited or deleted. */
export const STABLE_POST_ID = '20';

const EXTRA_FIELDS = 'created_at,public_metrics';

interface PostWithFields {
  readonly data?: readonly { readonly created_at?: string; readonly public_metrics?: object }[];
}

function lookupWith(parameter: 'tweet.fields' | 'post.fields'): Send<PostWithFields> {
  return (http) =>
    http.send<PostWithFields>({
      method: 'GET',
      path: '/2/tweets',
      query: { ids: STABLE_POST_ID, [parameter]: EXTRA_FIELDS },
    });
}

function hasExtraFields(outcome: ProbeOutcome<PostWithFields>): boolean {
  if (!outcome.ok) return false;
  const post = outcome.value.data?.[0];
  return post?.created_at !== undefined && post.public_metrics !== undefined;
}

/** Field parameter names, user search with an app-only token, and the credit endpoint. */
export async function runReadProbes(prober: Prober): Promise<void> {
  const { log } = prober;
  const control = await prober.probe(
    'post lookup with tweet.fields',
    { class: 'r:post' },
    lookupWith('tweet.fields'),
  );
  const renamed = await prober.probe(
    'post lookup with post.fields',
    { class: 'r:post' },
    lookupWith('post.fields'),
  );
  if (!hasExtraFields(control)) {
    log('post.fields: INCONCLUSIVE — the tweet.fields control did not return the fields either');
  } else if (!renamed.ok) {
    log('post.fields: REFUSED');
  } else {
    log(`post.fields: ${hasExtraFields(renamed) ? 'HONOURED' : 'IGNORED — accepted, no fields'}`);
  }

  if (prober.config.authMode === 'app-only') {
    await prober.probe('user search with an app-only token', { class: 'r:user' }, (http) =>
      searchUsers(http, { query: 'nasa', maxResults: 1 }),
    );
  } else {
    log('probe user search with an app-only token: SKIPPED — run with X_MCP_AUTH_MODE=app-only');
  }

  await credits(prober, 'credit balance');
}

// --- Write probes -------------------------------------------------------------------

export interface WriteProbeOptions {
  /** The handle from X_MCP_LIVE_ACCOUNT. */
  readonly account: string | undefined;
}

/**
 * Image upload and its effect on the credit balance, a post with that image and the AI label,
 * a reply, a like and a quote. Everything created is removed on the way out.
 */
export async function runWriteProbes(prober: Prober, options: WriteProbeOptions): Promise<void> {
  const userId = await signedInId(prober, options.account);
  const nonce = randomUUID();

  await withCleanup(
    async (scope) => {
      const post = (
        label: string,
        extra: Omit<Parameters<typeof createPost>[1], 'text'>,
      ): Promise<string | undefined> =>
        createRemovable(prober, scope, {
          label,
          nonce,
          create: (http) => createPost(http, { text: probeText(nonce, label), ...extra }),
          remove: (http, id) => deletePost(http, { id }),
        });

      await credits(prober, 'credit balance before the upload');
      const mediaId = await uploadPng(prober, 'tweet_image');
      await credits(prober, 'credit balance after the upload');

      const labelled = await post('post with image and made_with_ai', {
        madeWithAi: true,
        ...(mediaId !== undefined ? { mediaIds: [mediaId] } : {}),
      });
      // The remaining questions need a post of our own, whatever happened to that one.
      const root = labelled ?? (await post('plain post', {}));
      if (root === undefined) {
        prober.log('reply, like and quote: SKIPPED — X refused both posts');
        return;
      }

      await post('reply to own post', { replyToId: root });
      await reversible(
        prober,
        scope,
        'like own post',
        (http) => createLike(http, { userId, postId: root }),
        (http) => deleteLike(http, { userId, postId: root }),
      );
      await post('quote own post', { quoteId: root });
    },
    { log: prober.log },
  );
}

// --- Peer probes --------------------------------------------------------------------

export interface PeerProbeOptions extends WriteProbeOptions {
  /** The handle from X_MCP_LIVE_PEER. */
  readonly peer: string | undefined;
}

interface PeerLookup {
  readonly data?: {
    readonly id?: string;
    readonly protected?: boolean;
    readonly connection_status?: readonly string[];
    readonly receives_your_dm?: boolean;
    readonly receives_your_chat?: string;
  };
}

/**
 * Follow and unfollow a second account, then send it one image message, read that back and
 * delete it.
 */
export async function runPeerProbes(prober: Prober, options: PeerProbeOptions): Promise<void> {
  const { peer } = options;
  if (peer === undefined) throw new Error('no peer account was named');
  const userId = await signedInId(prober, options.account);
  const found = await prober.must('peer lookup', { class: 'r:user' }, (http) =>
    http.send<PeerLookup>({
      method: 'GET',
      path: `/2/users/by/username/${encodeURIComponent(peer)}`,
      query: { 'user.fields': 'connection_status,protected,receives_your_dm,receives_your_chat' },
    }),
  );
  const peerId = found.data?.id;
  if (peerId === undefined) throw new Error(`X found no account @${peer}`);
  if (peerId === userId) throw new Error('the peer is the signed-in account');
  for (const field of ['connection_status', 'receives_your_dm', 'receives_your_chat'] as const) {
    const value = found.data?.[field];
    prober.log(`user.fields=${field}: ${value === undefined ? 'NOT RETURNED' : printable(value)}`);
  }

  await withCleanup(
    async (scope) => {
      const status = found.data?.connection_status ?? [];
      if (status.includes('following') || found.data?.protected === true) {
        // The undo would remove a follow the operator made, or leave a request pending.
        prober.log(`probe follow the peer: SKIPPED — already followed, or a protected account`);
      } else {
        await reversible(
          prober,
          scope,
          'follow the peer',
          (http) => createFollow(http, { userId, targetUserId: peerId }),
          (http) => deleteFollow(http, { userId, targetUserId: peerId }),
        );
      }

      const mediaId = await uploadPng(prober, 'dm_image');
      const sent = await prober.probe('direct message to the peer', { class: 'w:dm' }, (http) =>
        sendDmToParticipant(http, {
          participantId: peerId,
          text: 'x-mcp live probe — automated test message.',
          ...(mediaId !== undefined ? { mediaId } : {}),
        }),
      );
      const eventId = sent.ok ? sent.value.data?.dm_event_id : undefined;
      if (eventId === undefined) return;
      try {
        // X's OpenAPI document lists sender_id as an expansion only; the server sends it as a field.
        const read = await prober.probe(
          'message lookup with sender_id',
          { class: 'r:dm' },
          (http) =>
            http.send<{ readonly data?: { readonly sender_id?: string } }>({
              method: 'GET',
              path: `/2/dm_events/${encodeURIComponent(eventId)}`,
              query: { 'dm_event.fields': 'sender_id' },
              scopes: ['dm.read', 'tweet.read', 'users.read'],
            }),
        );
        const sender = read.ok ? read.value.data?.sender_id : undefined;
        const accepted = sender === undefined ? 'ACCEPTED, NOT RETURNED' : 'HONOURED';
        prober.log(`dm_event.fields=sender_id: ${read.ok ? accepted : 'REFUSED'}`);
      } finally {
        // A question of its own, not a cleanup: whether the delete is accepted is the answer.
        // It is not claimed to remove the message from the peer's side.
        await prober.probe('delete the direct message', UNDO_INTERACTION, (http) =>
          http.send<unknown>({
            method: 'DELETE',
            path: `/2/dm_events/${encodeURIComponent(eventId)}`,
            scopes: ['dm.write', 'dm.read'],
          }),
        );
      }
    },
    { log: prober.log },
  );
}
