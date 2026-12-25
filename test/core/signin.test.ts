// Q23 — the in-session sign-in gate on its own (docs/07 §27 SIGNIN-*): who is asked and when,
// how concurrent and cancelled calls share one sign-in, and what each refusal says. The flow
// and the channel are fakes; the real ones are covered in test/mcp/signin.test.ts.

import test from 'node:test';
import assert from 'node:assert/strict';

import { z } from 'zod';

import { XError, validationError } from '../../src/core/errors.js';
import { InputNeeded } from '../../src/core/inputneeded.js';
import { SIGN_IN_TIMEOUT_MS, createSignInGate } from '../../src/core/signin.js';
import type { SignInAnswer, SignInChannel, SignInGateDeps } from '../../src/core/signin.js';
import { defineTool } from '../../src/core/tooldef.js';

const TOOL = defineTool({
  name: 'x_post_get',
  title: 'Get',
  description: 'X (Twitter): test tool.',
  policy: 'read:content',
  availability: 'app+user',
  scopes: [],
  cost: 'local',
  annotations: { title: 'Get', readOnlyHint: true, openWorldHint: false },
  input: z.object({}).strict(),
  phase: 1,
  handler: () => Promise.resolve({ data: {} }),
});

const URL_SHOWN = 'https://x.com/i/oauth2/authorize?state=s';
const never = (): Promise<never> => new Promise<never>(() => undefined);
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A gate whose human finishes the sign-in when `finish()` is called. */
function setup(over: Partial<SignInGateDeps> = {}) {
  const log = { runs: 0, stored: 0, slept: [] as number[] };
  let finish: () => void = () => undefined;
  const gate = createSignInGate({
    covers: () => true,
    hasToken: () => {
      log.stored += 1;
      return Promise.resolve(false);
    },
    run: async (present) => {
      log.runs += 1;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await Promise.race([done, present(URL_SHOWN)]);
    },
    sleep: (ms) => {
      log.slept.push(ms);
      return never();
    },
    newId: () => `id-${String(log.runs)}`,
    ...over,
  });
  return { gate, log, finish: () => finish() };
}

