import { test } from "node:test";
import assert from "node:assert/strict";
import { allows } from "../src/versions.ts";

// [constraint, line, allowed]
const cases: [string, string, boolean][] = [
  // Composer and npm operators
  ["^8.4", "8.4", true],
  ["^8.4", "8.3", false],
  ["^8.4", "9.0", false],
  ["^0.2.3", "0.2", true],
  ["^0.2.3", "0.3", false],
  ["^0.0.3", "0.0", true],
  ["~8.3.2", "8.3", true],
  ["~8.3.2", "8.4", false],
  ["~8.3", "8.5", true],
  ["~8.3", "9.0", false],
  [">=8.1", "8.2", true],
  [">=8.1", "8.0", false],
  [">8.4.1", "8.4", true],
  [">8.4", "8.3", false],
  ["<8.2", "8.1", true],
  ["<8.2", "8.2", false],
  ["<=8.4", "8.4", true],
  ["<=8.4", "8.5", false],
  ["8.3.1", "8.3", true],
  ["8.3.1", "8.4", false],
  ["=8.3", "8.3", true],
  ["!=8.3.0", "8.3", true],
  ["*", "8.2", true],
  ["^8.5@dev", "8.5", true],
  ["v8.4", "8.4", true],
  // wildcards
  ["8.5.*", "8.5", true],
  ["8.5.*", "8.4", false],
  ["8.x", "8.2", true],
  ["8.x", "9.0", false],
  // alternatives and ANDed terms
  ["^7.4 || ^8.3", "8.3", true],
  ["^7.4 || ^8.3", "8.2", false],
  ["^7.4|^8.0", "8.2", true],
  [">=8.3 <8.5", "8.4", true],
  [">=8.3 <8.5", "8.5", false],
  [">=8.2,<8.4", "8.3", true],
  [">=8.2,<8.4", "8.4", false],
  [">= 8.2, < 8.4", "8.3", true],
  // hyphen ranges, partial upper bound includes its whole line
  ["8.2 - 8.4", "8.4", true],
  ["8.2 - 8.4", "8.5", false],
  ["8.2 - 8.4", "8.1", false],
  ["8.2 - 8.4.0", "8.4", true],
  // PEP 440
  ["~=3.10", "3.13", true],
  ["~=3.10", "4.0", false],
  ["~=3.10.2", "3.10", true],
  ["~=3.10.2", "3.11", false],
  ["==3.14.*", "3.14", true],
  [">=3.11,!=3.11.*", "3.11", false],
  [">=3.11,!=3.11.*", "3.12", true],
  [">= 3.12, <4", "4.0", false],
  // a bare major line, and versions past .99
  [">=20", "22", true],
  ["^20.19.0 || ^22.12.0 || >=24", "23", false],
  [">=24.10 <26", "24", true],
  ["26.x", "26", true],
  [">=8.100", "8.100", true],
  ["^8.150", "8", true],
  // a partial version pads with zeros
  [">22", "22", true],
  [">8.4", "8.4", true],
  ["~1.2", "1.9", true],
  // more than three parts, and PEP 440 pre-releases without a dash
  ["8.1.0.0", "8.1", true],
  [">=8.1.0.0", "8.0", false],
  [">=3.13.0rc1", "3.13", true],
  ["==3.13.0rc1", "3.14", false],
  // a blank constraint allows anything; nothing parses, nothing is allowed
  ["", "8.4", true],
  ["  ", "8.4", true],
  ["not-a-version", "8.4", false],
];

// npm reads a partial version as its whole line.
const npmCases: [string, string, boolean][] = [
  [">22", "22", false],
  [">22", "24", true],
  [">22.1", "22", true],
  [">=22", "22", true],
  ["<=22", "22", true],
  ["<=22", "23", false],
  ["~1.2", "1.2", true],
  ["~1.2", "1.3", false],
  ["~1", "1.9", true],
  ["~1.2.3", "1.3", false],
  ["22", "22", true],
  ["", "22", true],
];

test("allows: whether some release of a version line satisfies a constraint", () => {
  for (const [constraint, line, allowed] of cases) {
    assert.equal(
      allows(constraint, line),
      allowed,
      `${JSON.stringify(constraint)} on ${line}`,
    );
  }
  for (const [constraint, line, allowed] of npmCases) {
    assert.equal(
      allows(constraint, line, "npm"),
      allowed,
      `npm ${JSON.stringify(constraint)} on ${line}`,
    );
  }
});
