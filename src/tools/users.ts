// The `x_user_get` tool (docs/03 tool catalog; read:user / app+user / r:user, P1). Owned by
// T-122. A batch profile lookup that accepts a mixed list of numeric ids, `@handle`/handle
// forms, and the `me` self-sentinel, fires only the endpoints it needs (concurrently), and
// merges the results into one `BatchResult<CompactUser>` — de-duped by id, with any
// unresolved reference surfaced in `missing[]` (REND-2). `raw: true` bypasses compaction and
// returns the merged raw envelope, size-capped (REND-10).

import { z } from 'zod';

import { defineTool } from '../core/tooldef.js';
import {
  capRawMaxResults,
  listRows,
  rawSummary,
  renderUsers,
  withUntrustedNote,
} from '../core/render.js';
import type { RawListResponse, RawUser } from '../core/render.js';
import type { BatchResult, CompactUser, Missing } from '../core/render-shapes.js';
import { batchCost } from '../core/pagecost.js';
import { expansionRows } from '../core/include/group.js';
import { USER_INCLUDE_GROUPS, describeInclude, selectGroups } from '../core/include/index.js';
import { classifyUserRef } from '../core/resolve.js';
import { getMe, getUsersByIds, getUsersByUsernames } from '../api/endpoints/users.js';

/** Process state the tool's schema needs and the frozen `ToolContext` does not carry (INT-6). */
export interface UsersToolDeps {
  /** What this process signs with. Decides whether a user-context `include` group is accepted. */
  readonly credentialMode: 'user' | 'app-only';
}

function needsUserToken(group: string): string {
  return (
    `include "${group}" needs a user-context token, and this process is not set up with one. ` +
    'Refused locally: nothing was sent or charged, and retrying will not help. Leave the group ' +
    'out, or run a process in the default `X_MCP_AUTH_MODE=oauth2` mode.'
  );
}

