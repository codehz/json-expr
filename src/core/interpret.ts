/**
 * 解释执行 compile() 的指令序列。不调用 eval / new Function。
 */

import type { CompiledData, CompiledExpression, FnNode } from "../types";
import type { ASTNode, CallExpr, MemberExpr } from "../types/ast-types";
import { BUILTIN_CONSTRUCTORS } from "../types/ast-types";
import { ALLOWED_GLOBALS } from "./compile";
import { parse } from "./parser";

const SHORT = Symbol("optional-short-circuit");

interface Env {
  parent: Env | null;
  args: unknown[];
}

interface Scope {
  parent: Scope | null;
  paramStart: number;
  paramCount: number;
}

interface Runtime {
  slots: unknown[];
  env: Env | null;
}

interface Counters {
  slot: number;
  param: number;
}

type Instr =
  | { kind: "expr"; slot: number; ast: ASTNode }
  | { kind: "br"; slot: number; ast: ASTNode; offset: number }
  | { kind: "jmp"; slot: number; offset: number }
  | { kind: "phi"; slot: number }
  | { kind: "fn"; slot: number; paramCount: number; body: Instr[] };

export interface PreparedProgram {
  readonly body: readonly Instr[];
}

function isFnNode(expr: CompiledExpression): expr is FnNode {
  return Array.isArray(expr) && expr[0] === "fn" && typeof expr[1] === "number";
}

function validateList(expressions: CompiledExpression[]): void {
  const assertJump = (index: number, offset: unknown): void => {
    const numericOffset = typeof offset === "number" ? offset : Number.NaN;
    const target = index + numericOffset + 1;
    if (typeof offset !== "number" || !Number.isFinite(offset) || target < 0 || target > expressions.length) {
      throw new Error(
        `Unable to translate: invalid jump target at index ${index}. ` +
          `Target would be ${target}, but expression length is ${expressions.length}`
      );
    }
  };

  let onlyStrings = true;
  for (let i = 0; i < expressions.length; i++) {
    const expr = expressions[i];
    if (typeof expr === "string") continue;
    onlyStrings = false;
    if (!Array.isArray(expr)) continue;
    if (expr[0] === "br") assertJump(i, expr[2]);
    else if (expr[0] === "jmp") assertJump(i, expr[1]);
  }
  if (onlyStrings) return;

  const processed = new Set<number>();

  const walk = (start: number, end: number): void => {
    let i = start;
    while (i < end) {
      if (processed.has(i)) {
        i++;
        continue;
      }

      const expr = expressions[i];
      if (typeof expr === "string") {
        processed.add(i);
        i++;
        continue;
      }

      if (expr !== undefined && isFnNode(expr)) {
        processed.add(i);
        validateList(expr.slice(2) as CompiledExpression[]);
        i++;
        continue;
      }

      if (!Array.isArray(expr)) {
        throw new Error("Unable to translate: unknown control flow node type.");
      }

      const type = expr[0];
      if (type === "br") {
        processed.add(i);
        const skipCount = expr[2];
        const falseBlockEnd = i + skipCount;
        let jmpIdx = -1;
        let trueBlockEnd = falseBlockEnd + 1;

        if (falseBlockEnd < expressions.length && falseBlockEnd >= 0) {
          const lastInFalseBranch = expressions[falseBlockEnd];
          if (Array.isArray(lastInFalseBranch) && lastInFalseBranch[0] === "jmp") {
            jmpIdx = falseBlockEnd;
            const jmpOffset = lastInFalseBranch[1];
            trueBlockEnd = jmpIdx + jmpOffset;
            processed.add(jmpIdx);
          }
        }

        walk(i + 1, falseBlockEnd + 1);
        if (jmpIdx >= 0) {
          walk(jmpIdx + 1, trueBlockEnd + 1);
          i = trueBlockEnd + 1;
        } else {
          i = falseBlockEnd + 1;
        }
      } else if (type === "phi") {
        processed.add(i);
        i++;
      } else if (type === "jmp") {
        throw new Error(
          `Unable to translate: unexpected jmp at index ${i}. ` +
            `This should have been paired with a preceding br. ` +
            `Unsupported control flow structure.`
        );
      } else {
        throw new Error("Unable to translate: unknown control flow node type.");
      }
    }
  };

  walk(0, expressions.length);
}

