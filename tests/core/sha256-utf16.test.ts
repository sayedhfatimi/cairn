import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../../src/core/index.js";

/**
 * Characterisation (refactor pass 1, CMP-13): sha256Hex over non-ASCII text, including
 * surrogate pairs and lone surrogates (encoded as 3-byte sequences, not U+FFFD). Values
 * written by the base code (cairn 0.9.0, `54a93c4`).
 */
describe("sha256Hex UTF-16 handling", () => {
  test.each([
    ["é", "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c"],
    ["€", "c4cc90ed3d26f12d4b08a75140970a7904035c31cbb4515a83f19b9003c00d1d"],
    [
      "\ud83d\ude00",
      "f0443a342c5ef54783a111b51ba56c938e474c32324d90c3a60c9c8e3a37e2d9",
    ],
    [
      "a\ud800b",
      "45e334b6c74ca5db8d8f8fcd1157fb31a2ebc9953e0d8d182e37b6b67e6a1705",
    ],
    [
      "\udc00",
      "b2d612a08bec1f41120ebd961f62ef19678375b5788c70d3f8f4c02e345ed412",
    ],
    [
      "x\ud83d",
      "1ab59e13d16333af9701315640edec807b1eb6892a1fcf2132eeb7a6068900a4",
    ],
    [
      "\ud83d\ude00\ud83d",
      "9f3348dfc906c72e2dd6d9e4ae53bd41bc452040fbf64123ec76c769eb4d58ab",
    ],
  ])("%j", (input, expected) => {
    expect(sha256Hex(input)).toBe(expected);
  });
});
