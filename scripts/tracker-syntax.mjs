/**
 * Syntax checks on the built tracker bundle, kept apart from
 * `build-tracker.mjs` because that script builds on import and this has to be
 * testable on its own (`tests/unit/tracker-syntax.test.ts`).
 */
import ts from 'typescript'

/**
 * The first call with spread arguments anywhere inside an optional chain —
 * `f?.(...a)`, `o?.m(x, ...a)`, `o?.a.b(...a)` — or `null` if there is none.
 * Chrome and Edge before 91 mishandle exactly this (see `supported` in
 * `build-tracker.mjs`), so
 * the bundle may not contain one. Read off a real parse of the output rather
 * than a pattern over its text, which misses the forms a minifier produces.
 */
export function spreadInOptionalChain(code) {
  const file = ts.createSourceFile('oa.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  let found = null
  const visit = (node) => {
    if (found !== null) return
    if (
      ts.isCallExpression(node) &&
      ts.isOptionalChain(node) &&
      node.arguments.some((argument) => ts.isSpreadElement(argument))
    ) {
      found = node.getText(file)
    } else {
      ts.forEachChild(node, visit)
    }
  }
  visit(file)
  return found
}
