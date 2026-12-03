const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createToolDefinitions } = require('../../src/mcp/server.ts');
const { EXECUTION_PARAMETERS } = require('../../src/mcp/schema.ts');

const rootDir = path.resolve(__dirname, '..', '..');
const readmePath = path.join(rootDir, 'README.md');
const configSchemaPath = path.join(rootDir, 'extensions', 'vscode', 'schemas', 'config.schema.json');
const SHARED_PARAM_TOOLS = new Set(['consult', 'review', 'delegate']);

function extractSection(markdown, heading) {
  const levelMatch = heading.match(/^(#+)\s+/);
  assert.ok(levelMatch, `Invalid heading: ${heading}`);
  const level = levelMatch[1].length;
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const startRegex = new RegExp(`^${escaped}\\r?$`, 'm');
  const startMatch = startRegex.exec(markdown);
  assert.ok(startMatch, `Missing section "${heading}" in README.md`);
  const afterStart = markdown.slice(startMatch.index + startMatch[0].length);
  const nextHeadingRegex = new RegExp(`^#{1,${level}}\\s+`, 'm');
  const nextMatch = nextHeadingRegex.exec(afterStart);
  return nextMatch ? afterStart.slice(0, nextMatch.index) : afterStart;
}

function stripMarkdown(text) {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\\([|`*_~])/g, '$1')
    .replace(/[`*_~]/g, '');
}

function nonSpaceLength(text) {
  return stripMarkdown(text).replace(/\s+/g, '').length;
}

function hasConfigTableRow(text, key) {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('|') || !line.endsWith('|')) continue;
    const parts = line.split(/(?<!\\)\|/);
    if (parts.length !== 6) continue;
    const cells = parts.slice(1, 5).map(cell => cell.trim());
    if (cells[0] !== `\`${key}\``) continue;
    if (nonSpaceLength(cells[1]) === 0) continue;
    if (nonSpaceLength(cells[2]) === 0) continue;
    if (nonSpaceLength(cells[3]) < 15) continue;
    return true;
  }
  return false;
}

function hasParameterBullet(text, paramName) {
  const escaped = paramName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const bulletRegex = new RegExp(`^- \`${escaped}\`\\s+\\([^\\r\\n]*?\\): ([^\\r\\n]*)$`, 'gm');
  for (const match of text.matchAll(bulletRegex)) {
    if (nonSpaceLength(match[1]) >= 20) {
      return true;
    }
  }
  return false;
}

function resolveRef(ref, rootSchema) {
  const prefix = '#/definitions/';
  assert.ok(ref.startsWith(prefix), `Unsupported $ref: ${ref}`);
  const name = ref.slice(prefix.length);
  const target = rootSchema.definitions && rootSchema.definitions[name];
  assert.ok(target, `Missing definition for ${ref}`);
  return target;
}

function collectNodePropertySchemas(node, rootSchema, seen = new Set()) {
  const map = new Map();
  if (!node || typeof node !== 'object' || seen.has(node)) return map;
  seen.add(node);

  const addEntry = (key, subSchema) => {
    if (!subSchema || typeof subSchema !== 'object') return;
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(subSchema);
  };

  const mergeFrom = other => {
    for (const [key, schemas] of collectNodePropertySchemas(other, rootSchema, seen)) {
      for (const s of schemas) addEntry(key, s);
    }
  };

  if (node.$ref) {
    mergeFrom(resolveRef(node.$ref, rootSchema));
  }
  for (const key of ['allOf', 'anyOf', 'oneOf']) {
    if (Array.isArray(node[key])) {
      for (const branch of node[key]) {
        mergeFrom(branch);
      }
    }
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const [key, subSchema] of Object.entries(node.properties)) {
      addEntry(key, subSchema);
    }
  }
  return map;
}

function collectConfigKeyPaths(schema, rootSchema, prefix = '', seenPaths = new Set()) {
  const paths = [];
  const propSchemas = collectNodePropertySchemas(schema, rootSchema);
  for (const [key, subSchemas] of propSchemas) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (!seenPaths.has(keyPath)) {
      seenPaths.add(keyPath);
      paths.push(keyPath);
    }
    for (const subSchema of subSchemas) {
      paths.push(...collectConfigKeyPaths(subSchema, rootSchema, keyPath, seenPaths));
    }
  }
  return paths;
}

function hasInlineCode(text, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\`${escaped}\``).test(text);
}

function assertConfigReference(readme, schema) {
  const referenceSection = extractSection(readme, '## Reference');
  const configSection = extractSection(referenceSection, '### Configuration reference');
  const keyPaths = collectConfigKeyPaths(schema, schema);
  assert.ok(keyPaths.length > 0, 'Expected config schema key paths');

  for (const keyPath of keyPaths) {
    const genericBackendPath = keyPath.replace(/^backends\.(codex|claude|agy)(?=\.|$)/, 'backends.<id>');
    const documented =
      hasConfigTableRow(configSection, keyPath) ||
      (genericBackendPath !== keyPath && hasConfigTableRow(configSection, genericBackendPath)) ||
      (/^backends\.(codex|claude|agy)$/.test(keyPath) &&
        hasConfigTableRow(configSection, 'backends') &&
        hasInlineCode(configSection, keyPath));
    assert.ok(
      documented,
      `Config key \`${keyPath}\` (or \`${genericBackendPath}\`) is missing its table row in README.md "### Configuration reference"`,
    );
  }
}

