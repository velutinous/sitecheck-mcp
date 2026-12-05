import test from "node:test";
import assert from "node:assert/strict";
import { validate } from "../lib/schema.js";

const schema = {
  type: "object",
  properties: {
    url: { type: "string", minLength: 3, maxLength: 10 },
    depth: { type: "integer", minimum: 1, maximum: 5 },
    ratio: { type: "number" },
    mode: { type: "string", enum: ["fast", "full"] },
    tags: { type: "array", maxItems: 2, items: { type: "string", pattern: "^[a-z]+$" } },
    nested: { type: "object", properties: { on: { type: "boolean" } }, required: ["on"], additionalProperties: false },
  },
  required: ["url"],
  additionalProperties: false,
};

test("valid input has no problems", () => {
  assert.deepEqual(validate(schema, { url: "a.test", depth: 2, ratio: 1.5, mode: "fast", tags: ["a"], nested: { on: true } }), []);
  assert.deepEqual(validate(schema, { url: "a.test", ratio: 2 }), [], "an integer is a number");
});

test("problems are named in plain English, with their path", () => {
  assert.deepEqual(validate(schema, {}), ["url is required"]);
  assert.deepEqual(validate(schema, { url: 5 }), ["url must be string, not integer"]);
  assert.deepEqual(validate(schema, { url: "ab" }), ["url must be at least 3 characters long"]);
  assert.deepEqual(validate(schema, { url: "abc", extra: 1 }), ["extra is not a known option"]);
  assert.deepEqual(validate(schema, { url: "abc", depth: 1.5 }), ["depth must be integer, not number"]);
  assert.deepEqual(validate(schema, { url: "abc", depth: 9 }), ["depth must be 5 or less"]);
  assert.deepEqual(validate(schema, { url: "abc", mode: "slow" }), ['mode must be one of: "fast", "full"']);
  assert.deepEqual(validate(schema, { url: "abc", tags: ["ok", "NO"] }), ["tags[1] does not match the expected format"]);
  assert.deepEqual(validate(schema, { url: "abc", tags: ["a", "b", "c"] }), ["tags can have at most 2 items"]);
  assert.deepEqual(validate(schema, { url: "abc", nested: { off: 1 } }), ["nested.on is required", "nested.off is not a known option"]);
  assert.deepEqual(validate(schema, []), ["the input must be object, not array"]);
  assert.deepEqual(validate(schema, null), ["the input must be object, not null"]);
});

test("inherited names are not mistaken for declared properties", () => {
  assert.deepEqual(validate(schema, JSON.parse('{"url":"abc","__proto__":1,"constructor":2}')), ["__proto__ is not a known option", "constructor is not a known option"]);
  assert.deepEqual(validate({ type: "object", required: ["toString"] }, {}), ["toString is required"]);
});
