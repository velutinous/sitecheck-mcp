/**
 * A small JSON Schema validator: the subset of 2020-12 that tool inputs need.
 * Supported: type, enum, const, properties, required, additionalProperties,
 * items, minItems, maxItems, minLength, maxLength, pattern, minimum, maximum.
 * Returns a list of plain-English problems; an empty list means valid.
 */

const typeOf = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value; // string, number, boolean, object
};

const matchesType = (value, type) => {
  const actual = typeOf(value);
  return actual === type || (type === "number" && actual === "integer");
};

export function validate(schema, value, path = "") {
  const at = path || "the input";
  const problems = [];
  if (schema === true || schema == null) return problems;
  if (schema === false) return [`${at} is not allowed`];

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) return [`${at} must be ${types.length > 1 ? "one of " : ""}${types.join(", ")}, not ${typeOf(value)}`];
  }
  if (schema.const !== undefined && value !== schema.const) problems.push(`${at} must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${at} must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`);

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) problems.push(`${at} must be at least ${schema.minLength} character${schema.minLength === 1 ? "" : "s"} long`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) problems.push(`${at} must be at most ${schema.maxLength} characters long`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) problems.push(`${at} does not match the expected format`);
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${at} must be ${schema.minimum} or more`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${at} must be ${schema.maximum} or less`);
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) problems.push(`${at} needs at least ${schema.minItems} item${schema.minItems === 1 ? "" : "s"}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) problems.push(`${at} can have at most ${schema.maxItems} items`);
    if (schema.items !== undefined) value.forEach((item, i) => problems.push(...validate(schema.items, item, `${path}[${i}]`)));
  }

  if (typeOf(value) === "object") {
    const properties = schema.properties || {};
    for (const name of schema.required || []) if (!Object.hasOwn(value, name)) problems.push(`${join(path, name)} is required`);
    for (const [name, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, name)) problems.push(...validate(properties[name], child, join(path, name)));
      else if (schema.additionalProperties === false) problems.push(`${join(path, name)} is not a known option`);
      else if (typeof schema.additionalProperties === "object") problems.push(...validate(schema.additionalProperties, child, join(path, name)));
    }
  }
  return problems;
}

const join = (path, name) => (path ? `${path}.${name}` : name);
