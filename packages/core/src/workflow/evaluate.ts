import type { JsonValue, NodeRun } from "@yok/sdk";
import { NodeFailure } from "./types.ts";

// What an expression can read of a node, from its node run in the run's state.
export type NodeResult = Readonly<
  Pick<NodeRun, "nodeType" | "status" | "input" | "output" | "nodes">
>;

export type IterationView = Readonly<{
  index: number;
  max: number;
  previous: JsonValue;
  nodes: Readonly<Record<string, NodeResult>>;
}>;

export type Scope = Readonly<{
  inputs: JsonValue;
  nodes: Readonly<Record<string, NodeResult>>;
  iteration?: IterationView;
}>;

const EXPRESSION = /\{\{(.*?)\}\}/gs;
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const BLOCKED = new Set(["__proto__", "prototype", "constructor"]);
const NODE_FIELDS = new Set(["input", "output", "status"]);

const fail = (message: string): never => {
  throw new NodeFailure("resolution", message);
};

export const expressionsIn = (text: string): string[] =>
  [...text.matchAll(EXPRESSION)].map((match) => match[1] ?? "");

export const isWholeExpression = (text: string): boolean => {
  const matches = [...text.matchAll(EXPRESSION)];
  return matches.length === 1 && matches[0]?.[0] === text;
};

// What follows `nodes.` in a path: the ids it walks in through, then the field it reads.
export const nodeChain = (
  segments: readonly string[],
): Readonly<{ ids: readonly string[]; field: string | undefined; rest: readonly string[] }> => {
  const [id, next, ...rest] = segments;
  if (id === undefined) return { ids: [], field: undefined, rest: [] };
  if (next !== "nodes") return { ids: [id], field: next, rest };
  const inner = nodeChain(rest);
  return { ...inner, ids: [id, ...inner.ids] };
};

export const parsePath = (expression: string): string[] => {
  const text = expression.trim();
  const segments = text.split(".");
  const [root, id] = segments;
  if (segments.some((s) => !SEGMENT.test(s) || BLOCKED.has(s)))
    return fail(`invalid path "${text}"`);
  if (root === "inputs") return segments;
  if (root === "iteration" && (id === "index" || id === "max" || id === "previous"))
    return segments;
  const nodeSegments = root === "iteration" && id === "nodes" ? segments.slice(1) : segments;
  const [nodesRoot, ...afterRoot] = nodeSegments;
  const { field, rest } = nodeChain(afterRoot);
  const isNodePath = nodesRoot === "nodes" && field !== undefined && NODE_FIELDS.has(field);
  if (!isNodePath)
    return fail(
      `"${text}" must start with inputs, iteration or nodes.<id>[.nodes.<id>…].input|output|status`,
    );
  if (field === "status" && rest.length > 0) return fail(`"${text}": status has no fields`);
  return segments;
};

const present = (value: JsonValue | undefined, message: string): JsonValue =>
  value === undefined ? fail(message) : value;

const descend = (value: JsonValue, keys: readonly string[], label: string): JsonValue =>
  keys.reduce<JsonValue>((current, key) => {
    if (Array.isArray(current) && /^\d+$/.test(key)) {
      return present(current[Number(key)], `${label}: no item ${key}`);
    }
    if (
      current !== null &&
      typeof current === "object" &&
      !Array.isArray(current) &&
      Object.hasOwn(current, key)
    ) {
      return present(current[key], `${label}: missing field "${key}"`);
    }
    return fail(`${label}: missing field "${key}"`);
  }, value);

const SKIPPED: NodeResult = { nodeType: "agent", status: "skipped" };

// The child `id` of a container's run. A switch's untaken branch, and everything in a skipped
// container, never ran: it reads as skipped.
const findChild = (view: NodeResult, id: string, label: string): NodeResult => {
  const children = view.nodes ?? {};
  const child = Object.hasOwn(children, id) ? children[id] : undefined;
  if (child !== undefined) return child;
  if (view.status === "skipped" || view.nodeType === "switch") return SKIPPED;
  return fail(`${label}: "${id}" has not run`);
};

const readNode = (
  views: Readonly<Record<string, NodeResult>>,
  segments: readonly string[],
  label: string,
): JsonValue => {
  const { ids, field, rest } = nodeChain(segments);
  const [first = "", ...inner] = ids;
  const top = Object.hasOwn(views, first) ? views[first] : undefined;
  if (top === undefined) return fail(`${label}: node "${first}" is not visible here`);
  const view = inner.reduce((current, id) => findChild(current, id, label), top);
  const id = ids.at(-1) ?? first;
  if (field === "status") return view.status;
  if (field === "input")
    return descend(present(view.input, `${label}: "${id}" has no input`), rest, label);
  if (view.status !== "completed")
    return fail(`${label}: "${id}" ${view.status} and has no output`);
  return descend(present(view.output, `${label}: "${id}" has no output`), rest, label);
};

