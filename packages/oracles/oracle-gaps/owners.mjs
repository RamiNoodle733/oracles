// Ownership: which oracle files judge a function.
//
// An oracle file names what it owns in an `owns` list: on its
// `oracleProperty({ owns: [...] })` call, or on the call of a wrapper that
// forwards it to `oracleProperty`, such as `registerX('id', { owns: [...] })`.
// The CLI reads every argument of every call in the test file that is an
// object, so it needs no knowledge of a project's wrappers (maintainer
// decision, 2026-11-11). How it reads an object, its `owns` key, and its
// list, in any standard JavaScript form, is declarations.mjs, which the lint
// rules share. A file that never calls `oracleProperty` is still
// an oracle file when it passes `owns` to a wrapper that it imports, so
// every test file is read. An `owns` key inside an assertion's arguments is
// data that the test compares, so it is not read: an `expect` chain
// (`expect(x).toEqual({ owns: [...] })`, `.not`, `.soft`, a computed
// matcher, an aliased `expect`), `assert` and its members, `chai`,
// `expectTypeOf`, `assertType`, and every binding imported from Node's
// `assert` (`import { deepStrictEqual } from 'node:assert'`, a default, or a
// namespace). A local function named like an assertion, such as `function
// assert() {}`, is also skipped, which is a limit. Limits: the CLI cannot see whether a
// wrapper forwards the list, so one that drops it still makes the file an
// owner, and a wrapper called inside an assertion's arguments is not read.
// An `owns` key in an object passed to any other call, such as a domain
// object passed to a factory, or to `chai` or Vitest's assertions under a
// default or namespace import name, also makes the file an oracle file, and
// it refuses the run when its value is not a list that it can read.
// Each
// entry is a source path relative to the package, in any spelling that
// names the package's file (args.mjs, packagePath), either alone (the whole
// file) or with an entry function after the first `#` (`src/x.ts#run`,
// `src/x.ts#Class.method`, `src/x.ts#Class.#private`).
// Listing an entry function creates the oracle's obligation for that function.
// Its text, every function defined inside it
// whether or not anything refers to it, and its static reference tree within
// the package, as the TypeScript type checker resolves it: every function, method, or
// class that its body refers to, whether it calls it by name, through an
// import or its alias, through `this` or a typed field, through `.bind`, or
// passes it as a value. A class passed as a value brings all its methods;
// `new C()` brings only C's constructor (maintainer decision). The tree
// is read from the source, not from what any test ran, so code an oracle
// never reaches stays owned and shows up as a gap rather than dropping out of
// the oracle's scope. It stops at the package's boundary: a declaration
// outside the package, such as another package or the standard library, is
// not followed (maintainer decisions of 2026-11-05).
//
// A function is a function declaration, a method, accessor, or field
// function of a class (named `Class.member`), a constructor (named
// `Class.constructor`), or any other function with a name: a function
// assigned to a variable, or a method, accessor, or function property of an
// object literal (named by its property). A function exported with no name
// of its own takes the name an import gives it: `default` for `export default
// function () {}`, `export default <function>`, and CommonJS's
// `module.exports = <function>`, and its export's name for CommonJS's
// `exports.name = <function>` (so `exports.default` is `default`; F24),
// through parentheses and chained assignments. An import of it reaches it
// through its export.
// Module-level data is a unit of its
// own, as a function is: a variable declared at the top of a module whose
// initializer is not a function, named by its variable (`src/x.ts#TABLE`), in a
// top-level variable statement. A function that reads it brings it into its
// tree, with what its initializer refers to outside the functions it holds,
// and an owns entry may name it. A function its initializer holds, such as an
// object literal's method or function property, is a unit of its own, owned
// where something refers to it, not because the declaration's text holds it:
// a static property read (`obj.a` or `obj['a']`) brings only that property
// and leaves sibling functions uncovered, and naming the declaration in an
// `owns` entry (`src/x.ts#TABLE`) leaves its functions to their callers.
// When an owned body indexes a data declaration dynamically (`handlers[key]`)
// or uses it as a whole value (`dispatch(handlers)`, `Object.values(handlers)`),
// which member is called is unknown statically, so it brings every function
// defined inside the declaration's initializer, just as a class passed as a
// value brings all its methods. A mutant belongs to
// the innermost unit whose lines hold it. Two functions may share a name, as a getter and
// its setter do, or two nested helpers; each is still its own function, and
// owns entry that names them lists them all. A function's reachable owners are
// the oracle files whose trees contain it; its listing owners are the files
// whose entries name it, or name its whole source. A kill by any reachable
// owner counts. A survivor is a gap only when it has a listing owner; otherwise
// it is reported as `uncovered`, a warning rather than a gap.
import { relative, resolve } from 'node:path'
import { isOutside } from './args.mjs'
import { posix } from './paths.mjs'

