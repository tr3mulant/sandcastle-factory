import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

/** The Frontend Protocol's JSON Schema, the reference every stdout line under --events must match. */
export const schema = JSON.parse(
  readFileSync(
    new URL("../docs/frontend-protocol.schema.json", import.meta.url),
    "utf8",
  ),
);

/** Whether one parsed line matches the schema; its errors are on `validLine.errors`. */
export const validLine = new Ajv2020({ allErrors: true }).compile(schema);

/**
 * Asserts that `lines` is a whole --events stdout: every line matches the schema, `version` first, then a
 * `lease`, `result` last, and no gap between two lines outlasts the latest `lease`'s `within`. Returns the parsed lines.
 */
export function assertProtocol(lines: string[]) {
  const events = lines.map((line) => JSON.parse(line));
  for (const [i, event] of events.entries())
    assert.ok(
      validLine(event),
      `line ${i + 1}: ${lines[i]}\n${JSON.stringify(validLine.errors, null, 2)}`,
    );
  assert.equal(events[0]?.type, "version", lines.join("\n"));
  assert.equal(events[1]?.type, "lease", lines.join("\n"));
  let within = Infinity;
  for (const [i, event] of events.entries()) {
    if (i > 0)
      assert.ok(
        Date.parse(event.ts) - Date.parse(events[i - 1].ts) <= within * 1000,
        `line ${i + 1} came after the lease of ${within} s expired`,
      );
    if (event.type === "lease") within = event.within;
  }
  assert.equal(events.at(-1)?.type, "result", lines.join("\n"));
  return events;
}
