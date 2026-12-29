/**
 * 解析器工具函数
 */

/**
 * 判断字符是否为数字 0-9
 */
export function isDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57; // 0-9
}

/**
 * 判断字符是否为十六进制数字 0-9, A-F, a-f
 */
export function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/** ASCII 走快速路径，其余码点按 ECMAScript 标识符规则判断。 */
export function isIdentifierStart(code: number | undefined): boolean {
  if (code === undefined) return false;
  if (code > 127) return /\p{ID_Start}/u.test(String.fromCodePoint(code));
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

export function isIdentifierPart(code: number | undefined): boolean {
  if (code === undefined) return false;
  if (code > 127) return code === 0x200c || code === 0x200d || /\p{ID_Continue}/u.test(String.fromCodePoint(code));
  return (code >= 48 && code <= 57) || isIdentifierStart(code);
}
