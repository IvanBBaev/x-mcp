// The demo mark (Q73, docs/07 DEMO-4): a wrapper around the registry, so it covers every tool
// and every outcome without a tool knowing about demo mode. The summary and the error message are
// the two texts both the model and the human read.

import type { ConfirmChannel } from '../core/confirm.js';
import { XError } from '../core/errors.js';
import type { CallContext, Registry } from '../core/registry.js';

const READ_MARK = '[demo] Not from X: canned data and demo cost figures.';
const WRITE_MARK = '[demo] Nothing was sent to X: canned answer and demo cost figures.';

/** The registry with every answer, refusal and confirmation question marked. */
export function withDemoMark(registry: Registry): Registry {
  return {
    all: () => registry.all(),
    get: (name) => registry.get(name),
    size: registry.size,
    listForMcp: () => registry.listForMcp(),
    call: async (name, rawInput, ctx) => {
      try {
        const result = await registry.call(name, rawInput, markedContext(ctx));
        const read = registry.get(name)?.policy.startsWith('read:') === true;
        const mark = read ? READ_MARK : WRITE_MARK;
        return {
          ...result,
          summary: result.summary === undefined ? mark : `${mark} ${result.summary}`,
        };
      } catch (err) {
        // Anything else is a control signal (an open confirmation) or a bug: not ours to change.
        if (!XError.is(err)) throw err;
        throw new XError(err.kind, `[demo] ${err.message}`, {
          retryable: err.retryable,
          fix: err.fix,
          data: err.data,
          cause: err,
        });
      }
    },
  };
}

/** The question a human answers says that nothing will be sent. */
function markedContext(ctx: CallContext): CallContext {
  const channel = ctx.confirm;
  if (channel === undefined) return ctx;
  const confirm: ConfirmChannel = {
    ask: (message, signal, call) =>
      channel.ask(`[demo] Nothing will be sent to X. ${message}`, signal, call),
  };
  return { ...ctx, confirm };
}
