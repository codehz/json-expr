import type { CompiledData } from "../types";
import { execute, prepare, type PreparedProgram } from "./interpret";

/**
 * 一级缓存：WeakMap - 使用 CompiledData 对象引用作为 key
 * 优势：O(1) 查找，无序列化开销，自动 GC
 * 适用：相同引用被重复使用的场景
 */
const weakEvaluatorCache = new WeakMap<CompiledData, PreparedProgram>();

/**
 * 二级缓存：LRU Map - 使用编译数据指纹作为 key
 * 优势：支持内容相同但引用不同的对象，有大小限制避免内存泄漏
 * 适用：CompiledData 被频繁重建但内容重复的场景
 */
const MAX_LRU_CACHE_SIZE = 128;
const lruEvaluatorCache = new Map<string, PreparedProgram>();

/**
 * 从 LRU 缓存获取已准备的程序，并将命中项移至末尾（最近使用）
 */
function getFromLruCache(key: string): PreparedProgram | undefined {
  const program = lruEvaluatorCache.get(key);
  if (program) {
    // 移动到末尾（标记为最近使用）
    lruEvaluatorCache.delete(key);
    lruEvaluatorCache.set(key, program);
  }
  return program;
}

/**
 * 向 LRU 缓存写入已准备的程序，超出限制时淘汰最久未使用的项
 */
function setToLruCache(key: string, program: PreparedProgram): void {
  if (lruEvaluatorCache.has(key)) {
    lruEvaluatorCache.delete(key);
  } else if (lruEvaluatorCache.size >= MAX_LRU_CACHE_SIZE) {
    // 删除第一个元素（最久未使用）
    const firstKey = lruEvaluatorCache.keys().next().value;
    if (firstKey !== undefined) {
      lruEvaluatorCache.delete(firstKey);
    }
  }
  lruEvaluatorCache.set(key, program);
}

/**
 * 执行编译后的表达式
 *
 * @template TResult - 表达式结果类型
 * @param data - 编译后的数据结构 [变量名列表, 表达式1, 表达式2, ...]
 * @param values - 变量值映射，按变量名提供值
 * @returns 最后一个表达式的求值结果
 *
 * @throws 如果运行时类型验证失败或表达式执行出错
 *
 * @example
 * ```ts
 * const compiled = [["x", "y"], "$[0]+$[1]", "$[1]*2"]
 * const result = evaluate<number>(compiled, { x: 2, y: 3 })
 * // => 6  (3 * 2)
 * ```
 */
export function evaluate<TResult = unknown>(data: CompiledData, values: Record<string, unknown>): TResult {
  // 一级缓存：WeakMap 命中时跳过结构性校验（数据结构不会变）
  let program = weakEvaluatorCache.get(data);
  let variableNames: string[];

  if (program) {
    variableNames = data[0];
  } else {
    if (data.length < 1) {
      throw new Error("Invalid compiled data: must have at least variable names");
    }
    variableNames = data[0];
    if (!Array.isArray(variableNames)) {
      throw new Error("Invalid compiled data: first element must be variable names array");
    }
    for (let i = 0; i < variableNames.length; i++) {
      if (typeof variableNames[i] !== "string") {
        throw new Error("Invalid compiled data: variable names must be strings");
      }
    }

    // 二级缓存：LRU 内容匹配
    const cacheKey = JSON.stringify(data);
    program = getFromLruCache(cacheKey);

    if (!program) {
      program = prepare(data);
      setToLruCache(cacheKey, program);
    }

    weakEvaluatorCache.set(data, program);
  }

  // 单次遍历：验证存在性 + 构造取值数组
  const len = variableNames.length;
  const slots: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const name = variableNames[i]!;
    if (!(name in values)) {
      throw new Error(`Missing required variable: ${name}`);
    }
    slots.push(values[name]);
  }

  try {
    return execute(program, slots) as TResult;
  } catch (error) {
    throw new Error(`Failed to evaluate expression: ${error instanceof Error ? error.message : String(error)}`);
  }
}
