// Python's scopes over a module's AST: every node with the scope it is
// evaluated in, the symbol table Brython builds, and where a name resolves.
import { engine } from './translation.js';

const COMPREHENSIONS = ['ListComp', 'SetComp', 'DictComp', 'GeneratorExp'];

// Where a statement keeps the statements it holds. `items` is a `with`'s
// context managers, which hold no body of their own but do sit on the path.
const BODIES = ['body', 'orelse', 'finalbody', 'handlers', 'cases', 'items'];

// Every node of a module's AST, handed to `enter` with the line of the
// statement it is in, its parent and grandparent, and the scope its value is
// evaluated in: a `def`, a `class`, a lambda or a comprehension, or null for
// the module. What Python evaluates where the definition stands, a default, a
// decorator, an annotation, a base, a comprehension's first iterable, belongs
// to the enclosing scope, as it does in Python. A constant's value is a Python
// object and not a part of the tree, so it is not walked.
function walkScoped(body, enter) {
    const $B = globalThis.__BRYTHON__;
    const seen = new Set();
    const is = (node, ...names) => names.some((one) => node instanceof $B.ast[one]);
    let parent = null;
    let grand = null;

    const visit = (node, scope, line) => {
        if (node === null || typeof node !== 'object' || seen.has(node)) return;
        if (Array.isArray(node)) {
            for (const one of node) visit(one, scope, line);
            return;
        }
        seen.add(node);

        const at = typeof node.lineno === 'number' ? node.lineno : line;
        enter(node, scope, at, parent, grand);
        if (node instanceof $B.ast.Constant) return;

        const [outer, outerGrand] = [parent, grand];
        [parent, grand] = [node, parent];
        try {
            visitInside(node, scope, at);
        } finally {
            [parent, grand] = [outer, outerGrand];
        }
    };

    const visitInside = (node, scope, at) => {
        if (is(node, 'FunctionDef', 'AsyncFunctionDef', 'Lambda')) {
            const args = node.args ?? {};
            const params = [...(args.posonlyargs ?? []), ...(args.args ?? []), ...(args.kwonlyargs ?? [])];
            visit(node.decorator_list, scope, at);
            visit(args.defaults, scope, at);
            visit(args.kw_defaults, scope, at);
            visit(node.returns, scope, at);
            for (const one of [...params, args.vararg, args.kwarg]) visit(one?.annotation, scope, at);
            visit(node.body, node, at);
            return;
        }

        if (is(node, 'ClassDef')) {
            visit(node.decorator_list, scope, at);
            visit(node.bases, scope, at);
            visit(node.keywords, scope, at);
            visit(node.body, node, at);
            return;
        }

        if (is(node, ...COMPREHENSIONS)) {
            const [first, ...rest] = node.generators;
            visit(first.iter, scope, at);
            visit([first.target, first.ifs, rest, node.elt, node.key, node.value], node, at);
            return;
        }

        for (const [key, value] of Object.entries(node)) if (key !== 'parent') visit(value, scope, at);
    };

    visit(body, null, undefined);
}

// A name is the builtin where no scope binds it: not the block's own, not an
// enclosing function's, not the module's, and not one JavaScript gives the
// module (`table.external`, which a compile sets, in Python's spelling).
const builtinIn = (table, bound) => (name, scope) => {
    const block = scope === null ? null : table.blockOf(scope);
    if (block !== null && block !== undefined && !isGlobalScope(scopeIn(block, name))) return false;
    return !bound.has(name) && !table.external?.has(name);
};

// Python's symbol table for a module, built once per compile: the module's
// block, every block by the AST node it stands for, which Brython marks with
// `$B.ID` as it builds the table, and the block each block stands in.
function symbolTable(ast, source) {
    const $B = engine();
    const top = $B._PySymtable_Build(ast, source, $B.future_features(ast, source));
    const byNode = new Map();
    const parents = new Map();

    const index = (block) => {
        byNode.set(block.id, block);
        block.children.forEach((child) => (parents.set(child, block), index(child)));
    };
    index(top);

    return { top, ast, blockOf: (node) => byNode.get(node[$B.ID]), parentOf: (block) => parents.get(block) };
}

// Where a name resolves in a block: its scope, `GLOBAL_EXPLICIT` and
// `GLOBAL_IMPLICIT` meaning the module's.
const scopeIn = (block, name) => {
    const $B = globalThis.__BRYTHON__;

    return ($B.str_dict_get(block.symbols, name, 0) >> $B.SYMBOL_FLAGS.SCOPE_OFFSET) & $B.SYMBOL_FLAGS.SCOPE_MASK;
};