function channel(answer: SignInAnswer | Error = 'accept') {
  const asked: { id: string; message: string; url: string }[] = [];
  const completed: string[] = [];
  const signals: AbortSignal[] = [];
  const it: SignInChannel = {
    ask: (question, signal) => {
      asked.push(question);
      signals.push(signal);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    complete: (id) => {
      completed.push(id);
      return Promise.resolve();
    },
  };
  return { it, asked, completed, signals };
}

async function refused(work: Promise<void>): Promise<XError> {
  try {
    await work;
  } catch (err) {
    assert.ok(XError.is(err));
    return err;
  }
  assert.fail('expected a refusal');
}

test('SIGNIN-2: no token — the human is asked once, and the call goes on after the redirect', async () => {
  const { gate, log, finish } = setup();
  const human = channel();
  let passed = false;
  const call = gate.ensure(TOOL, human.it, undefined).then(() => {
    passed = true;
  });
  await settle();
  assert.equal(passed, false, 'accept alone is consent to open the link, not a sign-in');
  assert.deepEqual(
    human.asked.map((q) => [q.id, q.url]),
    [['id-0', URL_SHOWN]],
  );
  assert.match(human.asked[0]?.message ?? '', /this computer/);
  assert.deepEqual(log.slept, [SIGN_IN_TIMEOUT_MS]);
  finish();
  await call;
  assert.deepEqual(human.completed, ['id-0']);
  assert.equal(human.signals[0]?.aborted, true, 'an open question is taken down');
  // Latched: neither the store nor the human is asked again.
  await gate.ensure(TOOL, human.it, undefined);
  assert.equal(log.runs, 1);
  assert.equal(log.stored, 1);
});

test('SIGNIN-3: nothing is asked with a stored token, without a channel, for an uncovered tool or an unreadable store', async () => {
  const human = channel();
  const stored = setup({ hasToken: () => Promise.resolve(true) });
  await stored.gate.ensure(TOOL, human.it, undefined);
  const mute = setup();
  await mute.gate.ensure(TOOL, undefined, undefined);
  const local = setup({ covers: () => false });
  await local.gate.ensure(TOOL, human.it, undefined);
  const broken = setup({ hasToken: () => Promise.reject(new Error('EACCES')) });
  await broken.gate.ensure(TOOL, human.it, undefined);
  assert.equal(human.asked.length, 0);
  assert.equal(stored.log.runs + mute.log.runs + local.log.runs + broken.log.runs, 0);
});

for (const [answer, refusal] of [
  ['decline', 'declined'],
  ['cancel', 'cancelled'],
  ['timeout', 'timeout'],
  [new Error('secret client text'), 'failed'],
] as const) {
  test(`SIGNIN-4: ${answer instanceof Error ? 'a client error' : `"${answer}"`} refuses with sign_in "${refusal}"; a later call may ask again`, async () => {
    const { gate, log } = setup();
    const human = channel(answer);
    const err = await refused(gate.ensure(TOOL, human.it, undefined));
    assert.equal(err.kind, 'auth');
    assert.deepEqual(err.data, { sign_in: refusal });
    assert.match(err.message, /Nothing was sent or charged/);
    assert.match(err.message, /x-mcp-ai authorize/);
    assert.doesNotMatch(err.message, /secret client text/);
    assert.deepEqual(human.completed, []);
    await refused(gate.ensure(TOOL, human.it, undefined));
    assert.equal(log.runs, 2);
  });
}

test('SIGNIN-4: an accepted link that is never followed times out', async () => {
  const { gate } = setup({ sleep: () => Promise.resolve() });
  const err = await refused(gate.ensure(TOOL, channel().it, undefined));
  assert.deepEqual(err.data, { sign_in: 'timeout' });
  assert.match(err.message, /within 5 minutes/);
});

test('SIGNIN-4: a failed flow repeats only our own typed message', async () => {
  const typed = setup({ run: () => Promise.reject(validationError('the port is in use.')) });
  const own = await refused(typed.gate.ensure(TOOL, channel().it, undefined));
  assert.deepEqual(own.data, { sign_in: 'failed' });
  assert.match(own.message, /did not complete — the port is in use\. Nothing was sent/);
  const foreign = setup({ run: () => Promise.reject(new Error('code=abc')) });
  const other = await refused(foreign.gate.ensure(TOOL, channel().it, undefined));
  assert.match(other.message, /an unexpected error occurred/);
  assert.doesNotMatch(other.message, /code=abc/);
});

test('SIGNIN-5: concurrent calls share one sign-in; a cancelled one only stops waiting', async () => {
  const { gate, log, finish } = setup();
  const human = channel();
  const host = new AbortController();
  const first = refused(gate.ensure(TOOL, human.it, host.signal));
  const second = gate.ensure(TOOL, human.it, new AbortController().signal);
  await settle();
  assert.equal(log.runs, 1);
  assert.equal(human.asked.length, 1);
  host.abort();
  const err = await first;
  assert.equal(err.kind, 'network');
  assert.equal(err.retryable, false);
  assert.deepEqual(err.data, { sign_in: 'cancelled' });
  assert.equal(human.signals[0]?.aborted, false, 'the other call still waits');
  finish();
  await second;
  assert.equal(log.runs, 1);
});

test('SIGNIN-5: when the last waiting call is cancelled the sign-in is abandoned', async () => {
  const { gate, log, finish } = setup();
  const human = channel();
  const host = new AbortController();
  const only = refused(gate.ensure(TOOL, human.it, host.signal));
  await settle();
  host.abort();
  await only;
  await settle();
  assert.equal(human.signals[0]?.aborted, true);
  // A later call starts a fresh one.
  const again = gate.ensure(TOOL, human.it, undefined);
  await settle();
  assert.equal(log.runs, 2);
  finish();
  await again;
});

test('SIGNIN-5: a call that is already cancelled asks nothing', async () => {
  const { gate, log } = setup();
  const err = await refused(gate.ensure(TOOL, channel().it, AbortSignal.abort()));
  assert.equal(err.kind, 'network');
  assert.equal(log.runs, 0);
});

// --- 2026-07-28: the question ends the call (docs/07 §28 MODERN-9, MODERN-10) ------------

const unanswered = { answered: undefined };
const answering = (id: string, answer: 'accept' | 'decline' | 'cancel') => ({
  answered: { id, answer },
});

/** The id of the question a call ended with. */
async function askedBy(call: Promise<void>): Promise<string> {
  try {
    await call;
  } catch (err) {
    assert.ok(err instanceof InputNeeded, String(err));
    assert.equal(err.question.kind, 'sign_in');
    return err.question.id;
  }
  return assert.fail('the call did not ask');
}

test('MODERN-9: a deferred sign-in needs no waiting call and is asked once', async () => {
  const s = setup();
  const id = await askedBy(s.gate.ensure(TOOL, unanswered, undefined));
  assert.equal(await askedBy(s.gate.ensure(TOOL, unanswered, undefined)), id);
  assert.equal(s.log.runs, 1);
  s.finish();
  await settle();
  await s.gate.ensure(TOOL, answering(id, 'accept'), undefined);
  await s.gate.ensure(TOOL, unanswered, undefined);
  assert.equal(s.log.runs, 1);
});

test('MODERN-9: after an accept every call waits for the redirect; a cancelled one stops only itself', async () => {
  const s = setup();
  const id = await askedBy(s.gate.ensure(TOOL, unanswered, undefined));
  const accepted = s.gate.ensure(TOOL, answering(id, 'accept'), undefined);
  await settle();
  const cancelled = new AbortController();
  const gone = s.gate.ensure(TOOL, unanswered, cancelled.signal);
  const joined = s.gate.ensure(TOOL, unanswered, undefined);
  await settle();
  cancelled.abort();
  assert.equal((await refused(gone)).data?.sign_in, 'cancelled');
  s.finish();
  await accepted;
  await joined;
  assert.equal(s.log.runs, 1);
});

test('MODERN-9: a deferred sign-in ends at the time limit, and the late answer is told so', async () => {
  let expire: () => void = () => undefined;
  const s = setup({
    sleep: (ms) => {
      assert.equal(ms, SIGN_IN_TIMEOUT_MS);
      return new Promise((resolve) => {
        expire = resolve;
      });
    },
  });
  const id = await askedBy(s.gate.ensure(TOOL, unanswered, undefined));
  expire();
  await settle();
  const late = await refused(s.gate.ensure(TOOL, answering(id, 'accept'), undefined));
  assert.equal(late.data?.sign_in, 'timeout');
  assert.notEqual(await askedBy(s.gate.ensure(TOOL, unanswered, undefined)), id);
});

test('MODERN-10: a "no" ends the deferred sign-in for everybody; an unknown id starts nothing', async () => {
  const s = setup();
  const unknown = await refused(s.gate.ensure(TOOL, answering('id-9', 'accept'), undefined));
  assert.equal(unknown.data?.sign_in, 'failed');
  assert.equal(s.log.runs, 0);
  const id = await askedBy(s.gate.ensure(TOOL, unanswered, undefined));
  // An answer to some other question is not an answer to this one.
  assert.equal(await askedBy(s.gate.ensure(TOOL, answering('id-9', 'decline'), undefined)), id);
  const accepted = refused(s.gate.ensure(TOOL, answering(id, 'accept'), undefined));
  await settle();
  const declined = await refused(s.gate.ensure(TOOL, answering(id, 'decline'), undefined));
  assert.equal(declined.data?.sign_in, 'declined');
  assert.equal((await accepted).data?.sign_in, 'declined');
});

test('MODERN-10: a listener that cannot start refuses the deferred call instead of asking', async () => {
  const s = setup({ run: () => Promise.reject(validationError('port 8371 is in use')) });
  const err = await refused(s.gate.ensure(TOOL, unanswered, undefined));
  assert.equal(err.data?.sign_in, 'failed');
  assert.match(err.message, /port 8371 is in use/);
});

test('MODERN-10: a token stored elsewhere lets the call on and closes the unanswered sign-in', async () => {
  let stored = false;
  let ended = false;
  const s = setup({
    hasToken: () => Promise.resolve(stored),
    run: async (present) => {
      try {
        await present(URL_SHOWN);
      } finally {
        ended = true;
      }
    },
  });
  await askedBy(s.gate.ensure(TOOL, unanswered, undefined));
  stored = true;
  await s.gate.ensure(TOOL, unanswered, undefined);
  await settle();
  assert.equal(ended, true);
});