function assertToolReference(readme, tools) {
  const referenceSection = extractSection(readme, '## Reference');
  const sharedSection = extractSection(referenceSection, '### Shared execution parameters');

  for (const sharedParam of Object.keys(EXECUTION_PARAMETERS)) {
    assert.ok(
      hasParameterBullet(sharedSection, sharedParam),
      `Shared execution parameter \`${sharedParam}\` is missing its \`- \\\`${sharedParam}\\\`\` bullet in README.md "### Shared execution parameters"`,
    );
  }

  for (const tool of tools) {
    const toolSection = extractSection(referenceSection, `### ${tool.name}`);
    const properties = tool.inputSchema?.properties || {};
    for (const paramName of Object.keys(properties)) {
      assert.ok(
        hasInlineCode(toolSection, paramName),
        `Tool "${tool.name}" parameter \`${paramName}\` is missing from README.md "## Reference" -> "### ${tool.name}"`,
      );
      const isShared = SHARED_PARAM_TOOLS.has(tool.name) && Object.hasOwn(EXECUTION_PARAMETERS, paramName);
      if (!isShared) {
        assert.ok(
          hasParameterBullet(toolSection, paramName),
          `Tool "${tool.name}" parameter \`${paramName}\` is missing its \`- \\\`${paramName}\\\`\` bullet in README.md "### ${tool.name}"`,
        );
      }
    }
  }
}

test('README Reference documents every canonical MCP tool parameter', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const tools = createToolDefinitions();
  assert.ok(tools.length > 0, 'Expected at least one canonical tool definition');
  assertToolReference(readme, tools);
});

test('removing a parameter bullet from README Reference fails validation', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const tools = createToolDefinitions();

  const withoutSharedBullet = readme.replace(/^- `model`(?=\s|$).*$/m, '');
  assert.throws(() => assertToolReference(withoutSharedBullet, tools), /Shared execution parameter `model`/);

  const withoutToolBullet = readme.replace(/^- `reviewer_checks`(?=\s|$).*$/m, '');
  assert.throws(() => assertToolReference(withoutToolBullet, tools), /Tool "review" parameter `reviewer_checks`/);
});

test('emptying a parameter bullet in README Reference fails validation', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const tools = createToolDefinitions();

  const emptiedToolBullet = readme.replace(/^- `reviewer_checks`(?=\s|$).*$/m, '- `reviewer_checks`');
  assert.throws(() => assertToolReference(emptiedToolBullet, tools), /Tool "review" parameter `reviewer_checks`/);
});

test('emptying a parameter bullet description in README Reference fails validation', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const tools = createToolDefinitions();

  const metadataOnlyBullet = readme.replace(/^(- `reviewer_checks`\s+\([^\r\n]*?\): ).*$/m, '$1');
  assert.throws(() => assertToolReference(metadataOnlyBullet, tools), /Tool "review" parameter `reviewer_checks`/);
});

test('collectConfigKeyPaths merges repeated properties across composition branches', () => {
  const schema = {
    definitions: {
      extra: {
        type: 'object',
        properties: {
          fromRef: { type: 'string' },
        },
      },
    },
    properties: {
      combined: {
        type: 'object',
        properties: {
          directProp: { type: 'string' },
        },
        allOf: [
          { $ref: '#/definitions/extra' },
          { properties: { repeated: { type: 'object', properties: { firstBranch: { type: 'string' } } } } },
          { properties: { repeated: { type: 'object', properties: { secondBranch: { type: 'number' } } } } },
        ],
        anyOf: [{ properties: { anyProp: { type: 'boolean' } } }],
        oneOf: [{ properties: { oneProp: { type: 'integer' } } }],
      },
    },
  };
  const paths = collectConfigKeyPaths(schema, schema);
  assert.deepEqual(paths.sort(), [
    'combined',
    'combined.anyProp',
    'combined.directProp',
    'combined.fromRef',
    'combined.oneProp',
    'combined.repeated',
    'combined.repeated.firstBranch',
    'combined.repeated.secondBranch',
  ]);
});

test('README Configuration reference documents every config.schema.json key path', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const schema = JSON.parse(fs.readFileSync(configSchemaPath, 'utf8'));
  assertConfigReference(readme, schema);
});

test('removing a config table row from README Configuration reference fails validation', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const schema = JSON.parse(fs.readFileSync(configSchemaPath, 'utf8'));
  const withoutRow = readme.replace(/^\| `routing\.strategy` \|.*$/m, '');
  assert.throws(() => assertConfigReference(withoutRow, schema), /Config key `routing\.strategy`/);
});

test('emptying a config table row in README Configuration reference fails validation', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const schema = JSON.parse(fs.readFileSync(configSchemaPath, 'utf8'));
  const emptiedRow = readme.replace(/^\| `routing\.strategy` \|.*$/m, '| `routing.strategy` | | | |');
  assert.throws(() => assertConfigReference(emptiedRow, schema), /Config key `routing\.strategy`/);
});