// The block a name read in `block` is bound in, as Python resolves it: up
// through the functions that only pass it on, past a class, whose names a
// function inside never sees. Null for the module's and the builtins.
function nameOwner(table, block, name) {
    const flags = engine().SYMBOL_FLAGS;

    for (let at = block, first = true; at !== undefined; at = table.parentOf(at), first = false) {
        if (!first && at.type === flags.TYPE_CLASS) continue;

        const scope = scopeIn(at, name);

        if (scope === flags.LOCAL || scope === flags.CELL) return at;
        if (scope !== flags.FREE && scope !== 0) return null;
    }
    return null;
}

const isGlobalScope = (scope) => {
    const flags = globalThis.__BRYTHON__.SYMBOL_FLAGS;

    return scope === flags.GLOBAL_EXPLICIT || scope === flags.GLOBAL_IMPLICIT;
};

// The names a block itself binds, whatever binds them: an assignment, an
// import, a `def`, a walrus in a default, a `match` capture. Python's answer,
// read off the block.
const blockBinds = (block) => {
    const $B = globalThis.__BRYTHON__;
    const bound = new Set();
    for (const { key, value } of $B.builtins.dict.$iter_items(block.symbols)) {
        if (value & $B.SYMBOL_FLAGS.DEF_BOUND) bound.add(key);
    }
    return bound;
};

// The names the module binds as Python runs it. Its block holds, inlined, the
// targets of a comprehension written at its top, which bind none of its names
// (`DEF_COMP_ITER`), and leaves out what another block binds into it: a
// function's write under `global entry`, an assignment, a loop, an import, a
// `def`, and the walrus of a comprehension at the top, which binds there.
// `[entry for entry in rows]` leaves no `entry` in the module, `[(entry := row)
// for row in rows]` and a function writing it under `global` do, and `__all__`
// naming it was taken the other way round.
const moduleBinds = (table) => {
    const $B = engine();
    const flags = $B.SYMBOL_FLAGS;
    const bound = blockBinds(table.top);

    for (const { key, value } of $B.builtins.dict.$iter_items(table.top.symbols)) {
        if (value & flags.DEF_COMP_ITER) bound.delete(key);
    }

    walkScoped(table.ast.body, (node, scope) => {
        if (scope === null || (node instanceof $B.ast.Name && node.ctx instanceof $B.ast.Del)) return;

        const block = table.blockOf(scope);

        for (const name of bindsHere(node)) if (scopeIn(block, name) === flags.GLOBAL_EXPLICIT) bound.add(name);
    });

    return bound;
};

// The builtins that read a value and keep nothing of it: given `__all__` or
// `__js__`, they cannot change it behind the compiler's back.
const READS_ONLY = new Set([
    'len', 'list', 'tuple', 'sorted', 'set', 'frozenset', 'iter', 'enumerate', 'reversed',
    'str', 'repr', 'print', 'any', 'all', 'min', 'max', 'sum', 'zip'
]);

// An operand whose operator keeps nothing of the value it meets: a constant,
// or a display, whose operators are a builtin type's (`displayed`). Compared,
// what a display holds is compared too, so it holds constants alone
// (`constant`). An author's object may keep it: `holder + __all__` calls its
// `__add__`, `__all__ + holder` its `__radd__`, `__all__ == holder` its `__eq__`.
const DISPLAYS = ['List', 'Tuple', 'Set'];

const constant = (node) => {
    const $B = globalThis.__BRYTHON__;

    return (
        node instanceof $B.ast.Constant ||
        (DISPLAYS.some((one) => node instanceof $B.ast[one]) && node.elts.every(constant)) ||
        (node instanceof $B.ast.Dict && node.keys.every((key) => key !== null && constant(key)) && node.values.every(constant))
    );
};

const displayed = (node) => {
    const $B = globalThis.__BRYTHON__;

    return [...DISPLAYS, 'Dict', 'Constant', 'JoinedStr'].some((one) => node instanceof $B.ast[one]);
};

