/**
 * Every oracle owns production code, so every `oracleProperty` call names it
 * in an `owns` list (decision by Kyle Mathews (GitHub KyleAMathews),
 * 2026-12-09). Without the list, the gap check judges none of that code, and
 * registration fails when the file runs. This rule reports the call before
 * it runs: a call of the identifier `oracleProperty` with no argument, or
 * whose options show that they name no `owns` list. It reads the options as
 * the gap check reads them (`@tanstack/oracles/declarations`, decision of
 * 2026-12-10): through a `const`, parentheses, `as`, and `satisfies`, with
 * the properties of each object they spread, and with an `owns` key in any
 * static spelling (`owns`, `'owns'`, `['owns']`, the shorthand). A call
 * whose every `owns` list has no entries names no code either, and
 * registration refuses it too, so the rule reports it as `emptyOwns`
 * (decision of 2026-12-10).
 *
 * Limits: options that spread a value it cannot read, such as a helper's
 * parameter, or that have a computed key it cannot read, may carry the list,
 * so the rule does not report them; registration does. So are options that
 * it cannot read at all. A call of `oracleProperty` under another local name
 * is not read.
 */
import { declarationsOf } from '@tanstack/oracles/declarations'

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: `problem`,
    docs: {
      description: `Report an oracleProperty call without an owns list: every oracle owns the production code it judges.`,
    },
    schema: [],
    messages: {
      emptyOwns: `This \`owns\` list is empty: name the production code whose public guarantees this oracle states, as \`owns: ['src/x.ts#fn']\`. Registration refuses an empty list.`,
      missingOwns: `\`oracleProperty\` needs an \`owns\` list: name the production code whose public guarantees this oracle states, as \`owns: ['src/x.ts#fn']\`. Without it the gap check judges none of that code, and registration fails.`,
    },
  },
  create(context) {
    return {
      Program() {
        const { sourceCode } = context
        const { calls } = declarationsOf(context.filename, sourceCode.text)
        for (const call of calls)
          if (call.list === `missing` || call.list === `empty`)
            context.report({
              loc: {
                start: sourceCode.getLocFromIndex(call.start),
                end: sourceCode.getLocFromIndex(call.end),
              },
              messageId: call.list === `missing` ? `missingOwns` : `emptyOwns`,
            })
      },
    }
  },
}