// 只标注解释器自己解析的 AST。缓存引用位置，不缓存本次执行的值。
const REF = Symbol("prepared-reference");
const DEPTH = Symbol("lexical-depth");
type PreparedNode = ASTNode & { [REF]?: number | "global"; [DEPTH]?: number };

function prepareRefs(node: PreparedNode, scope: Scope | null): void {
  switch (node.type) {
    case "Identifier":
      if (node.name === "$") return;
      if (scope && /^_(?:0|[1-9]\d*)$/.test(node.name)) {
        const index = Number(node.name.slice(1));
        let depth = 0;
        // 全局编号包含兄弟函数的参数，只有当前词法链上的区间可见。
        for (let current: Scope | null = scope; current; current = current.parent) {
          const offset = index - current.paramStart;
          if (offset >= 0 && offset < current.paramCount) {
            node[REF] = offset;
            node[DEPTH] = depth;
            return;
          }
          depth++;
        }
      } else if (ALLOWED_GLOBALS.has(node.name)) node[REF] = "global";
      return;
    case "MemberExpr":
      if (
        node.computed &&
        node.object.type === "Identifier" &&
        node.object.name === "$" &&
        node.property.type === "NumberLiteral"
      ) {
        node[REF] = node.property.value;
        return;
      }
      prepareRefs(node.object, scope);
      if (node.computed) prepareRefs(node.property, scope);
      return;
    case "CallExpr":
      prepareRefs(node.callee, scope);
      for (const arg of node.arguments) prepareRefs(arg, scope);
      return;
    case "UnaryExpr":
      prepareRefs(node.argument, scope);
      return;
    case "BinaryExpr":
      prepareRefs(node.left, scope);
      prepareRefs(node.right, scope);
      return;
    case "ConditionalExpr":
      prepareRefs(node.test, scope);
      prepareRefs(node.consequent, scope);
      prepareRefs(node.alternate, scope);
      return;
    case "ArrayExpr":
      for (const item of node.elements) prepareRefs(item, scope);
      return;
    case "ObjectExpr":
      for (const prop of node.properties) {
        if (prop.computed) prepareRefs(prop.key, scope);
        prepareRefs(prop.value, scope);
      }
  }
}

function prepareExpression(source: string, scope: Scope | null): ASTNode {
  const ast = parse(source);
  prepareRefs(ast, scope);
  return ast;
}

function lowerList(expressions: CompiledExpression[], counters: Counters, scope: Scope | null): Instr[] {
  const instrs: Instr[] = [];

  for (const expr of expressions) {
    const slot = counters.slot++;

    if (typeof expr === "string") {
      instrs.push({ kind: "expr", slot, ast: prepareExpression(expr, scope) });
      continue;
    }

    if (isFnNode(expr)) {
      const paramStart = counters.param;
      const paramCount = expr[1];
      counters.param += paramCount;
      const body = lowerList(expr.slice(2) as CompiledExpression[], counters, {
        parent: scope,
        paramStart,
        paramCount,
      });
      instrs.push({ kind: "fn", slot, paramCount, body });
      continue;
    }

    if (expr[0] === "br") {
      instrs.push({ kind: "br", slot, ast: prepareExpression(expr[1], scope), offset: expr[2] });
      continue;
    }

    if (expr[0] === "jmp") {
      instrs.push({ kind: "jmp", slot, offset: expr[1] });
      continue;
    }

    if (expr[0] === "phi") {
      instrs.push({ kind: "phi", slot });
      continue;
    }

    throw new Error("Unable to translate: unknown control flow node type.");
  }

  return instrs;
}

export function prepare(data: CompiledData): PreparedProgram {
  const expressions = data.slice(1) as CompiledExpression[];
  if (expressions.length === 0) throw new Error("No expressions to evaluate");

  validateList(expressions);
  const variableCount = data[0].length;
  return { body: lowerList(expressions, { slot: variableCount, param: 0 }, null) };
}

