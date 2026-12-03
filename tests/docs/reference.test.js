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

function hasInlineCode(text, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\`${escaped}\``).test(text);
}

function hasParameterBullet(text, paramName) {
  const escaped = paramName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^- \`${escaped}\`(?=\\s|$|[:(])`, 'm').test(text);
}

function resolveRef(ref, rootSchema) {
  const prefix = '#/definitions/';
  assert.ok(ref.startsWith(prefix), `Unsupported $ref: ${ref}`);
  const name = ref.slice(prefix.length);
  const target = rootSchema.definitions && rootSchema.definitions[name];
  assert.ok(target, `Missing definition for ${ref}`);
  return target;
}

function collectNodeProperties(node, rootSchema, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return {};
  seen.add(node);
  const merged = {};
  if (node.$ref) {
    Object.assign(merged, collectNodeProperties(resolveRef(node.$ref, rootSchema), rootSchema, seen));
  }
  for (const key of ['allOf', 'anyOf', 'oneOf']) {
    if (Array.isArray(node[key])) {
      for (const branch of node[key]) {
        Object.assign(merged, collectNodeProperties(branch, rootSchema, seen));
      }
    }
  }
  if (node.properties && typeof node.properties === 'object') {
    Object.assign(merged, node.properties);
  }
  return merged;
}

function collectConfigKeyPaths(schema, rootSchema, prefix = '') {
  const paths = [];
  const props = collectNodeProperties(schema, rootSchema);
  for (const [key, rawSub] of Object.entries(props)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    paths.push(keyPath);
    const subProps = collectNodeProperties(rawSub, rootSchema);
    if (Object.keys(subProps).length > 0) {
      paths.push(...collectConfigKeyPaths({ properties: subProps }, rootSchema, keyPath));
    }
  }
  return paths;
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

test('collectConfigKeyPaths walks properties alongside allOf, anyOf and oneOf', () => {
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
        allOf: [{ $ref: '#/definitions/extra' }],
        anyOf: [{ properties: { anyProp: { type: 'boolean' } } }],
        oneOf: [{ properties: { oneProp: { type: 'integer' } } }],
      },
    },
  };
  const paths = collectConfigKeyPaths(schema, schema);
  assert.deepEqual(paths.sort(), ['combined', 'combined.anyProp', 'combined.directProp', 'combined.fromRef', 'combined.oneProp']);
});

test('README Configuration reference documents every config.schema.json key path', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const referenceSection = extractSection(readme, '## Reference');
  const configSection = extractSection(referenceSection, '### Configuration reference');
  const schema = JSON.parse(fs.readFileSync(configSchemaPath, 'utf8'));
  const keyPaths = collectConfigKeyPaths(schema, schema);
  assert.ok(keyPaths.length > 0, 'Expected config schema key paths');

  for (const keyPath of keyPaths) {
    const genericBackendPath = keyPath.replace(/^backends\.(codex|claude|agy)\./, 'backends.<id>.');
    const documented =
      hasInlineCode(configSection, keyPath) || (genericBackendPath !== keyPath && hasInlineCode(configSection, genericBackendPath));
    assert.ok(
      documented,
      `Config key \`${keyPath}\` (or \`${genericBackendPath}\`) is missing from README.md "### Configuration reference"`,
    );
  }
});
