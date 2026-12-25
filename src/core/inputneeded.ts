// core/inputneeded.ts — "ask the human, then call again" (ADR 0004, docs/07 §28 MODERN-*).
//
// On MCP revision 2026-07-28 a server cannot send a request of its own, so it cannot ask in the
// middle of a call. It ends the call with the question instead, and the client calls again with
// the answer. The channels of such a request throw this signal where a 2025-11-25 channel would
// wait. It is not an outcome: the registry hands the write-rate slot back, charges nothing,
// writes no audit line and lets it through; only the protocol adapter (mcp/server) catches it.

/** What the human is asked, and the id its answer must name. */
export type InputQuestion =
  | { readonly kind: 'confirm'; readonly id: string; readonly message: string }
  | {
      readonly kind: 'sign_in';
      readonly id: string;
      readonly message: string;
      readonly url: string;
    };

export class InputNeeded extends Error {
  readonly question: InputQuestion;

  constructor(question: InputQuestion) {
    super(`input needed: ${question.kind}`);
    this.name = 'InputNeeded';
    this.question = question;
  }
}
