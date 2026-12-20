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
  | { kind: "expr"; slot: number; op: Op }
  | { kind: "br"; slot: number; op: Op; offset: number }
  | { kind: "jmp"; slot: number; offset: number }
  | { kind: "phi"; slot: number }
  | { kind: "fn"; slot: number; paramCount: number; body: Instr[] };

export type PreparedProgram = { readonly op: Op; readonly slot: number } | { readonly body: readonly Instr[] };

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

// 每条表达式指令只捕获静态操作数；执行状态由调用者传入。
type Op = (rt: Runtime) => unknown;
type Invoke = (rt: Runtime, fn: unknown, receiver: unknown) => unknown;

function prepareIdentifier(name: string, scope: Scope | null): Op {
  if (name === "$") return (rt) => rt.slots;
  if (scope && /^_(?:0|[1-9]\d*)$/.test(name)) {
    const index = Number(name.slice(1));
    let depth = 0;
    for (let current: Scope | null = scope; current; current = current.parent) {
      const offset = index - current.paramStart;
      if (offset >= 0 && offset < current.paramCount) {
        return (rt) => {
          let env = rt.env!;
          for (let i = 0; i < depth; i++) env = env.parent!;
          return offset < env.args.length ? env.args[offset] : undefined;
        };
      }
      depth++;
    }
  }
  if (ALLOWED_GLOBALS.has(name)) return () => (globalThis as Record<string, unknown>)[name];
  return () => {
    throw new Error("Unknown identifier: " + name);
  };
}

// 链内保留 SHORT，只有作为普通值使用时才转换为 undefined。
function prepareValue(node: ASTNode, scope: Scope | null): Op {
  const op = prepareRaw(node, scope);
  if (node.type !== "MemberExpr" && node.type !== "CallExpr") return op;
  return (rt) => {
    const value = op(rt);
    return value === SHORT ? undefined : value;
  };
}

function staticSlot(node: ASTNode): number | undefined {
  if (
    node.type === "MemberExpr" &&
    node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "$" &&
    node.property.type === "NumberLiteral"
  )
    return node.property.value;
}

function prepareMember(node: MemberExpr, scope: Scope | null, invoke?: Invoke): Op {
  const { computed, property, optional } = node;
  const slot = staticSlot(node);
  if (slot !== undefined) {
    return invoke ? (rt) => invoke(rt, rt.slots[slot], rt.slots) : (rt) => rt.slots[slot];
  }
  const object = prepareRaw(node.object, scope);
  const key = computed ? prepareValue(property, scope) : null;
  const name = property.type === "Identifier" ? property.name : undefined;
  return (rt) => {
    const receiver = object(rt);
    if (receiver === SHORT || (optional && receiver == null)) return SHORT;
    if (!key && name === undefined) throw new Error("Unsupported member property");
    const value = (receiver as Record<PropertyKey, unknown>)[key ? (key(rt) as PropertyKey) : name!];
    return invoke ? invoke(rt, value, receiver) : value;
  };
}

function prepareCall(node: CallExpr, scope: Scope | null): Op {
  const { callee, optional } = node;
  const construct = !optional && callee.type === "Identifier" && BUILTIN_CONSTRUCTORS.has(callee.name);
  const args = node.arguments.map((arg) => prepareValue(arg, scope));
  const invoke: Invoke = (rt, fn, receiver) => {
    if (fn === SHORT || (optional && fn == null)) return SHORT;
    const values: unknown[] = [];
    for (const arg of args) values.push(arg(rt));
    if (construct) return Reflect.construct(fn as new (...args: unknown[]) => unknown, values);
    return Reflect.apply(fn as (...args: unknown[]) => unknown, receiver, values);
  };
  if (callee.type === "MemberExpr") return prepareMember(callee, scope, invoke);
  const read = prepareRaw(callee, scope);
  return (rt) => invoke(rt, read(rt), undefined);
}