// Whether an operator keeps the value where the compiler sees it: its other
// operand keeps nothing of it, or nothing of the other is called, `is`, and
// `name in __all__`, the list looking among its own items.
const keptByOperator = (parent, node) => {
    const $B = globalThis.__BRYTHON__;

    if (parent instanceof $B.ast.BinOp) return displayed(parent.left === node ? parent.right : parent.left);
    if (!(parent instanceof $B.ast.Compare)) return false;

    const operands = [parent.left, ...parent.comparators];
    const at = operands.indexOf(node);

    return [
        [at - 1, parent.ops[at - 1]],
        [at + 1, parent.ops[at]]
    ].every(
        ([other, op]) =>
            op === undefined ||
            op instanceof $B.ast.Is ||
            op instanceof $B.ast.IsNot ||
            (other < at && (op instanceof $B.ast.In || op instanceof $B.ast.NotIn)) ||
            constant(operands[other])
    );
};

// Where a builtin of `READS_ONLY` only reads the value it is given: anywhere
// among its arguments, but `min`, `max` and `iter` given it alone, and `sum`
// first. Given two, `max(__all__, [])` answers the list itself, `iter(f,
// __all__)` hands it to the `==` of what `f` returns, and `sum([], __all__)`
// answers its start for an empty sum: each a list changed in place unseen.
const ALONE = new Set(['min', 'max', 'iter']);

const onlyRead = (call, node) => {
    if (ALONE.has(call.func.id)) return call.args.length === 1 && call.args[0] === node;
    if (call.func.id === 'sum') return call.args[0] === node;

    return call.args.includes(node);
};

// Whether a read of a value the compiler reads statically, `__all__` or
// `__js__`, keeps it where the compiler sees it. Handed on, `names = __all__`,
// `alias = __js__["m"]` or `list.clear(__all__)`, it can be changed by what no
// static reading follows. `builtin(name)` says whether the name is the builtin
// there, and not a function of the author's that took its name. A method
// called on it keeps it only where the compiler runs the statement (`methods`):
// `__all__`'s, not `__js__`'s. A method of a string written out,
// `", ".join(__all__)`, reads what it is given and keeps nothing of it.
const keepsValue = (parent, grand, node, builtin, methods = true) => {
    const $B = globalThis.__BRYTHON__;

    return (
        (methods && parent instanceof $B.ast.Attribute && grand instanceof $B.ast.Call && grand.func === parent) ||
        (parent instanceof $B.ast.Subscript && parent.value === node && parent.ctx instanceof $B.ast.Load) ||
        keptByOperator(parent, node) ||
        parent instanceof $B.ast.Starred ||
        parent instanceof $B.ast.FormattedValue ||
        parent instanceof $B.ast.Expr ||
        ((parent instanceof $B.ast.For || parent instanceof $B.ast.AsyncFor || parent instanceof $B.ast.comprehension) &&
            parent.iter === node) ||
        (COMPREHENSIONS.some((one) => parent instanceof $B.ast[one]) && parent.generators[0].iter === node) ||
        (parent instanceof $B.ast.Call &&
            parent.func instanceof $B.ast.Name &&
            READS_ONLY.has(parent.func.id) &&
            builtin(parent.func.id) &&
            onlyRead(parent, node)) ||
        (parent instanceof $B.ast.Call &&
            parent.func instanceof $B.ast.Attribute &&
            parent.func.value instanceof $B.ast.Constant &&
            typeof parent.func.value.value === 'string' &&
            !parent.func.attr.startsWith('_') &&
            parent.args.includes(node))
    );
};

// The methods of a list that only read it: their answer is a number, a truth,
// or its items, in a copy or one by one (`ITEMS_OUT`).
const READS_LIST = new Set(['copy', 'count', 'index', '__len__', '__contains__', '__iter__', '__getitem__']);
const ITEMS_OUT = new Set(['copy', '__iter__', '__getitem__']);

// How many subscripts in a read stands: `__js__` none, `__js__["m"][0]` two.
const subscripts = (node) => {
    let depth = 0;

    for (let one = node; one instanceof globalThis.__BRYTHON__.ast.Subscript; one = one.value) depth++;

    return depth;
};

// The method a read is called a method of, `__js__["m"].copy()`, or null.
const methodOn = (parent, grand) => {
    const $B = globalThis.__BRYTHON__;

    return parent instanceof $B.ast.Attribute && grand instanceof $B.ast.Call && grand.func === parent ? parent.attr : null;
};

