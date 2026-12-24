// Regenerate test/schema/x-openapi-extract.json from a local copy of X's OpenAPI document.
//
//   curl -fsSL https://api.x.com/2/openapi.json -o /tmp/x-openapi.json
//   node scripts/fixtures-schema.mjs /tmp/x-openapi.json
//
// The extract holds the success-response schemas of the operations that have a fixture
// (test/schema/fixture-operations.json), reduced to the keywords the
// fixtures-schema test checks. Descriptions and examples are dropped. The download is a manual
// step on purpose: no test and no CI job depends on X being reachable.

import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';

const OPERATIONS = 'test/schema/fixture-operations.json';
const EXTRACT = 'test/schema/x-openapi-extract.json';
const KEYWORDS = new Set([
  'type',
  'required',
  'nullable',
  'enum',
  'pattern',
  'minItems',
  'maxItems',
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
  for (const unsupported of ['allOf', 'anyOf', 'not']) {
    if (schema[unsupported] !== undefined) {
      throw new Error(`the fixtures-schema checker does not implement "${unsupported}"`);
    }
  }
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties') {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [name, reduce(property)]),
      );
    } else if (key === 'items') out.items = reduce(value);
    else if (key === 'oneOf') out.oneOf = value.map(reduce);
    else if (key === 'additionalProperties') out.additionalProperties = true;
    else if (KEYWORDS.has(key)) out[key] = value;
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
  "schemas": {
${lines(schemas)}
  }
}
`,
);
process.stdout.write(
  `${EXTRACT}: OpenAPI ${spec.info.version}, ${Object.keys(responses).length} operations\n`,
);