/**
 * An owns entry's file and function. The file ends at the first `#`, so a
 * private member is named `src/x.ts#Class.#member`.
 */
export function splitEntry(entry) {
  const at = entry.indexOf(`#`)
  return at < 0 ? [entry, undefined] : [entry.slice(0, at), entry.slice(at + 1)]
}

/**
 * The value an export or an assignment gives: an export assignment's
 * expression, or an assignment's right-hand side, through parentheses and
 * chained assignments (`module.exports = exports = fn`).
 */
function assignedValue(ts, node) {
  const assigns = (n) =>
    ts.isBinaryExpression(n) &&
    n.operatorToken.kind === ts.SyntaxKind.EqualsToken
  let value = ts.isExportAssignment(node)
    ? node.expression
    : assigns(node)
      ? node.right
      : undefined
  while (value && (ts.isParenthesizedExpression(value) || assigns(value)))
    value = ts.isParenthesizedExpression(value) ? value.expression : value.right
  return value
}

/**
 * The functions of one source file, in document order, each with its name,
 * its node, the class it is a member of (if any), and its line span.
 */
export function functionsIn(ts, file) {
  const functions = []
  const isFunction = (node) =>
    node !== undefined &&
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
  // A function exported with no name of its own, by the name an import
  // gives it, and its node: `default` for `export default function () {}`,
  // `export default <function>`, and CommonJS's `module.exports =
  // <function>`; a CommonJS `exports.name = <function>` (or
  // `module.exports.name`) by its export's name, so `exports.default` is
  // `default` too.
  const exportedAs = (node) => {
    if (ts.isFunctionDeclaration(node) && !node.name && node.body)
      return [`default`, node]
    const value = assignedValue(ts, node)
    if (!isFunction(value)) return undefined
    if (ts.isExportAssignment(node)) return [`default`, value]
    const target = /^(module\.exports|(?:module\.)?exports\.([\w$]+))$/.exec(
      node.left.getText(file),
    )
    return target ? [target[2] ?? `default`, value] : undefined
  }
  const visit = (node) => {
    const cls =
      node.parent && ts.isClassLike(node.parent) ? node.parent : undefined
    const named = (text) =>
      cls ? `${cls.name?.text ?? `<class>`}.${text}` : text
    const hasBody =
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isConstructorDeclaration(node)) &&
      node.body !== undefined
    // A function written as the value of a name: a variable, a class field,
    // or an object literal's property.
    const valued =
      (ts.isVariableDeclaration(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isPropertyAssignment(node)) &&
      isFunction(node.initializer) &&
      (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name))
    // Module-level data: a top-level variable whose value is not a function.
    // Its node is the declaration, whose initializer is its text.
    const data =
      ts.isVariableDeclaration(node) &&
      node.initializer !== undefined &&
      !valued &&
      ts.isIdentifier(node.name) &&
      ts.isVariableStatement(node.parent.parent) &&
      ts.isSourceFile(node.parent.parent.parent)
    const exported = exportedAs(node)
    if (exported)
      functions.push({
        name: exported[0],
        node: exported[1],
        start: node.getStart(file),
        end: node.end,
      })
    else if (
      (hasBody || valued || data) &&
      (node.name || ts.isConstructorDeclaration(node))
    )
      functions.push({
        name: named(node.name ? node.name.getText(file) : `constructor`),
        node: valued ? node.initializer : node,
        cls,
        start: node.getStart(file),
        end: node.end,
      })
    ts.forEachChild(node, visit)
  }
  visit(file)
  return functions
}

/**
 * Owners by source and function. `oracles` maps each oracle file to its
 * `owns` entries; `program` is a TypeScript program over the package's
 * sources and `pkg` the package's directory. `progress` is called for each
 * function walked and after each entry.
 */