function evalNode(node: ASTNode, rt: Runtime): unknown {
  const value = evalRaw(node, rt);
  return value === SHORT ? undefined : value;
}

function evalMember(node: MemberExpr, rt: Runtime): { value: unknown; thisArg: unknown } {
  const objectValue = evalRaw(node.object, rt);
  if (objectValue === SHORT) return { value: SHORT, thisArg: undefined };

  if (node.optional && (objectValue === null || objectValue === undefined)) {
    return { value: SHORT, thisArg: undefined };
  }

  let key: unknown;
  if (node.computed) {
    key = evalNode(node.property, rt);
  } else if (node.property.type === "Identifier") {
    key = node.property.name;
  } else {
    throw new Error("Unsupported member property");
  }

  return { value: (objectValue as Record<PropertyKey, unknown>)[key as PropertyKey], thisArg: objectValue };
}

function evalCall(node: CallExpr, rt: Runtime): unknown {
  let fn: unknown;
  let thisArg: unknown;

  if (node.callee.type === "MemberExpr") {
    const member = evalMember(node.callee, rt);
    if (member.value === SHORT) return SHORT;
    fn = member.value;
    thisArg = member.thisArg;
  } else {
    const callee = evalRaw(node.callee, rt);
    if (callee === SHORT) return SHORT;
    fn = callee;
    thisArg = undefined;
  }

  if (node.optional && (fn === null || fn === undefined)) return SHORT;

  const args: unknown[] = [];
  for (const arg of node.arguments) args.push(evalNode(arg, rt));

  if (node.callee.type === "Identifier" && BUILTIN_CONSTRUCTORS.has(node.callee.name) && !node.optional) {
    return Reflect.construct(fn as new (...args: unknown[]) => unknown, args);
  }

  return Reflect.apply(fn as (this: unknown, ...args: unknown[]) => unknown, thisArg, args);
}

