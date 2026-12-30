// The agent skills over MCP (queue Q75, docs/07 §41): the MCP Skills extension (SEP-2640,
// `io.modelcontextprotocol/skills`) serves the same `SKILL.md` files the Claude Code plugin
// loads (Q63). The npm package ships `plugin/skills/`, and this module reads it from there at
// startup, so the folder is the single source: no skill text is compiled into the server.
//
//   skills/list                    every served skill entry (frontmatter, files, digests)
//   skills/get                     one entry by its `SKILL.md` URI; unknown → -32602
//   resources/read  skill://…      a file of a served skill, as text
//   resources/list                 each served skill's `SKILL.md`, beside the x-mcp:// resources
//
// The entries come from the SDK's own catalog builder (`SkillsExtension.load`, strict), so they
// carry the digests and sizes a host verifies and the frontmatter limits of the extension. The
// files are read once into memory, so every read matches the published digest. The server
// itself is the low-level `Server` (see server.ts), which takes no `extensions` option: the
// handlers here are wired by hand, and the capability is declared in the constructor.
//
// Policy-aware like the prompts and resources: a skill is served while at least one tool it
// names is listed and allowed. A skill whose tools are all denied or hidden is not listed,
// `skills/get` does not know it, and its files read as unknown.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
} from '@modelcontextprotocol/server';
import type { ReadResourceResult, Resource } from '@modelcontextprotocol/server';
import {
  SKILLS_EXTENSION_ID,
  SkillsExtension,
  memorySkillFiles,
} from '@modelcontextprotocol/server/ext/skills';
import type { Skill } from '@modelcontextprotocol/server/ext/skills';

import type { Registry } from '../core/registry.js';

export { SKILLS_EXTENSION_ID };

/** Where the package keeps the skills: `<package root>/plugin/skills/` (also in a checkout). */
export const SHIPPED_SKILLS_DIR = fileURLToPath(
  new URL('../../../plugin/skills/', import.meta.url),
);

/** The URI scheme the SDK catalog serves (no prefix). */
const SKILL_SCHEME = 'skill://';

/** The skills folder as read at startup. Shared by every connection. */
export interface SkillSet {
  /** The validated entries, sorted by URI; built once, on first use. */
  entries(): Promise<readonly Skill[]>;
  /** The text of a file by its path under the folder (`search-operators/SKILL.md`). */
  file(path: string): string | undefined;
  /** The `SKILL.md` body after the frontmatter, by skill folder name. */
  body(name: string): string | undefined;
  /** The registered tools a skill's `SKILL.md` names, by skill folder name. */
  tools(name: string): readonly string[];
}

/** Match the plugin guard's tool tokens in both frontmatter and markdown. */
function namedTools(text: string): string[] {
  return [...new Set(text.match(/\bx_[a-z0-9_]+\b/g) ?? [])];
}

/** The markdown after the `---` frontmatter block, without the blank line after it. */
export function skillBody(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n(?:\r?\n)?/, '').replace(/\r?\n$/, '');
}

