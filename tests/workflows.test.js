const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflowsDir = path.resolve(__dirname, '..', '.github', 'workflows');

function readWorkflow(name) {
  return fs.readFileSync(path.join(workflowsDir, name), 'utf8');
}

const publishWorkflows = ['openvsx-publish.yml', 'mcp-registry-publish.yml', 'marketplace-publish.yml'];

test('publish workflows trigger on release published and manual workflow_dispatch tag', () => {
  for (const name of publishWorkflows) {
    const content = readWorkflow(name);
    assert.match(content, /^on:\s*\r?\n\s+release:\s*\r?\n\s+types:\s*\[published\]/m, `${name} triggers on release published`);
    assert.match(
      content,
      /workflow_dispatch:\s*\r?\n\s+inputs:\s*\r?\n\s+tag:\s*\r?\n\s+description:.*\r?\n\s+required:\s*true\s*\r?\n\s+type:\s*string/,
      `${name} accepts a required workflow_dispatch tag input`,
    );
    assert.match(content, /github\.event\.release\.tag_name \|\| inputs\.tag/, `${name} resolves TAG from release or dispatch input`);
    assert.match(
      content,
      /^\s+if:\s*github\.repository == 'oktawianwybieralski\/coagent8' && startsWith\(github\.event\.release\.tag_name \|\| inputs\.tag,\s*'v'\)/m,
      `${name} runs only in oktawianwybieralski/coagent8 for tags starting with v`,
    );
  }
});

test('publish workflows require a published non-draft GitHub Release before downloading or publishing', () => {
  for (const name of publishWorkflows) {
    const content = readWorkflow(name);
    const regexCheck = /\[\[ "\$TAG" =~ \^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$ \]\]/;
    const releaseCheck = /gh release view "\$TAG" --repo "\$GITHUB_REPOSITORY" --json isDraft,isPrerelease -q '\.isDraft'/;
    assert.match(content, /GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/, `${name} passes GITHUB_TOKEN to gh`);
    assert.match(content, regexCheck, `${name} validates vX.Y.Z tag format`);
    assert.match(content, releaseCheck, `${name} checks that the tag is a published non-draft release`);
    assert.match(
      content,
      /\[ "\$is_draft" = "false" \] \|\| \{ echo "::error::/,
      `${name} fails with ::error:: when release is draft or missing`,
    );

    const regexPos = content.search(regexCheck);
    const releasePos = content.search(releaseCheck);
    assert.ok(releasePos > regexPos, `${name} verifies published release right after tag regex validation`);

    const downloadPos = content.search(/gh release download\b/);
    if (downloadPos !== -1) {
      assert.ok(releasePos < downloadPos, `${name} verifies published release before downloading release assets`);
    }
    const publishPos = content.search(/(?:ovsx@1\.4\.0 publish|@vscode\/vsce@4\.1\.1 publish|\.\/mcp-publisher publish)\b/);
    assert.ok(publishPos > releasePos, `${name} verifies published release before publishing`);
  }
});

test('openvsx-publish.yml uses OIDC trusted publishing and verifies release provenance', () => {
  const content = readWorkflow('openvsx-publish.yml');
  assert.match(content, /^permissions:\s*\r?\n[\s\S]*?^\s+contents:\s*read\b/m);
  assert.match(content, /^permissions:\s*\r?\n[\s\S]*?^\s+id-token:\s*write\b/m);
  assert.match(content, /^permissions:\s*\r?\n[\s\S]*?^\s+attestations:\s*read\b/m);
  assert.doesNotMatch(content, /\bvars\./, 'openvsx-publish.yml has no repository-variable gate');
  assert.doesNotMatch(content, /^\s+environment:/m, 'openvsx-publish.yml has no GitHub environment gate');
  assert.match(content, /gh release download\b/);
  assert.match(content, /sha256sum --check --ignore-missing --strict SHA256SUMS/);
  assert.match(content, /gh attestation verify\b/);
  assert.match(content, /--signer-workflow "\$GITHUB_REPOSITORY\/\.github\/workflows\/release\.yml"/);
  assert.match(content, /\bovsx@1\.4\.0 publish\b/);
  assert.match(content, /--trusted-publishing\b/);
  assert.match(content, /--skip-duplicate\b/);
});

test('mcp-registry-publish.yml uses OIDC, verifies cosign signature and waits for npm', () => {
  const content = readWorkflow('mcp-registry-publish.yml');
  assert.match(content, /^permissions:\s*\r?\n[\s\S]*?^\s+contents:\s*read\b/m);
  assert.match(content, /^permissions:\s*\r?\n[\s\S]*?^\s+id-token:\s*write\b/m);
  assert.match(content, /MCP_PUBLISHER_VERSION:\s*v1\.8\.21\b/);
  assert.match(content, /sigstore\/cosign-installer@[0-9a-f]{40}\b/);
  assert.match(content, /cosign verify-blob\b/);
  assert.match(content, /npm view "coagent8@\$version" version/);
  assert.match(
    content,
    /curl -fsS "https:\/\/registry\.modelcontextprotocol\.io\/v0\.1\/servers\/io\.github\.oktawianwybieralski%2Fcoagent8\/versions\/\$version"/,
  );
  assert.match(content, /\.\/mcp-publisher login github-oidc\b/);
  assert.match(content, /\.\/mcp-publisher publish\b/);
});

test('marketplace-publish.yml uses OIDC trusted publishing and verifies release provenance', () => {
  const content = readWorkflow('marketplace-publish.yml');
  assert.match(content, /^permissions:\s*\r?\n[\s\S]*?^\s+contents:\s*read\b/m);
  assert.match(content, /^permissions:\s*\r?\n[\s\S]*?^\s+id-token:\s*write\b/m);
  assert.match(content, /^permissions:\s*\r?\n[\s\S]*?^\s+attestations:\s*read\b/m);
  assert.doesNotMatch(content, /\bvars\./, 'marketplace-publish.yml has no repository-variable gate');
  assert.doesNotMatch(content, /^\s+environment:/m, 'marketplace-publish.yml has no GitHub environment gate');
  assert.match(content, /gh release download\b/);
  assert.match(content, /sha256sum --check --ignore-missing --strict SHA256SUMS/);
  assert.match(content, /gh attestation verify\b/);
  assert.match(content, /--signer-workflow "\$GITHUB_REPOSITORY\/\.github\/workflows\/release\.yml"/);
  assert.match(content, /@vscode\/vsce@4\.1\.1 publish\b/);
  assert.match(content, /--oidc\b/);
  assert.match(content, /--skip-duplicate\b/);
});

test('no workflow references secrets.OVSX_PAT, secrets.VSCE_PAT or vars.MARKETPLACE_PUBLISHING', () => {
  const files = fs.readdirSync(workflowsDir).filter(name => name.endsWith('.yml') || name.endsWith('.yaml'));
  assert.ok(files.length > 0);
  for (const name of files) {
    const content = readWorkflow(name);
    assert.doesNotMatch(content, /secrets\.OVSX_PAT/, `${name} must not reference secrets.OVSX_PAT`);
    assert.doesNotMatch(content, /secrets\.VSCE_PAT/, `${name} must not reference secrets.VSCE_PAT`);
    assert.doesNotMatch(content, /vars\.MARKETPLACE_PUBLISHING/, `${name} must not reference vars.MARKETPLACE_PUBLISHING`);
  }
});