function evalRaw(node: PreparedNode, rt: Runtime): unknown {
  switch (node.type) {
    case "NumberLiteral":
      return node.value;
    case "StringLiteral":
      return node.value;
    case "BooleanLiteral":
      return node.value;
    case "NullLiteral":
      return null;

    case "Identifier": {
      if (node.name === "$") return rt.slots;
      const ref = node[REF];
      if (ref === "global") return (globalThis as Record<string, unknown>)[node.name];
      if (ref !== undefined) {
        let env = rt.env!;
        for (let depth = node[DEPTH]!; depth > 0; depth--) env = env.parent!;
        return ref < env.args.length ? env.args[ref] : undefined;
      }
      throw new Error(`Unknown identifier: ${node.name}`);
    }

    case "Placeholder":
      throw new Error("Placeholder is not valid in compiled expressions");

    case "UnaryExpr": {
      if (!node.prefix) throw new Error(`Unsupported postfix operator: ${node.operator}`);
      const argument = evalNode(node.argument, rt);
      switch (node.operator) {
        case "!":
          return !argument;
        case "~":
          return ~(argument as number);
        case "+":
          return +(argument as number);
        case "-":
          return -(argument as number);
        case "typeof":
          return typeof argument;
        case "void":
          return void argument;
        default:
          throw new Error(`Unknown operator: ${node.operator}`);
      }
    }

    case "BinaryExpr": {
      if (node.operator === "||") {
        const left = evalNode(node.left, rt);
        if (left) return left;
        return evalNode(node.right, rt);
      }
      if (node.operator === "&&") {
        const left = evalNode(node.left, rt);
        if (!left) return left;
        return evalNode(node.right, rt);
      }
      if (node.operator === "??") {
        const left = evalNode(node.left, rt);
        if (left != null) return left;
        return evalNode(node.right, rt);
      }

      const left = evalNode(node.left, rt);
      const right = evalNode(node.right, rt);
      switch (node.operator) {
        case "==":
          return left == right;
        case "!=":
          return left != right;
        case "===":
          return left === right;
        case "!==":
          return left !== right;
        case "<":
          return (left as number) < (right as number);
        case ">":
          return (left as number) > (right as number);
        case "<=":
          return (left as number) <= (right as number);
        case ">=":
          return (left as number) >= (right as number);
        case "in":
          return (left as PropertyKey) in (right as object);
        case "instanceof":
          return (left as object) instanceof (right as new (...args: never[]) => unknown);
        case "<<":
          return (left as number) << (right as number);
        case ">>":
          return (left as number) >> (right as number);
        case ">>>":
          return (left as number) >>> (right as number);
        case "+":
          return (left as number) + (right as number);
        case "-":
          return (left as number) - (right as number);
        case "*":
          return (left as number) * (right as number);
        case "/":
          return (left as number) / (right as number);
        case "%":
          return (left as number) % (right as number);
        case "**":
          return (left as number) ** (right as number);
        case "|":
          return (left as number) | (right as number);
        case "^":
          return (left as number) ^ (right as number);
        case "&":
          return (left as number) & (right as number);
        default:
          throw new Error(`Unknown operator: ${node.operator}`);
      }
    }

    case "ConditionalExpr":
      return evalNode(node.test, rt) ? evalNode(node.consequent, rt) : evalNode(node.alternate, rt);

    case "ArrayExpr": {
      const elements: unknown[] = [];
      for (const element of node.elements) elements.push(evalNode(element, rt));
      return elements;
    }

    case "ObjectExpr": {
      const obj: Record<PropertyKey, unknown> = {};
      for (const prop of node.properties) {
        let key: unknown;
        if (prop.computed) {
          key = evalNode(prop.key, rt);
        } else if (prop.key.type === "Identifier") {
          key = prop.key.name;
        } else if (prop.key.type === "StringLiteral") {
          key = prop.key.value;
        } else {
          throw new Error("Unsupported object key");
        }
        obj[key as PropertyKey] = evalNode(prop.value, rt);
      }
      return obj;
    }

    case "MemberExpr": {
      // 仅优化取值；作为被调用方法时仍由 evalCall 保留接收者。
      const slot = node[REF];
      return typeof slot === "number" ? rt.slots[slot] : evalMember(node, rt).value;
    }

    case "CallExpr":
      return evalCall(node, rt);

    case "ArrowFunctionExpr":
      throw new Error("Arrow functions are not valid in compiled expressions");

    default: {
      const unknownNode = node as { type?: string };
      throw new Error(`Unknown node type: ${unknownNode.type ?? "unknown"}`);
    }
  }
}

function createClosure(
  fn: Extract<Instr, { kind: "fn" }>,
  slots: unknown[],
  parent: Env | null
): (...args: unknown[]) => unknown {
  const { paramCount, body } = fn;
  return (...args: unknown[]) => {
    // 避免逃逸的闭包保留 map 等方法传入的额外参数（如原数组）。
    if (args.length > paramCount) args.length = paramCount;
    return run(body, slots, { parent, args });
  };
}

function run(body: readonly Instr[], slots: unknown[], env: Env | null): unknown {
  const rt: Runtime = { slots, env };
  let lastValue: unknown;
  let pc = 0;

  while (pc < body.length) {
    const instr = body[pc];
    if (!instr) throw new Error(`Missing instruction at index ${pc}`);

    switch (instr.kind) {
      case "expr":
        lastValue = slots[instr.slot] = evalNode(instr.ast, rt);
        pc++;
        break;
      case "br":
        pc = evalNode(instr.ast, rt) ? pc + instr.offset + 1 : pc + 1;
        break;
      case "jmp":
        pc += instr.offset + 1;
        break;
      case "phi":
        slots[instr.slot] = lastValue;
        pc++;
        break;
      case "fn":
        lastValue = slots[instr.slot] = createClosure(instr, slots, env);
        pc++;
        break;
    }
  }

  return lastValue;
}

export function execute(program: PreparedProgram, slots: unknown[]): unknown {
  return run(program.body, slots, null);
}