/** Every regular file under `dir/sub`, as `/`-separated paths relative to `dir`. */
function walk(dir: string, sub: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(dir, sub), { withFileTypes: true })) {
    // Dot files (`.DS_Store`) are not part of a skill; npm does not pack them either.
    if (entry.name.startsWith('.')) continue;
    const path = `${sub}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(dir, path));
    else if (entry.isFile()) out.push(path);
    // A symlink or special file is left out: only regular files are served.
  }
  return out;
}

/**
 * Read the skills folder: every `<name>/SKILL.md` folder and its files. A missing or empty
 * folder → `undefined` (no extension, no guide). A broken skill fails the first `entries()`
 * call (strict), which `npm run gates` (plugin guard) catches before a release.
 */
export function readSkillFolder(
  dir: string,
  registered: (name: string) => boolean,
): SkillSet | undefined {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return undefined;
  }
  const bytes: Record<string, Uint8Array> = {};
  const texts = new Map<string, string>();
  const tools = new Map<string, readonly string[]>();
  for (const name of names) {
    const files = walk(dir, name);
    if (!files.includes(`${name}/SKILL.md`)) continue;
    for (const path of files) {
      const raw = readFileSync(join(dir, path));
      bytes[path] = new Uint8Array(raw);
      texts.set(path, raw.toString('utf8'));
    }
    tools.set(name, namedTools(texts.get(`${name}/SKILL.md`) ?? '').filter(registered));
  }
  if (tools.size === 0) return undefined;

  let built: Promise<readonly Skill[]> | undefined;
  return {
    entries() {
      built ??= SkillsExtension.load(memorySkillFiles(bytes), {
        strict: true,
        onWarning: () => undefined,
      }).then((catalog) => catalog.entries);
      return built;
    },
    file: (path) => texts.get(path),
    body(name) {
      const text = texts.get(`${name}/SKILL.md`);
      return text === undefined ? undefined : skillBody(text);
    },
    tools: (name) => tools.get(name) ?? [],
  };
}

/** The folder name of a skill entry: the first path segment of its URI. */
function folderOf(skill: Skill): string {
  return decodeURIComponent(skill.uri.slice(SKILL_SCHEME.length).split('/')[0] ?? '');
}

/** Both the skill and any guide backed by it need at least one available tool. */
export function skillAllowed(set: SkillSet, name: string, allowed: ReadonlySet<string>): boolean {
  return set.tools(name).some((tool) => allowed.has(tool));
}

/** The entries the registry's policy view serves (at least one named tool allowed). */
export async function servedSkills(set: SkillSet, registry: Registry): Promise<readonly Skill[]> {
  const allowed = new Set(
    registry
      .listForMcp()
      .filter((tool) => !tool.denied)
      .map((tool) => tool.name),
  );
  return (await set.entries()).filter((skill) => skillAllowed(set, folderOf(skill), allowed));
}

/** `skills/list`: one page with every served skill; this server never issues a cursor. */
export async function listSkills(
  set: SkillSet,
  registry: Registry,
  cursor: string | undefined,
): Promise<{ skills: Skill[] }> {
  if (cursor !== undefined) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'Invalid cursor: skills/list has one page',
    );
  }
  return { skills: [...(await servedSkills(set, registry))] };
}

/** `skills/get`: the served entry at `uri`; anything else is `-32602`. */
export async function getSkill(
  set: SkillSet,
  registry: Registry,
  uri: string,
): Promise<{ skill: Skill }> {
  const skill = (await servedSkills(set, registry)).find((entry) => entry.uri === uri);
  if (skill === undefined) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No skill is served at ${uri}`);
  }
  return { skill };
}

/** The `resources/list` rows: each served skill's `SKILL.md`, as the SDK catalog lists them. */
export async function skillResources(set: SkillSet, registry: Registry): Promise<Resource[]> {
  return (await servedSkills(set, registry)).map((skill) => {
    const manifest =
      skill.resources === 'dynamic'
        ? undefined
        : skill.resources.find((file) => file.uri === skill.uri);
    return {
      uri: skill.uri,
      name: skill.frontmatter.name,
      description: skill.frontmatter.description,
      mimeType: 'text/markdown',
      ...(manifest === undefined ? {} : { size: manifest.size }),
    };
  });
}

/** Is this a URI the skills serve (whether or not the file exists)? */
export function isSkillUri(uri: string): boolean {
  return uri.startsWith(SKILL_SCHEME);
}

/** `resources/read` of a skill file: one listed in a served entry, else `ResourceNotFoundError`. */
export async function readSkillFile(
  set: SkillSet,
  registry: Registry,
  uri: string,
): Promise<ReadResourceResult> {
  for (const skill of await servedSkills(set, registry)) {
    if (skill.resources === 'dynamic') continue;
    const file = skill.resources.find((entry) => entry.uri === uri);
    if (file === undefined) continue;
    const path = uri
      .slice(SKILL_SCHEME.length)
      .split('/')
      .map((segment) => decodeURIComponent(segment))
      .join('/');
    const text = set.file(path);
    if (text === undefined) break;
    const mimeType = path.endsWith('.md') ? 'text/markdown' : 'text/plain';
    return { contents: [{ uri, mimeType, text }] };
  }
  throw new ResourceNotFoundError(uri, `Unknown resource: ${uri}`);
}