function prepareRaw(node: ASTNode, scope: Scope | null): Op {
  switch (node.type) {
    case "NumberLiteral":
    case "StringLiteral":
    case "BooleanLiteral": {
      const { value } = node;
      return () => value;
    }
    case "NullLiteral":
      return () => null;
    case "Identifier":
      return prepareIdentifier(node.name, scope);
    case "MemberExpr":
      return prepareMember(node, scope);
    case "CallExpr":
      return prepareCall(node, scope);
    case "UnaryExpr": {
      const { operator } = node;
      if (!node.prefix)
        return () => {
          throw new Error("Unsupported postfix operator: " + operator);
        };
      const arg = prepareValue(node.argument, scope);
      switch (operator) {
        case "!":
          return (rt) => !arg(rt);
        case "~":
          return (rt) => ~(arg(rt) as number);
        case "+":
          return (rt) => +(arg(rt) as number);
        case "-":
          return (rt) => -(arg(rt) as number);
        case "typeof":
          return (rt) => typeof arg(rt);
        case "void":
          return (rt) => void arg(rt);
        default:
          return (rt) => {
            arg(rt);
            throw new Error("Unknown operator: " + operator);
          };
      }
    }
    case "BinaryExpr": {
      const { operator } = node;
      // 在生成子指令前融合两个静态槽位，保留原生运算符的转换顺序。
      const a = staticSlot(node.left);
      const b = staticSlot(node.right);
      if (a !== undefined && b !== undefined) {
        switch (operator) {
          case "+":
            return ({ slots }) => (slots[a] as number) + (slots[b] as number);
          case "-":
            return ({ slots }) => (slots[a] as number) - (slots[b] as number);
          case "*":
            return ({ slots }) => (slots[a] as number) * (slots[b] as number);
          case "/":
            return ({ slots }) => (slots[a] as number) / (slots[b] as number);
        }
      }
      const left = prepareValue(node.left, scope);
      const right = prepareValue(node.right, scope);
      switch (operator) {
        case "==":
          return (rt) => left(rt) == right(rt);
        case "!=":
          return (rt) => left(rt) != right(rt);
        case "===":
          return (rt) => left(rt) === right(rt);
        case "!==":
          return (rt) => left(rt) !== right(rt);
        case "<":
          return (rt) => (left(rt) as number) < (right(rt) as number);
        case ">":
          return (rt) => (left(rt) as number) > (right(rt) as number);
        case "<=":
          return (rt) => (left(rt) as number) <= (right(rt) as number);
        case ">=":
          return (rt) => (left(rt) as number) >= (right(rt) as number);
        case "<<":
          return (rt) => (left(rt) as number) << (right(rt) as number);
        case ">>":
          return (rt) => (left(rt) as number) >> (right(rt) as number);
        case ">>>":
          return (rt) => (left(rt) as number) >>> (right(rt) as number);
        case "+":
          return (rt) => (left(rt) as number) + (right(rt) as number);
        case "-":
          return (rt) => (left(rt) as number) - (right(rt) as number);
        case "*":
          return (rt) => (left(rt) as number) * (right(rt) as number);
        case "/":
          return (rt) => (left(rt) as number) / (right(rt) as number);
        case "%":
          return (rt) => (left(rt) as number) % (right(rt) as number);
        case "**":
          return (rt) => (left(rt) as number) ** (right(rt) as number);
        case "|":
          return (rt) => (left(rt) as number) | (right(rt) as number);
        case "^":
          return (rt) => (left(rt) as number) ^ (right(rt) as number);
        case "&":
          return (rt) => (left(rt) as number) & (right(rt) as number);
        case "||":
          return (rt) => left(rt) || right(rt);
        case "&&":
          return (rt) => left(rt) && right(rt);
        case "??":
          return (rt) => left(rt) ?? right(rt);
        case "in":
          return (rt) => (left(rt) as PropertyKey) in (right(rt) as object);
        case "instanceof":
          return (rt) => (left(rt) as object) instanceof (right(rt) as new (...args: never[]) => unknown);
        default:
          return (rt) => {
            left(rt);
            right(rt);
            throw new Error("Unknown operator: " + operator);
          };
      }
    }
    case "ConditionalExpr": {
      const test = prepareValue(node.test, scope);
      const yes = prepareValue(node.consequent, scope);
      const no = prepareValue(node.alternate, scope);
      return (rt) => (test(rt) ? yes(rt) : no(rt));
    }
    case "ArrayExpr": {
      const elements = node.elements.map((item) => prepareValue(item, scope));
      return (rt) => {
        const result: unknown[] = [];
        for (const element of elements) result.push(element(rt));
        return result;
      };
    }
    case "ObjectExpr": {
      const properties = node.properties.map(({ computed, key, value }) => {
        const read = prepareValue(value, scope);
        if (computed) {
          const index = prepareValue(key, scope);
          return (obj: Record<PropertyKey, unknown>, rt: Runtime) => {
            obj[index(rt) as PropertyKey] = read(rt);
          };
        }
        if (key.type !== "Identifier" && key.type !== "StringLiteral") {
          return () => {
            throw new Error("Unsupported object key");
          };
        }
        const name = key.type === "Identifier" ? key.name : key.value;
        return (obj: Record<PropertyKey, unknown>, rt: Runtime) => {
          obj[name] = read(rt);
        };
      });
      return (rt) => {
        const result: Record<PropertyKey, unknown> = {};
        for (const assign of properties) assign(result, rt);
        return result;
      };
    }
    case "Placeholder":
      return () => {
        throw new Error("Placeholder is not valid in compiled expressions");
      };
    case "ArrowFunctionExpr":
      return () => {
        throw new Error("Arrow functions are not valid in compiled expressions");
      };
  }
}

function lowerList(expressions: CompiledExpression[], counters: Counters, scope: Scope | null): Instr[] {
  const instrs: Instr[] = [];

  for (const expr of expressions) {
    const slot = counters.slot++;

    if (typeof expr === "string") {
      instrs.push({ kind: "expr", slot, op: prepareValue(parse(expr), scope) });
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
      instrs.push({ kind: "br", slot, op: prepareValue(parse(expr[1]), scope), offset: expr[2] });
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
  if (data.length === 2 && typeof data[1] === "string") {
    return { op: prepareValue(parse(data[1]), null), slot: data[0].length };
  }

  const expressions = data.slice(1) as CompiledExpression[];
  if (expressions.length === 0) throw new Error("No expressions to evaluate");

  validateList(expressions);
  const variableCount = data[0].length;
  return { body: lowerList(expressions, { slot: variableCount, param: 0 }, null) };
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
        lastValue = slots[instr.slot] = instr.op(rt);
        pc++;
        break;
      case "br":
        pc = instr.op(rt) ? pc + instr.offset + 1 : pc + 1;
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
  if ("op" in program) {
    // 表达式可通过 $ 或方法接收者暴露槽位数组，结果写回仍可被观察。
    return (slots[program.slot] = program.op({ slots, env: null }));
  }
  return run(program.body, slots, null);
}