export function ownership(ts, program, pkg, oracles, progress = () => {}) {
  const checker = program.getTypeChecker()
  const inPackage = (fileName) => {
    const path = relative(pkg, fileName)
    return (
      !isOutside(path) &&
      !path
        .split(process.platform === `win32` ? /[\\\\/]/ : `/`)
        .includes(`node_modules`)
    )
  }
  const indexed = new Map()
  const functionsOf = (source) => {
    if (!indexed.has(source)) {
      const file = program.getSourceFile(posix(resolve(pkg, source)))
      indexed.set(source, file ? functionsIn(ts, file) : [])
    }
    return indexed.get(source)
  }
  // The package functions a declaration names: itself, or, for a class used
  // as a value, all its members. `new C()` names only C's constructor; C's
  // members are owned where the tree refers to them. For a data declaration
  // used dynamically (`obj[key]`) or as a whole value (`fn(obj)`), which
  // member is called is unknown statically, so it brings every function
  // defined inside its value; a static property read (`obj.a`, `obj['a']`)
  // brings only the data unit itself.
  const targetsOf = (declaration, constructed, wholeValue) => {
    const file = declaration.getSourceFile()
    if (!inPackage(file.fileName)) return []
    const functions = functionsOf(posix(relative(pkg, file.fileName)))
    if (ts.isClassDeclaration(declaration) && declaration.name)
      return functions.filter(
        (fn) =>
          fn.cls === declaration &&
          (!constructed || ts.isConstructorDeclaration(fn.node)),
      )
    // An unnamed export is reached through its export: an export
    // assignment, a CommonJS assignment, or, for `exports.name`, the
    // property its assignment sets.
    const value =
      declaration.initializer ??
      assignedValue(
        ts,
        ts.isPropertyAccessExpression(declaration)
          ? declaration.parent
          : declaration,
      )
    const span =
      wholeValue &&
      !constructed &&
      value !== undefined &&
      !ts.isParameter(declaration)
        ? [value.getStart(file), value.end]
        : undefined
    return functions.filter(
      (fn) =>
        fn.node === declaration ||
        fn.node === value ||
        (span !== undefined && fn.start >= span[0] && fn.end <= span[1]),
    )
  }
  // The expression that evaluates a reference identifier: `a.b` for the
  // property name `b`, unwrapped through parentheses, type assertions, and
  // non-null assertions.
  const referenceExpression = (child) => {
    let ref =
      ts.isPropertyAccessExpression(child.parent) && child.parent.name === child
        ? child.parent
        : child
    while (
      ref.parent &&
      (ts.isParenthesizedExpression(ref.parent) ||
        ts.isAsExpression(ref.parent) ||
        ts.isSatisfiesExpression(ref.parent) ||
        ts.isNonNullExpression(ref.parent) ||
        ts.isTypeAssertionExpression(ref.parent))
    )
      ref = ref.parent
    return ref
  }
  // Static string-literal element access (`obj['a']`) when the type checker
  // resolves that property on `ref`.
  const staticPropertySymbol = (ref) => {
    if (
      ref.parent &&
      ts.isElementAccessExpression(ref.parent) &&
      ref.parent.expression === ref &&
      ts.isStringLiteralLike(ref.parent.argumentExpression)
    )
      return checker
        .getTypeAtLocation(ref)
        .getNonNullableType()
        .getProperty(ref.parent.argumentExpression.text)
    return undefined
  }
  // A static property access (`obj.a` or a resolved `obj['a']`), a type-only
  // query (`typeof obj`), or a runtime `typeof obj` does not pass the whole
  // object as a value; any other use (such as `obj[key]` or `fn(obj)`) does.
  const isWholeValue = (ref, staticProp) =>
    !ts.isPartOfTypeNode(ref) &&
    !(ref.parent && ts.isTypeOfExpression(ref.parent)) &&
    !(
      ref.parent &&
      ts.isPropertyAccessExpression(ref.parent) &&
      ref.parent.expression === ref
    ) &&
    staticProp === undefined
  const resolveUsage = (symbol, ref) => {
    const constructed =
      ref.parent !== undefined &&
      ts.isNewExpression(ref.parent) &&
      ref.parent.expression === ref
    const staticProp = staticPropertySymbol(ref)
    const wholeValue = !constructed && isWholeValue(ref, staticProp)
    const resolved = []
    for (const declaration of symbol?.declarations ?? [])
      resolved.push(...targetsOf(declaration, constructed, wholeValue))
    if (staticProp)
      resolved.push(
        ...resolveUsage(staticProp, referenceExpression(ref.parent)),
      )
    return resolved
  }
  // Every package function, method, or class an owned body refers to.
  const referencesOf = (node) => {
    const found = []
    const visit = (child) => {
      // A property name in an object literal (`{ a: expr }`) declares the
      // property rather than referring to it; a shorthand property (`{ a }`)
      // also refers to the binding `a`.
      const isPropertyName =
        child.parent !== undefined &&
        ts.isPropertyAssignment(child.parent) &&
        child.parent.name === child
      if (
        (ts.isIdentifier(child) || ts.isPrivateIdentifier(child)) &&
        !isPropertyName
      ) {
        let symbol =
          child.parent !== undefined &&
          ts.isShorthandPropertyAssignment(child.parent) &&
          child.parent.name === child
            ? checker.getShorthandAssignmentValueSymbol(child.parent)
            : checker.getSymbolAtLocation(child)
        if (symbol && symbol.flags & ts.SymbolFlags.Alias)
          symbol = checker.getAliasedSymbol(symbol)
        found.push(...resolveUsage(symbol, referenceExpression(child)))
      }
      // A function in module data's initializer is a unit of its own,
      // reached only when something refers to it.
      if (!(data && ts.isFunctionLike(child))) ts.forEachChild(child, visit)
    }
    // A function's body, or module data's initializer.
    const data = node.body === undefined
    const text = node.body ?? node.initializer
    if (text) visit(text)
    return found
  }
  // What each function refers to, resolved once: a function's references
  // depend on its text alone, not on the entry whose tree reaches it, and
  // the trees of a package's entries overlap. Resolving them again for each
  // entry was the analysis's cost: 110 s on TanStack DB's `db` package (122
  // oracle files, 1,985 entries), 3.3 s with each resolved once, with every
  // owner the same (issue #173).
  // Owners by function, and a whole file's owners by its source.
  const owners = new Map()
  const listings = new Map()
  const add = (key, oracle) =>
    owners.set(key, new Set([...(owners.get(key) ?? []), oracle]))
  const list = (key, oracle) =>
    listings.set(key, new Set([...(listings.get(key) ?? []), oracle]))
  // The references live in this block only: the walk needs them, and the
  // ownership that a memo keeps does not (review of #383).
  {
    const references = new Map()
    const referencesFrom = (fn) => {
      if (!references.has(fn)) references.set(fn, referencesOf(fn.node))
      return references.get(fn)
    }
    for (const [oracle, entries] of oracles)
      for (const entry of entries) {
        const [source, entryFunction] = splitEntry(entry)
        if (entryFunction === undefined) {
          add(source, oracle)
          list(source, oracle)
          continue
        }
        const seen = new Set()
        const listed = new Set()
        // Listing a function reaches its whole text, every function defined in it
        // whether or not anything calls it (a gap there often marks dead
        // code), and what its text refers to outside it (maintainer
        // decision, 2026-11-08).
        const walk = (fn) => {
          if (seen.has(fn)) return
          seen.add(fn)
          add(fn, oracle)
          progress()
          // The functions in a function's text follow it in document order.
          // Module data owns only its own sites, not the functions it holds.
          const functions = ts.isVariableDeclaration(fn.node)
            ? []
            : functionsOf(
                posix(relative(pkg, fn.node.getSourceFile().fileName)),
              )
          for (
            let at = functions.indexOf(fn) + 1;
            at < functions.length && functions[at].start < fn.end;
            at += 1
          )
            walk(functions[at])
          for (const next of referencesFrom(fn)) walk(next)
        }
        // Listing a function lists every function defined in its text, called
        // or not (maintainer decision, 2026-11-08). References outside that
        // text earn kill credit through `walk`, but do not create obligations.
        const listText = (fn) => {
          if (listed.has(fn)) return
          listed.add(fn)
          list(fn, oracle)
          if (ts.isVariableDeclaration(fn.node)) return
          const functions = functionsOf(
            posix(relative(pkg, fn.node.getSourceFile().fileName)),
          )
          for (
            let at = functions.indexOf(fn) + 1;
            at < functions.length && functions[at].start < fn.end;
            at += 1
          )
            listText(functions[at])
        }
        for (const fn of functionsOf(source))
          if (fn.name === entryFunction) {
            listText(fn)
            walk(fn)
          }
        progress()
      }
  }
  return {
    ...queries(functionsOf, owners, listings),
    /**
     * The ownership's answers for `sources` and the oracle files `files`, as
     * plain data that crosses a thread (analysis-thread.mjs): each source's
     * units, by name and span, with their owners, the whole source's owners,
     * and the files of `files` that own a function. `ownershipView` answers
     * from it as this ownership does, for those sources and files.
     */
    snapshot: (sources, files) => ({
      sources: sources.map((source) => [
        source,
        functionsOf(source).map((fn) => ({
          name: fn.name,
          start: fn.start,
          end: fn.end,
          owners: [...(owners.get(fn) ?? [])],
          listed: [...(listings.get(fn) ?? [])],
        })),
        [...(owners.get(source) ?? [])],
        [...(listings.get(source) ?? [])],
      ]),
      owning: owningFiles(functionsOf, owners, files),
    }),
  }
}

