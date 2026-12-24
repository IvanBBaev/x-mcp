// The pre-call price of a tool for a given input: what the budget gate reserves before the
// request goes out (docs/07 COST-3). Resolves static classes and resolvers alike.

import type { AnyToolDef, CostClass } from '../../src/core/tooldef.js';

export function reservation(tool: AnyToolDef, input: unknown = {}): [CostClass, number] {
  const estimate = typeof tool.cost === 'function' ? tool.cost(input) : { class: tool.cost };
  return [estimate.class, estimate.units ?? 1];
}
