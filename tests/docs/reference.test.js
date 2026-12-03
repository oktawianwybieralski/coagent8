const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createToolDefinitions } = require('../../src/mcp/server.ts');

const rootDir = path.resolve(__dirname, '..', '..');
const readmePath = path.join(rootDir, 'README.md');
const configSchemaPath = path.join(rootDir, 'extensions', 'vscode', 'schemas', 'config.schema.json');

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

function collectConfigKeyPaths(schema, rootSchema, prefix = '') {
  const paths = [];
  const props = schema.properties || {};
  for (const [key, rawSub] of Object.entries(props)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    paths.push(keyPath);
    let sub = rawSub;
    if (Array.isArray(sub.allOf)) {
      const merged = { properties: {} };
      for (const entry of sub.allOf) {
        const resolved = entry.$ref ? resolveRef(entry.$ref, rootSchema) : entry;
        if (resolved && resolved.properties) {
          Object.assign(merged.properties, resolved.properties);
        }
      }
      sub = merged;
    } else if (sub.$ref) {
      sub = resolveRef(sub.$ref, rootSchema);
    }
    if (sub && sub.properties) {
      paths.push(...collectConfigKeyPaths(sub, rootSchema, keyPath));
    }
  }
  return paths;
}

function resolveRef(ref, rootSchema) {
  const prefix = '#/definitions/';
  assert.ok(ref.startsWith(prefix), `Unsupported $ref: ${ref}`);
  const name = ref.slice(prefix.length);
  const target = rootSchema.definitions && rootSchema.definitions[name];
  assert.ok(target, `Missing definition for ${ref}`);
  return target;
}

test('README Reference documents every canonical MCP tool parameter', () => {
  const readme = fs.readFileSync(readmePath, 'utf8');
  const referenceSection = extractSection(readme, '## Reference');
  const tools = createToolDefinitions();
  assert.ok(tools.length > 0, 'Expected at least one canonical tool definition');

  for (const tool of tools) {
    const toolSection = extractSection(referenceSection, `### ${tool.name}`);
    const properties = tool.inputSchema?.properties || {};
    for (const paramName of Object.keys(properties)) {
      assert.ok(
        hasInlineCode(toolSection, paramName),
        `Tool "${tool.name}" parameter \`${paramName}\` is missing from README.md "## Reference" -> "### ${tool.name}"`,
      );
    }
  }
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