const readPath = (scope: Scope, segments: readonly string[]): JsonValue => {
  const label = segments.join(".");
  const [root, ...rest] = segments;
  if (root === "inputs") return descend(scope.inputs, rest, label);
  if (root === "nodes") return readNode(scope.nodes, rest, label);
  const iteration = scope.iteration ?? fail(`${label}: iteration is only available inside a loop`);
  const [part, ...more] = rest;
  if (part === "index") return descend(iteration.index, more, label);
  if (part === "max") return descend(iteration.max, more, label);
  if (part === "previous") return descend(iteration.previous, more, label);
  return readNode(iteration.nodes, more, label);
};

type CompareOp = "==" | "!=" | "<" | "<=" | ">" | ">=";

type Ast =
  | { kind: "literal"; value: JsonValue }
  | { kind: "path"; segments: string[] }
  | { kind: "not"; operand: Ast }
  | { kind: "and" | "or" | "fallback"; left: Ast; right: Ast }
  | { kind: "compare"; op: CompareOp; left: Ast; right: Ast };

type Token = { type: "op" | "string" | "number" | "word"; text: string };

const TOKEN =
  /\s*(?:(==|!=|<=|>=|\?\?|<|>|\(|\))|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_.-]*))/y;
const COMPARE = new Set(["==", "!=", "<", "<=", ">", ">="]);
const KEYWORDS = new Set(["and", "or", "not", "true", "false", "null"]);

const tokenize = (source: string): Token[] => {
  const tokens: Token[] = [];
  TOKEN.lastIndex = 0;
  while (source.slice(TOKEN.lastIndex).trim() !== "") {
    const match = TOKEN.exec(source);
    if (match === null) return fail(`cannot parse "${source.trim()}"`);
    const [, op, str, num, word] = match;
    if (op !== undefined) tokens.push({ type: "op", text: op });
    else if (str !== undefined) tokens.push({ type: "string", text: str });
    else if (num !== undefined) tokens.push({ type: "number", text: num });
    else if (word !== undefined) tokens.push({ type: "word", text: word });
  }
  return tokens;
};

const unquote = (text: string): string => text.slice(1, -1).replace(/\\(.)/g, "$1");

export const parseExpression = (source: string): Ast => {
  const tokens = tokenize(source);
  let position = 0;
  const peek = (): Token | undefined => tokens[position];
  const take = (): Token | undefined => tokens[position++];
  const isWord = (token: Token | undefined, word: string): boolean =>
    token?.type === "word" && token.text === word;
  const parseAtom = (): Ast => {
    const token = take();
    if (token === undefined) return fail(`"${source.trim()}" ends early`);
    if (token.type === "op" && token.text === "(") {
      const inner = parseOr();
      if (take()?.text !== ")") return fail(`"${source.trim()}" is missing ")"`);
      return inner;
    }
    if (token.type === "string") return { kind: "literal", value: unquote(token.text) };
    if (token.type === "number") return { kind: "literal", value: Number(token.text) };
    if (isWord(token, "true")) return { kind: "literal", value: true };
    if (isWord(token, "false")) return { kind: "literal", value: false };
    if (isWord(token, "null")) return { kind: "literal", value: null };
    if (token.type === "word" && !KEYWORDS.has(token.text))
      return { kind: "path", segments: parsePath(token.text) };
    return fail(`unexpected "${token.text}" in "${source.trim()}"`);
  };
  const parseFallback = (): Ast => {
    const left = parseAtom();
    if (peek()?.text !== "??") return left;
    take();
    return { kind: "fallback", left, right: parseFallback() };
  };
  const parseCompare = (): Ast => {
    const left = parseFallback();
    const token = peek();
    if (token?.type !== "op" || !COMPARE.has(token.text)) return left;
    take();
    return { kind: "compare", op: token.text as CompareOp, left, right: parseFallback() };
  };
  const parseNot = (): Ast => {
    if (!isWord(peek(), "not")) return parseCompare();
    take();
    return { kind: "not", operand: parseNot() };
  };
  const parseAnd = (): Ast => {
    let left = parseNot();
    while (isWord(peek(), "and")) {
      take();
      left = { kind: "and", left, right: parseNot() };
    }
    return left;
  };
  function parseOr(): Ast {
    let left = parseAnd();
    while (isWord(peek(), "or")) {
      take();
      left = { kind: "or", left, right: parseAnd() };
    }
    return left;
  }
  const ast = parseOr();
  if (position < tokens.length)
    return fail(`unexpected "${tokens[position]?.text}" in "${source.trim()}"`);
  return ast;
};

const isScalar = (value: JsonValue): value is string | number | boolean | null =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

const asBoolean = (value: JsonValue, op: string): boolean =>
  typeof value === "boolean" ? value : fail(`${op} needs booleans, got ${JSON.stringify(value)}`);

const compare = (op: CompareOp, left: JsonValue, right: JsonValue): boolean => {
  if (!isScalar(left) || !isScalar(right)) return fail(`${op} compares scalars only`);
  if (op === "==") return left === right;
  if (op === "!=") return left !== right;
  const sign =
    typeof left === "number" && typeof right === "number"
      ? Math.sign(left - right)
      : typeof left === "string" && typeof right === "string"
        ? left.localeCompare(right)
        : fail(`${op} needs two numbers or two strings`);
  return { "<": sign < 0, "<=": sign <= 0, ">": sign > 0, ">=": sign >= 0 }[op];
};

