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

/**
 * Lists what an emitted CommonJS chunk loads beyond Node builtins and the `allowed` specifiers. A
 * `require` that is not called with one static string is refused too, so that aliases, guards and
 * computed specifiers cannot pass; reading `require.main` loads nothing.
 *
 * @param program ESTree of the emitted code, so that text inside strings is not read as code.
 * @returns one source excerpt per violation.
 */
function requireViolations(program, code, allowed = []) {
  const violations = [];
  const accepts = specifier => specifier !== undefined && (isBuiltin(specifier) || allowed.includes(specifier));
  const refuse = node => violations.push(code.slice(node.start, Math.min(node.end, node.start + 80)));

  function visit(node, parent) {
    if (node.type === 'ImportExpression' && !accepts(staticString(node.source))) refuse(node);
    if (node.type === 'MemberExpression' && node.object.name === 'module') {
      const property = node.computed ? staticString(node.property) : node.property.name;
      if (property === 'require') refuse(node);
    }
    if (node.type === 'Identifier' && node.name === 'require' && !isName(node, parent)) {
      const call = parent.type === 'CallExpression' && parent.callee === node;
      const main = parent.type === 'MemberExpression' && !parent.computed && parent.property.name === 'main';
      if (call) {
        if (parent.arguments.length !== 1 || !accepts(staticString(parent.arguments[0]))) refuse(parent);
      } else if (!main) refuse(parent);
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === 'string') visit(child, node);
      }
    }
  }

  visit(program, program);
  return violations;
}

module.exports = { requireViolations };
