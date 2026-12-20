import { describe, expect, test } from "bun:test";

import { compile, evaluate, expr, lambda, variable, wrap } from "../../index";
import { compileAndEvaluate } from "./test-helper";

describe("解释执行", () => {
  test("单表达式通过方法接收者暴露槽位时仍写回结果", () => {
    const readResult = evaluate<() => unknown>([["fn"], "$[0]()"], {
      fn(this: unknown[]) {
        return () => this[1];
      },
    });
    expect(readResult()).toBe(readResult);
  });

  test("槽位运算保留原生加法转换和非交换运算的顺序", () => {
    const data: [string[], string] = [["x", "y"], "[$[0]+$[1],$[1]-$[0],$[0]*$[1],$[1]/$[0]]"];
    expect(evaluate(data, { x: "2", y: 8 })).toEqual(["28", 6, 16, 4]);
    expect(evaluate(data, { x: 2n, y: 9n })).toEqual([11n, 7n, 18n, 4n]);
  });

  test("可选方法调用跳过参数，链结束后才转换为 undefined", () => {
    const data: [string[], string] = [["obj", "arg"], "$[0]?.get?.($[1]()).value ?? 9"];
    let calls = 0;
    const arg = () => ++calls;
    expect(evaluate(data, { obj: null, arg })).toBe(9);
    expect(evaluate(data, { obj: {}, arg })).toBe(9);
    const obj = {
      base: 3,
      get(n: number) {
        return { value: this.base + n };
      },
    };
    expect(evaluate(data, { obj, arg })).toBe(4);
    expect(calls).toBe(1);
  });

  test("缓存指令不复用对象和数组结果", () => {
    const data: [string[], string] = [["key", "x"], "{[$[0]]: [$[1]]}"];
    const first = evaluate<{ a: number[] }>(data, { key: "a", x: 1 });
    first.a.push(2);
    expect(evaluate(data, { key: "a", x: 3 })).toEqual({ a: [3] });
    expect(first).toEqual({ a: [1, 2] });
  });

  test("槽位调用保留接收者，动态下标使用本次输入", () => {
    function read(this: unknown[]) {
      return this[1];
    }
    expect(evaluate([["read", "x"], "$[0]()"], { read, x: 42 })).toBe(42);
    const data: [string[], string] = [["index", "x", "y"], "$[$[0]]"];
    expect(evaluate(data, { index: 1, x: 2, y: 3 })).toBe(2);
    expect(evaluate(data, { index: 2, x: 4, y: 5 })).toBe(5);
  });

  test("未执行的分支不会解析未知标识符的值", () => {
    const data: [string[], string] = [["ok"], "$[0] ? Math.abs(-2) : missing"];
    expect(evaluate(data, { ok: true })).toBe(2);
    expect(() => evaluate(data, { ok: false })).toThrow("Unknown identifier: missing");
  });

  test("短路求值跳过副作用", () => {
    const flag = variable<boolean>();
    const probe = variable<() => number>();
    const expression = expr({ flag, probe })("flag && probe()");
    const compiled = compile(expression, { flag, probe });

    let calls = 0;
    const probeFn = () => {
      calls++;
      return 42;
    };

    calls = 0;
    expect(evaluate<boolean | number>(compiled, { flag: false, probe: probeFn })).toBe(false);
    expect(calls).toBe(0);

    calls = 0;
    expect(evaluate<boolean | number>(compiled, { flag: true, probe: probeFn })).toBe(42);
    expect(calls).toBe(1);
  });

  test("可选链在对象为 null 时不读取键", () => {
    const obj = variable<Record<string, number> | null>();
    const box = variable<{ readonly value: string }>();
    const expression = expr({ obj, box })("obj?.[box.value]");
    const compiled = compile(expression, { obj, box });

    let reads = 0;
    const boxValue = {
      get value() {
        reads++;
        return "a";
      },
    };

    reads = 0;
    expect(evaluate<number | undefined>(compiled, { obj: null, box: boxValue })).toBeUndefined();
    expect(reads).toBe(0);

    reads = 0;
    expect(evaluate<number | undefined>(compiled, { obj: { a: 3 }, box: boxValue })).toBe(3);
    expect(reads).toBe(1);
  });

  test("构造 Date 而不是把 Date 当函数调用", () => {
    const value = wrap(new Date(0)).getTime();
    expect(compileAndEvaluate<number>(value, {}, {})).toBe(0);
  });

  test("闭包在求值返回后仍能读取捕获的变量", () => {
    const x = variable<number>();
    const make = lambda<[number], number>((y) => expr({ y, x })("y + x"));
    const compiled = compile(make, { x });
    const fn = evaluate<(y: number) => number>(compiled, { x: 10 });

    expect(fn(3)).toBe(13);
    expect(fn(0)).toBe(10);
  });

  test("编译字符串保留 JSON 转义", () => {
    const s = variable<string>();
    const expression = expr({ s })('s + "\\u0001\\b\\f"');
    expect(compileAndEvaluate<string>(expression, { s }, { s: ">" })).toBe(">\u0001\b\f");
  });

  test("拒绝 eval 和 Function", () => {
    let evalCalls = 0;
    const originalEval = globalThis.eval;
    globalThis.eval = (() => {
      evalCalls++;
      return 0;
    }) as typeof globalThis.eval;

    try {
      expect(() => evaluate([[], "eval(1)"], {})).toThrow("Unknown identifier: eval");
      expect(evalCalls).toBe(0);
    } finally {
      globalThis.eval = originalEval;
    }

    let functionCalls = 0;
    const OriginalFunction = globalThis.Function;
    globalThis.Function = function FunctionSpy() {
      functionCalls++;
      return function noop() {
        return 0;
      };
    } as unknown as FunctionConstructor;

    try {
      expect(() => evaluate([[], "Function('return 1')()"], {})).toThrow("Unknown identifier: Function");
      expect(functionCalls).toBe(0);
    } finally {
      globalThis.Function = OriginalFunction;
    }
  });
});