/** Build the users tools for the credential this process signs with. */
export function createUsersTools(deps: UsersToolDeps) {
  const xUserGet = defineTool({
    name: 'x_user_get',
    title: 'Get users',
    description:
      'Batch fetch of X (Twitter) user profiles by numeric id, @handle, bare handle, or the ' +
      'sentinel `me` (the authenticated user). Returns compact profiles (handle, name, bio, ' +
      'metrics, created) plus a `missing` list for any reference that could not be resolved.',
    policy: 'read:user',
    availability: 'app+user',
    scopes: ['users.read'],
    // An app token can look up @me, but cannot resolve the self sentinel. Classify
    // the whole batch first so malformed references still fail validation.
    userOnlyFor: (input) =>
      input.users.map(classifyUserRef).some((ref) => ref.kind === 'me') ? '`me`' : undefined,
    // `me` is one lookup however often it is named; every id and handle can return a record.
    cost: (input) => {
      const refs = input.users.map(classifyUserRef);
      const named = refs.filter((ref) => ref.kind === 'id' || ref.kind === 'handle').length;
      return batchCost('r:user', named + (named < refs.length ? 1 : 0));
    },
    annotations: { title: 'Get users', readOnlyHint: true, openWorldHint: true },
    phase: 1,
    input: z
      .object({
        users: z
          .array(z.string().min(1))
          .min(1)
          .max(100)
          .describe("user id, @handle, handle, or 'me'"),
        include: z
          .array(z.enum(USER_INCLUDE_GROUPS.map((group) => group.name)))
          .superRefine((names, issues) => {
            if (deps.credentialMode === 'user') return;
            for (const group of selectGroups(USER_INCLUDE_GROUPS, names)) {
              if (group.credential !== 'user') continue;
              issues.addIssue({ code: 'custom', message: needsUserToken(group.name) });
            }
          })
          .optional()
          .describe(describeInclude(USER_INCLUDE_GROUPS)),
        raw: z.boolean().optional(),
      })
      .strict(),
    handler: async (input, ctx) => {
      // Partition the mixed references into the three endpoint groups (pure, sync — a malformed
      // reference throws a `validation` XError here, before any network call).
      const ids: string[] = [];
      const handles: string[] = [];
      let wantsMe = false;
      for (const ref of input.users) {
        const classified = classifyUserRef(ref);
        if (classified.kind === 'id') ids.push(classified.id);
        else if (classified.kind === 'handle') handles.push(classified.handle);
        else wantsMe = true;
      }

      const include = selectGroups(USER_INCLUDE_GROUPS, input.include);

      // Fire only the endpoints that have work, concurrently.
      const [byIds, byHandles, meRes] = await Promise.all([
        ids.length > 0 ? getUsersByIds(ctx.http, ids, include) : undefined,
        handles.length > 0 ? getUsersByUsernames(ctx.http, handles, include) : undefined,
        wantsMe ? getMe(ctx.http, include) : undefined,
      ]);

      // Billed per user record returned across ALL the requests this call made (COST-3).
      // Summed from the raw responses, so a user asked for twice (once by id, once by handle)
      // is charged twice even though the compact batch below de-duplicates it — X returned
      // and billed two records. `me` is one record when present.
      const idRows = listRows(byIds?.data);
      const handleRows = listRows(byHandles?.data);
      // The single-user endpoint returns one object, never a list. A damaged
      // value must not create a billable row or hide the other users (REND-2).
      const meRows = meRes?.data === undefined ? [] : expansionRows([meRes.data]);
      const meErrors = listRows(meRes?.errors);
      const units = idRows.length + handleRows.length + meRows.length;

      // raw: true → the merged, uncompacted envelope, capped at the endpoint maximum (REND-10).
      if (input.raw === true) {
        const rawUsers: RawUser[] = [...idRows, ...handleRows, ...meRows];
        const errors = [...listRows(byIds?.errors), ...listRows(byHandles?.errors), ...meErrors];
        const capped = rawUsers.slice(0, capRawMaxResults(rawUsers.length));
        const envelope: RawListResponse<RawUser> = {
          data: capped,
          ...(errors.length > 0 ? { errors } : {}),
        };
        return {
          data: envelope,
          summary: rawSummary(`${capped.length} raw user record(s)`),
          units,
        };
      }

      // Compact each response, concatenating items + missing and de-duping items by id.
      const items: CompactUser[] = [];
      const missing: Missing[] = [];
      const seen = new Set<string>();
      const addBatch = (batch: BatchResult<CompactUser>): void => {
        for (const user of batch.items) {
          if (user.id !== '' && seen.has(user.id)) continue;
          if (user.id !== '') seen.add(user.id);
          items.push(user);
        }
        for (const entry of batch.missing ?? []) missing.push(entry);
      };

      if (byIds !== undefined) addBatch(renderUsers(byIds, include));
      if (byHandles !== undefined) addBatch(renderUsers(byHandles, include));
      if (wantsMe) addBatch(renderUsers({ data: meRows, errors: meErrors }, include));

      // exactOptionalPropertyTypes: only include `missing` when there is something to report.
      const batch: BatchResult<CompactUser> = missing.length > 0 ? { items, missing } : { items };
      const summary = `${items.length} user(s)${
        missing.length > 0 ? `, ${missing.length} missing` : ''
      }`;
      // REND-6: BatchResult has no page-level `note` field, so the untrusted-content warning
      // rides on `summary` instead (only when a profile actually came back).
      return {
        data: batch,
        summary: items.length > 0 ? withUntrustedNote(summary) : summary,
        units,
      };
    },
  });

  return [xUserGet] as const;
}

/**
 * The tools with no credential bound: they refuse every user-context `include` group, like the
 * unbound `mediaTools` refuse every upload. The composition root binds the real mode.
 */
export const usersTools = createUsersTools({ credentialMode: 'app-only' });
export const [xUserGet] = usersTools;