// The left side, unless reading it fails or gives null.
const evaluateFallback = (left: Ast, right: Ast, scope: Scope): JsonValue => {
  try {
    const value = evaluateAst(left, scope);
    return value === null ? evaluateAst(right, scope) : value;
  } catch (error) {
    if (!(error instanceof NodeFailure)) throw error;
    return evaluateAst(right, scope);
  }
};

const evaluateAst = (ast: Ast, scope: Scope): JsonValue => {
  switch (ast.kind) {
    case "literal":
      return ast.value;
    case "path":
      return readPath(scope, ast.segments);
    case "not":
      return !asBoolean(evaluateAst(ast.operand, scope), "not");
    case "and":
      return (
        asBoolean(evaluateAst(ast.left, scope), "and") &&
        asBoolean(evaluateAst(ast.right, scope), "and")
      );
    case "or":
      return (
        asBoolean(evaluateAst(ast.left, scope), "or") ||
        asBoolean(evaluateAst(ast.right, scope), "or")
      );
    case "fallback":
      return evaluateFallback(ast.left, ast.right, scope);
    case "compare":
      return compare(ast.op, evaluateAst(ast.left, scope), evaluateAst(ast.right, scope));
  }
};

const evaluate = (expression: string, scope: Scope): JsonValue =>
  evaluateAst(parseExpression(expression), scope);

const single = (text: string): string =>
  isWholeExpression(text)
    ? (expressionsIn(text)[0] ?? "")
    : fail(`"${text}" must be exactly one {{ expression }}`);

export const evaluateBoolean = (text: string, scope: Scope): boolean =>
  asBoolean(evaluate(single(text), scope), text);

export const evaluateScalar = (text: string, scope: Scope): string | number | boolean | null => {
  const value = evaluate(single(text), scope);
  return isScalar(value) ? value : fail(`${text} must produce a string, number, boolean or null`);
};

const pathsIn = (ast: Ast): string[][] => {
  switch (ast.kind) {
    case "literal":
      return [];
    case "path":
      return [ast.segments];
    case "not":
      return pathsIn(ast.operand);
    default:
      return [...pathsIn(ast.left), ...pathsIn(ast.right)];
  }
};

const resolveString = (text: string, scope: Scope): JsonValue => {
  if (isWholeExpression(text)) return evaluate(expressionsIn(text)[0] ?? "", scope);
  return text.replace(EXPRESSION, (_match, expression: string) => {
    const value = evaluate(expression, scope);
    return typeof value === "string" ? value : JSON.stringify(value);
  });
};

export const resolveValue = (value: JsonValue, scope: Scope): JsonValue => {
  if (typeof value === "string") return resolveString(value, scope);
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, scope));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveValue(item, scope)]),
    );
  }
  return value;
};

export const expressionPaths = (value: JsonValue): string[][] => {
  if (typeof value === "string")
    return expressionsIn(value).flatMap((e) => pathsIn(parseExpression(e)));
  if (Array.isArray(value)) return value.flatMap(expressionPaths);
  if (value !== null && typeof value === "object")
    return Object.values(value).flatMap(expressionPaths);
  return [];
};

// A read of a node's input or output: the ids it walks, and whether it is an until's
// iteration.nodes read.
export type NodeRead = Readonly<{ ids: readonly string[]; field: string; iteration: boolean }>;

const asNodeRead = (segments: readonly string[]): NodeRead | undefined => {
  const [root, second] = segments;
  const iteration = root === "iteration" && second === "nodes";
  if (root !== "nodes" && !iteration) return undefined;
  const { ids, field } = nodeChain(segments.slice(iteration ? 2 : 1));
  return field === undefined ? undefined : { ids, field, iteration };
};

const readKey = (read: NodeRead): string => `${read.iteration}:${read.ids.join(".")}`;

// The input and output reads in `text` that would fail on a skipped node: those neither on the
// left of ?? nor after a read of the same node's status in the same expression, the order
// `and` and `or` evaluate in.
export const findUnguardedReads = (text: string): readonly NodeRead[] =>
  expressionsIn(text).flatMap((expression) => {
    const checked = new Set<string>();
    const visit = (ast: Ast, guarded: boolean): NodeRead[] => {
      if (ast.kind === "literal") return [];
      if (ast.kind === "not") return visit(ast.operand, guarded);
      if (ast.kind === "fallback") return [...visit(ast.left, true), ...visit(ast.right, guarded)];
      if (ast.kind !== "path") return [...visit(ast.left, guarded), ...visit(ast.right, guarded)];
      const read = asNodeRead(ast.segments);
      if (read === undefined) return [];
      if (read.field === "status") {
        checked.add(readKey(read));
        return [];
      }
      return guarded || checked.has(readKey(read)) ? [] : [read];
    };
    return visit(parseExpression(expression), false);
  });
