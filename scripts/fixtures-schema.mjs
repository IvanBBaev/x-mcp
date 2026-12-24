// Regenerate test/schema/x-openapi-extract.json from a local copy of X's OpenAPI document.
//
//   curl -fsSL https://api.x.com/2/openapi.json -o /tmp/x-openapi.json
//   node scripts/fixtures-schema.mjs /tmp/x-openapi.json
//
// The extract holds two things, reduced to the keywords test/helpers/schema.ts checks:
//   responses  success-response schemas of the operations that have a fixture
//              (test/schema/fixture-operations.json, read by the fixtures-schema test);
//   requests   parameters and JSON body of the operations the server calls
//              (test/schema/request-operations.json, read by the request-contract test).
// Descriptions and examples are dropped. The download is a manual step on purpose: no test and
// no CI job depends on X being reachable.

import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';

const OPERATIONS = 'test/schema/fixture-operations.json';
const REQUEST_OPERATIONS = 'test/schema/request-operations.json';
const EXTRACT = 'test/schema/x-openapi-extract.json';
const KEYWORDS = new Set([
  'type',
  'required',
  'nullable',
  'enum',
  'pattern',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'additionalProperties',
]);
const SCHEMA_PREFIX = '#/components/schemas/';

const specPath = process.argv[2];
if (specPath === undefined) {
  process.stderr.write('usage: node scripts/fixtures-schema.mjs <openapi.json>\n');
  process.exit(2);
}

const spec = JSON.parse(readFileSync(specPath, 'utf8'));
const operations = JSON.parse(readFileSync(OPERATIONS, 'utf8'));
const requestOperations = JSON.parse(readFileSync(REQUEST_OPERATIONS, 'utf8'));
const schemas = {};

/** Copy a schema without prose, collecting every component it refers to. */
function reduce(schema) {
  if (schema.$ref !== undefined) {
    const name = schema.$ref.slice(SCHEMA_PREFIX.length);
    if (!schema.$ref.startsWith(SCHEMA_PREFIX) || spec.components.schemas[name] === undefined) {
      throw new Error(`unresolvable $ref ${schema.$ref}`);
    }
    if (schemas[name] === undefined) {
      schemas[name] = {}; // placeholder first: a schema may refer to itself
      schemas[name] = reduce(spec.components.schemas[name]);
    }
    return { $ref: name };
  }
  for (const unsupported of ['allOf', 'not']) {
    if (schema[unsupported] !== undefined) {
      throw new Error(`the schema checker does not implement "${unsupported}"`);
    }
  }
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties') {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [name, reduce(property)]),
      );
    } else if (key === 'items') out.items = reduce(value);
    else if (key === 'oneOf' || key === 'anyOf') out[key] = value.map(reduce);
    else if (key === 'additionalProperties') {
      // `false` is what the checker assumes; X writes it out on some schemas only.
      if (value !== false) out.additionalProperties = true;
    } else if (KEYWORDS.has(key)) out[key] = value;
  }
  return out;
}

const responses = {};
for (const operation of [...new Set(Object.values(operations))].sort()) {
  const [method, path] = operation.split(' ');
  const declared = spec.paths[path]?.[method.toLowerCase()]?.responses;
  const status = Object.keys(declared ?? {}).find((code) => code.startsWith('2'));
  const schema = declared?.[status]?.content?.['application/json']?.schema;
  if (schema === undefined) throw new Error(`${operation}: no JSON success response in the spec`);
  responses[operation] = reduce(schema);
}

/** Follow a `$ref` to a component that is not a schema (a shared parameter or body). */
function resolve(node) {
  if (node.$ref === undefined) return node;
  return resolve(
    node.$ref
      .slice(2)
      .split('/')
      .reduce((at, key) => at[key], spec),
  );
}

const requests = {};
for (const operation of [...new Set(Object.values(requestOperations))].sort()) {
  const [method, path] = operation.split(' ');
  const declared = spec.paths[path]?.[method.toLowerCase()];
  if (declared === undefined) throw new Error(`${operation}: not in the spec`);
  const request = { path: {}, query: {} };
  for (const node of [...(spec.paths[path].parameters ?? []), ...(declared.parameters ?? [])]) {
    const parameter = resolve(node);
    const group = request[parameter.in];
    if (group === undefined) {
      // XApiRequest carries no headers, so an optional header cannot be sent wrongly.
      if (parameter.required !== true) continue;
      throw new Error(`${operation}: required ${parameter.in} parameter`);
    }
    group[parameter.name] = {
      ...(parameter.required === true ? { required: true } : {}),
      schema: reduce(parameter.schema),
    };
  }
  if (declared.requestBody !== undefined) {
    const body = resolve(declared.requestBody);
    const schema = body.content?.['application/json']?.schema;
    if (schema === undefined) throw new Error(`${operation}: no JSON request body in the spec`);
    request.body = {
      ...(body.required === true ? { required: true } : {}),
      schema: reduce(schema),
    };
  }
  requests[operation] = request;
}

// One line per schema: a refresh then diffs by schema (the file is in .prettierignore).
const lines = (entries) =>
  Object.entries(entries)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, schema]) => `    ${JSON.stringify(name)}: ${JSON.stringify(schema)}`)
    .join(',\n');
writeFileSync(
  EXTRACT,
  `{
  "source": "https://api.x.com/2/openapi.json",
  "version": ${JSON.stringify(spec.info.version)},
  "responses": {
${lines(responses)}
  },
  "requests": {
${lines(requests)}
  },
  "schemas": {
${lines(schemas)}
  }
}
`,
);
process.stdout.write(
  `${EXTRACT}: OpenAPI ${spec.info.version}, ${Object.keys(responses).length} responses, ` +
    `${Object.keys(requests).length} requests\n`,
);
