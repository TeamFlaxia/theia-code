import { expect, test } from "bun:test"
import { Token } from "@opencode/core/util/token"

test("token estimate keeps the ASCII prose baseline and handles empty text", () => {
  expect(Token.estimate("")).toBe(0)
  expect(Token.estimate("text")).toBe(1)
  expect(Token.estimate("hello world")).toBe(3)
  expect(Token.estimate("x".repeat(4_000))).toBe(1_000)
})

test("token estimate counts dense code and punctuation higher than prose of the same length", () => {
  const prose = "abcdefghijklmnop"
  const json = '{"a":1,"b":[true,false]}'
  expect(Token.estimate(json)).toBeGreaterThan(Token.estimate(prose))
  expect(Token.estimate('{"key":"value"}')).toBe(6)
})

test("token estimate counts CJK and astral text higher than ASCII of the same length", () => {
  expect(Token.estimate("中文测试")).toBe(6)
  expect(Token.estimate("日本語のテスト")).toBe(11)
  expect(Token.estimate("😀")).toBe(2)
  expect(Token.estimate("é")).toBe(1)
  expect(Token.estimate("中文")).toBeGreaterThan(Token.estimate("ab"))
})

test("token estimate is deterministic", () => {
  const text = "const value = { key: [1, 2, 3] } // コメント\n"
  expect(Token.estimate(text)).toBe(Token.estimate(text))
})

test("token estimate margin rounds up conservatively", () => {
  expect(Token.withMargin(0)).toBe(0)
  expect(Token.withMargin(1_000)).toBe(1_150)
  expect(Token.withMargin(1)).toBe(2)
})
