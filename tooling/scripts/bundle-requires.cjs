'use strict';

const { isBuiltin } = require('node:module');

/** The value of a string literal or of a template without substitutions, else undefined. */
function staticString(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return undefined;
}

/** A name written as a property or key refers to no binding. */
function isName(node, parent) {
  if (parent.type === 'MemberExpression') return parent.property === node && !parent.computed;
  return (
    ['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent.type) &&
    parent.key === node &&
    !parent.computed &&
    !parent.shorthand
  );
}

/** The name of a member that is written out, `a.b`, `a?.b` or `a['b']`, else undefined. */
function memberName(node) {
  return node.computed ? staticString(node.property) : node.property.name;
}

function isCompared(node, parent) {
  return parent.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(parent.operator);
}

/** The reads of `require.main` that hand on neither the module object nor its `require`. */
function isHarmlessMain(main, parent) {
  if (parent.type === 'UnaryExpression') return parent.operator === '!';
  if (parent.type === 'MemberExpression') return parent.object === main && memberName(parent) === 'filename';
  return isCompared(main, parent);
}

/**
 * Lists what an emitted CommonJS chunk loads beyond Node builtins and the `allowed` specifiers. A
 * `require` that is not called with one static string is refused too, so that aliases, guards and
 * computed specifiers cannot pass.
 *
 * `require.main` and `module` carry a `require` of their own, so only the uses that cannot reach
 * it pass: `require.main` compared, negated or read for its `filename`, and `module` compared or
 * read for its `exports`.
 *
 * Not seen: a loader reached without the names `require` and `module`, such as
 * `process.mainModule`, `arguments` of the module wrapper, `eval` and `Function`, or
 * `createRequire` and `Module._load` of the builtin `node:module`.
 *
 * @param program ESTree of the emitted code, so that text inside strings is not read as code.
 * @returns one source excerpt per violation.
 */
function requireViolations(program, code, allowed = []) {
  const violations = [];
  const accepts = specifier => specifier !== undefined && (isBuiltin(specifier) || allowed.includes(specifier));
  const refuse = node => violations.push(code.slice(node.start, Math.min(node.end, node.start + 80)));
  // A call of the refused member shows in the excerpt what it loads.
  const refuseUse = (node, parent) => refuse(parent?.type === 'CallExpression' && parent.callee === node ? parent : node);

  function visit(node, ancestors) {
    const [parent, grandparent, above] = ancestors;
    if (node.type === 'ImportExpression' && !accepts(staticString(node.source))) refuse(node);
    if (node.type === 'Identifier' && node.name === 'module' && !isName(node, parent)) {
      const exported = parent.type === 'MemberExpression' && memberName(parent) === 'exports';
      if (!exported && !isCompared(node, parent)) refuseUse(parent, grandparent);
    }
    if (node.type === 'Identifier' && node.name === 'require' && !isName(node, parent)) {
      const call = parent.type === 'CallExpression' && parent.callee === node;
      const main = parent.type === 'MemberExpression' && !parent.computed && parent.property.name === 'main';
      if (call) {
        if (parent.arguments.length !== 1 || !accepts(staticString(parent.arguments[0]))) refuse(parent);
      } else if (!main) refuse(parent);
      else if (!isHarmlessMain(parent, grandparent)) refuseUse(grandparent, above);
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === 'string') visit(child, [node, ...ancestors]);
      }
    }
  }

  visit(program, [program]);
  return violations;
}

module.exports = { requireViolations };