/**
 * An ownership's answers rebuilt from its `snapshot`: the same queries, for
 * the sources and oracle files the snapshot holds.
 */
export function ownershipView(snapshot) {
  const functions = new Map()
  const owners = new Map()
  const listings = new Map()
  for (const [
    source,
    units,
    sourceOwners,
    sourceListings,
  ] of snapshot.sources) {
    functions.set(
      source,
      units.map(({ owners: unitOwners, listed: unitListings, ...fn }) => {
        if (unitOwners.length > 0) owners.set(fn, new Set(unitOwners))
        if (unitListings.length > 0) listings.set(fn, new Set(unitListings))
        return fn
      }),
    )
    if (sourceOwners.length > 0) owners.set(source, new Set(sourceOwners))
    if (sourceListings.length > 0) listings.set(source, new Set(sourceListings))
  }
  const owning = new Set(snapshot.owning)
  return {
    ...queries(
      (source) => {
        // A query of a source the snapshot does not hold has no answer here:
        // it would read as uncovered, so it throws (oracles-review of #383).
        if (!functions.has(source))
          throw new Error(`the ownership snapshot holds no source ${source}`)
        return functions.get(source)
      },
      owners,
      listings,
    ),
    // The snapshot holds the units of its sources only, and an oracle file
    // may own a function elsewhere, so it answers from the files it was
    // given.
    ownsFunction: (file) => owning.has(file),
  }
}