// The builtins of `READS_ONLY` whose answer holds the items of what they read,
// or is one: `list(__all__)[0]` is the list `__all__[0]` is. A set holds only
// what hashes, which nothing a statement can make changes.
const ITEMS_IN = new Set(['list', 'tuple', 'sorted', 'iter', 'enumerate', 'reversed', 'zip', 'min', 'max', 'sum']);

// Whether a read `keepsValue` keeps hands on its items as they are: a method of
// `ITEMS_OUT`, a builtin of `ITEMS_IN`, an unpacking, `[*__all__]`, a
// concatenation, `__all__ + []`, or a loop that takes them one by one.
const handsOutItems = (parent, grand, node, builtin) => {
    const $B = globalThis.__BRYTHON__;
    const joins = [$B.ast.Add, $B.ast.Mult, $B.ast.BitOr];

    return (
        ITEMS_OUT.has(methodOn(parent, grand)) ||
        parent instanceof $B.ast.Starred ||
        (parent instanceof $B.ast.BinOp && joins.some((op) => parent.op instanceof op)) ||
        ((parent instanceof $B.ast.For || parent instanceof $B.ast.AsyncFor || parent instanceof $B.ast.comprehension) &&
            parent.iter === node) ||
        (COMPREHENSIONS.some((one) => parent instanceof $B.ast[one]) && parent.generators[0].iter === node) ||
        (parent instanceof $B.ast.Call &&
            parent.func instanceof $B.ast.Name &&
            ITEMS_IN.has(parent.func.id) &&
            builtin(parent.func.id) &&
            parent.args.includes(node))
    );
};

// Whether a read of such a value hands on only strings, or a copy of them, which
// nothing of it changes through: an item or a slice `deep` subscripts in or
// deeper, `__js__["m"][0]` or `__js__["m"][:]`, or an unpacking `unpacked`
// subscripts in or deeper, which takes what iterating it gives, the keys of
// `__js__` and the strings of `__js__["m"]`, `first, *rest = __js__["m"]`.
const handsOnItems = (parent, node, deep, unpacked) => {
    const $B = globalThis.__BRYTHON__;
    const depth = subscripts(node);

    return (
        depth >= deep ||
        (depth >= unpacked &&
            parent instanceof $B.ast.Assign &&
            parent.value === node &&
            parent.targets.every((target) => target instanceof $B.ast.Tuple || target instanceof $B.ast.List))
    );
};

// The names a node binds where it stands: a name stored or deleted, a `def`, a
// `class`, an import alias, an `except … as` and a `match` capture. What the
// symbol table counts as a binding, read back off the tree to say where.
const bindsHere = (node) => {
    const ast = globalThis.__BRYTHON__.ast;

    if (node instanceof ast.Name) return node.ctx instanceof ast.Load ? [] : [node.id];
    if (node instanceof ast.alias) return node.name === '*' ? [] : [node.asname ?? node.name.split('.')[0]];
    if (node instanceof ast.MatchMapping) return node.rest ? [node.rest] : [];

    const named = ['FunctionDef', 'AsyncFunctionDef', 'ClassDef', 'ExceptHandler', 'MatchAs', 'MatchStar'];

    return named.some((one) => node instanceof ast[one]) && node.name ? [node.name] : [];
};

// The names a module reads as globals. Asked of the AST, because the question
// is about a **name**, and a `Constant` whose value happens to read the same is
// not one. Nor is every `Name`: a parameter or a local of that spelling reads
// the function's own binding, not the module's. So the answer is Python's own,
// its symbol table: a name the module reads is one some block uses with a
// global scope, explicit or implicit.
function globalReads(table) {
    const $B = globalThis.__BRYTHON__;
    const flags = $B.SYMBOL_FLAGS;
    const found = new Set();

    const visit = (block) => {
        for (const { key, value } of $B.builtins.dict.$iter_items(block.symbols)) {
            const scope = (value >> flags.SCOPE_OFFSET) & flags.SCOPE_MASK;
            if (value & flags.USE && isGlobalScope(scope)) found.add(key);
        }
        block.children.forEach(visit);
    };

    visit(table.top);
    return found;
}

export {
    COMPREHENSIONS,
    BODIES,
    walkScoped,
    builtinIn,
    symbolTable,
    scopeIn,
    nameOwner,
    isGlobalScope,
    blockBinds,
    moduleBinds,
    bindsHere,
    READS_ONLY,
    keepsValue,
    handsOnItems,
    READS_LIST,
    ITEMS_OUT,
    subscripts,
    methodOn,
    handsOutItems,
    globalReads
};
