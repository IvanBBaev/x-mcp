// Checker for the reduced X OpenAPI schemas in test/schema/x-openapi-extract.json
// (scripts/fixtures-schema.mjs). Used by the response side (DRIFT-6) and the request side
// (DRIFT-7).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Schema {
  readonly $ref?: string;
  readonly type?: string;
  readonly nullable?: boolean;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly additionalProperties?: boolean;
  readonly items?: Schema;
  readonly oneOf?: readonly Schema[];
  readonly anyOf?: readonly Schema[];
  readonly enum?: readonly unknown[];
  readonly pattern?: string;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
}

export interface RequestParameter {
  readonly required?: boolean;
  readonly schema: Schema;
}

export interface RequestDeclaration {
  readonly path: Readonly<Record<string, RequestParameter>>;
  readonly query: Readonly<Record<string, RequestParameter>>;
  readonly body?: RequestParameter;
}

export interface Extract {
  readonly version: string;
  readonly responses: Readonly<Record<string, Schema>>;
  readonly requests: Readonly<Record<string, RequestDeclaration>>;
  readonly schemas: Readonly<Record<string, Schema>>;
}

const SCHEMA_DIR = join(process.cwd(), 'test', 'schema');

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

export function readExtract(): Extract {
  return readJson(join(SCHEMA_DIR, 'x-openapi-extract.json')) as Extract;
}

export function readOperations(file: string): Record<string, string> {
  return readJson(join(SCHEMA_DIR, file)) as Record<string, string>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'integer':
      return Number.isInteger(value);
    case 'number':
    case 'string':
    case 'boolean':
      return typeof value === type;
    default:
      throw new Error(`unknown schema type "${type}"`);
  }
}

/** Every way `value` departs from `schema`, as `path: reason`. */
export function deviations(
  extract: Extract,
  declared: Schema,
  value: unknown,
  path: string,
): string[] {
  if (declared.$ref !== undefined) {
    const target = extract.schemas[declared.$ref];
    if (target === undefined) throw new Error(`extract lacks schema "${declared.$ref}"`);
    return deviations(extract, target, value, path);
  }
  if (value === null) return declared.nullable === true ? [] : [`${path}: null`];
  if (declared.oneOf !== undefined) {
    const branches = declared.oneOf.map((branch) => deviations(extract, branch, value, path));
    if (branches.some((found) => found.length === 0)) return [];
    return [`${path}: matches no oneOf branch`];
  }
  const { anyOf } = declared;
  if (
    anyOf !== undefined &&
    anyOf.every((branch) => deviations(extract, branch, value, path).length > 0)
  ) {
    return [`${path}: matches no anyOf branch`];
  }
  if (declared.type !== undefined && !hasType(declared.type, value)) {
    return [`${path}: not ${declared.type}`];
  }
  const found: string[] = [];
  if (declared.enum !== undefined && !declared.enum.includes(value)) {
    found.push(`${path}: not in enum`);
  }
  if (typeof value === 'string') {
    if (declared.pattern !== undefined && !new RegExp(declared.pattern, 'u').test(value)) {
      found.push(`${path}: breaks pattern`);
    }
    if (value.length < (declared.minLength ?? 0)) found.push(`${path}: too short`);
    if (value.length > (declared.maxLength ?? Infinity)) found.push(`${path}: too long`);
  }
  if (typeof value === 'number') {
    if (value < (declared.minimum ?? -Infinity)) found.push(`${path}: below minimum`);
    if (value > (declared.maximum ?? Infinity)) found.push(`${path}: above maximum`);
  }
  if (Array.isArray(value)) {
    if (value.length < (declared.minItems ?? 0)) found.push(`${path}: too few items`);
    if (value.length > (declared.maxItems ?? Infinity)) found.push(`${path}: too many items`);
    const { items } = declared;
    if (items !== undefined) {
      value.forEach((item, i) => found.push(...deviations(extract, items, item, `${path}[${i}]`)));
    }
  }
  if (isRecord(value)) {
    // Sparse `public_metrics` are deliberate: the compactors must not assume presence (DRIFT-1).
    if (!path.endsWith('.public_metrics')) {
      for (const name of declared.required ?? []) {
        if (value[name] === undefined) found.push(`${path}.${name}: missing`);
      }
    }
    // An object declared without properties is opaque: the document says nothing about it.
    const { properties } = declared;
    if (properties !== undefined) {
      for (const [name, inner] of Object.entries(value)) {
        const property = properties[name];
        if (property !== undefined)
          found.push(...deviations(extract, property, inner, `${path}.${name}`));
        else if (declared.additionalProperties !== true) {
          found.push(`${path}.${name}: undeclared`);
        }
      }
    }
  }
  return found;
}
