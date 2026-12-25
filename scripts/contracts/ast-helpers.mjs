// L148 — shared TypeScript AST helpers for contract-generation scripts
// (`generate-contract-schemas.mjs`, `canonical-enums.mjs`, `emit-backend-descriptors.mjs`).
// Unwraps type assertions / `Object.freeze(...)` wrappers and reads string-literal unions
// fail-closed so an unsupported union member never silently shortens a generated contract.

import ts from 'typescript';

export function unwrapExpression(node) {
  let current = node;
  while (
    ts.isAsExpression(current)
    || ts.isTypeAssertionExpression(current)
    || ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  if (
    ts.isCallExpression(current)
    && ts.isPropertyAccessExpression(current.expression)
    && current.expression.getText() === 'Object.freeze'
    && current.arguments.length > 0
  ) {
    return unwrapExpression(current.arguments[0]);
  }
  return current;
}

/**
 * Recursively collect every string-literal member of a TypeScript type node.
 * Throws a clear error on any unsupported member (such as a type reference, number literal,
 * template type, or keyword) rather than silently dropping it.
 */
export function collectStringUnion(typeNode, context = 'string union', sourceFile) {
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return collectStringUnion(typeNode.type, context, sourceFile);
  }
  if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
    return [typeNode.literal.text];
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.flatMap((child) => collectStringUnion(child, context, sourceFile));
  }
  const rendered = sourceFile ? typeNode.getText(sourceFile) : ts.SyntaxKind[typeNode.kind];
  throw new Error(
    `${context}: unsupported union member (${ts.SyntaxKind[typeNode.kind]}: ${rendered}); expected string literal`
  );
}
