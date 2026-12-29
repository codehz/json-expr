import { describe, expect, test } from "bun:test";

import { compile, evaluate, expr, variable } from "../../index";
import { compileAndEvaluate } from "./test-helper";

describe("evaluate 单元测试", () => {
  test("Box 接收第三个变量的宽高，保留方法接收者和未使用的中间槽位", () => {
    const data: [string[], string] = [["ui", "svg", "input"], "$[0].Box({width:$[2].width,height:$[2].height})"];
    const ui = {
      kind: "box",
      Box(props: { width: number; height: number }) {
        return { kind: this.kind, ...props };
      },
    };
    const svg = { width: 0, height: 0 };
    expect(evaluate(data, { ui, svg, input: { width: 320, height: 180, extra: true } })).toEqual({
      kind: "box",
      width: 320,
      height: 180,
    });
  });

  test("已编译的 Svg 表达式可直接读取中文属性作为旋转角度", () => {
    const data: [string[], string] = [
      ["ui", "svg", "input"],
      '$[0].Svg({width:16,height:16,viewBox:{width:16,height:16},children:[$[1].path({d:"M3 6.5 L9 6.5 L9 4 L13 8 L9 12 L9 9.5 L3 9.5 Z",fill:"rgba(255, 210, 80, 0.82)",stroke:{color:"rgba(110, 70, 0, 0.9)",width:0.8},transform:{rotate:[$[2].角度,8,8]}})]})',
    ];
    const ui = { Svg: ({ children }: { children: unknown[] }) => children };
    const svg = { path: ({ transform }: { transform: { rotate: number[] } }) => transform.rotate };
    expect(evaluate(data, { ui, svg, input: { 角度: 45 } })).toEqual([[45, 8, 8]]);
    expect(evaluate(data, { ui, svg, input: { 角度: -90 } })).toEqual([[-90, 8, 8]]);
  });

  describe("缓存机制", () => {
    test("重复调用使用缓存的求值函数", () => {
      const x = variable<number>();
      const sum = expr({ x })("x + 1");
      const compiled = compile(sum, { x });

      // 多次调用应该返回正确结果
      expect(evaluate<number>(compiled, { x: 5 })).toBe(6);
      expect(evaluate<number>(compiled, { x: 10 })).toBe(11);
      expect(evaluate<number>(compiled, { x: 0 })).toBe(1);
      expect(evaluate<number>(compiled, { x: -5 })).toBe(-4);
    });
  });

  describe("错误处理", () => {
    test("无效的属性起始字符仍报告位置和附近表达式", () => {
      expect(() => evaluate([["input"], "$[0].\u0301"], { input: {} })).toThrow(
        'Expected identifier at position 5 near "$[0].\u0301"'
      );
    });

    test("缺少必需变量时抛出错误", () => {
      const x = variable<number>();
      const y = variable<number>();

      const sum = expr({ x, y })("x + y");
      const compiled = compile(sum, { x, y });

      expect(() => {
        evaluate<number>(compiled, { x: 2 });
      }).toThrow("Missing required variable: y");
    });

    test("缺少多个变量时报告第一个", () => {
      const a = variable<number>();
      const b = variable<number>();
      const c = variable<number>();

      const e = expr({ a, b, c })("a + b + c");
      const compiled = compile(e, { a, b, c });

      expect(() => {
        evaluate<number>(compiled, {});
      }).toThrow("Missing required variable:");
    });
  });

  describe("边界情况", () => {
    test("空变量列表", () => {
      // 常量表达式
      const e = expr({})("1 + 2");
      expect(compileAndEvaluate<number>(e, {}, {})).toBe(3);
    });

    test("undefined 和 null 值", () => {
      const x = variable<number | null | undefined>();
      const y = variable<number>();

      const e = expr({ x, y })("x ?? y");
      const compiled = compile(e, { x, y });

      expect(evaluate<number>(compiled, { x: null, y: 10 })).toBe(10);
      expect(evaluate<number>(compiled, { x: undefined, y: 10 })).toBe(10);
      expect(evaluate<number>(compiled, { x: 5, y: 10 })).toBe(5);
    });
  });
});