/**
 * The files of `files` that own a function, in one pass over the owners: a
 * function, or a whole source that has functions (queries, ownsFunction).
 */
function owningFiles(functionsOf, owners, files) {
  const owning = new Set()
  for (const [unit, unitOwners] of owners)
    if (typeof unit !== `string` || functionsOf(unit).length > 0)
      for (const file of unitOwners) owning.add(file)
  return files.filter((file) => owning.has(file))
}

/**
 * The ownership's queries over `functionsOf` (a source's units, in document
 * order) and `owners` (by unit, and a whole file's by its source).
 */
function queries(functionsOf, owners, listings) {
  return {
    has: (source, name) => functionsOf(source).some((fn) => fn.name === name),
    /** Whether a function of the source, or the whole source, has an owner. */
    ownsAny: (source) =>
      owners.has(source) || functionsOf(source).some((fn) => owners.has(fn)),
    /**
     * Whether an oracle file owns a function: an entry of one, or a whole
     * source it owns that has functions. A failing law's file that owns none
     * prints no replay (law 3).
     */
    ownsFunction: (file) =>
      [...owners].some(
        ([unit, files]) =>
          files.has(file) &&
          (typeof unit !== `string` || functionsOf(unit).length > 0),
      ),
    /**
     * The innermost unit (a function or module data) whose text holds a
     * position (an offset in the source), by its name (`<module>` for none),
     * and its owners. A whole-file entry owns every unit in the file.
     */
    at: (source, position) => {
      let best
      for (const fn of functionsOf(source))
        if (
          fn.start <= position &&
          position < fn.end &&
          (!best || fn.start > best.start)
        )
          best = fn
      return {
        name: best?.name ?? `<module>`,
        owners: new Set([
          ...(owners.get(best) ?? []),
          ...(owners.get(source) ?? []),
        ]),
        listed: new Set([
          ...(listings.get(best) ?? []),
          ...(listings.get(source) ?? []),
        ]),
      }
    },
  }
}
