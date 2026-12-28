// The routes' body schemas: checking a request body, and as JSON schema for the
// OpenAPI document.

import type { IncomingMessage } from "node:http";
import { toJsonSchema } from "@pear/sdk/rpc";
import { isRecord } from "@pear/sdk/util";
import type { BodySchema, FieldSpec, FieldType } from "./types.ts";

const MAX_BODY_BYTES = 1 << 20;

const VALID: Record<FieldType, (value: unknown) => boolean> = {
  integer: (value) => typeof value === "number" && Number.isInteger(value) && value >= 0,
  number: (value) => typeof value === "number" && Number.isFinite(value),
  string: (value) => typeof value === "string",
  boolean: (value) => typeof value === "boolean",
};

const EXPECTED: Record<FieldType, string> = {
  integer: "a non-negative integer",
  number: "a number",
  string: "a string",
  boolean: "a boolean",
};

function parseType(type: `${FieldType}` | `${FieldType}?`) {
  const optional = type.endsWith("?");
  // The template literal type guarantees what's left is a FieldType.
  const base = type.replace("?", "") as FieldType;
  return { base, optional };
}

const isOptional = (spec: FieldSpec) => typeof spec === "string" && spec.endsWith("?");

/** Validates a JSON body against a schema; returns an error message or null. */
export function validateBody(schema: BodySchema, body: unknown): string | null {
  if (!isRecord(body)) return "expected a JSON object";
  for (const [key, spec] of Object.entries(schema)) {
    const error = fieldError(key, spec, body[key]);
    if (error) return error;
  }
  return null;
}

function fieldError(key: string, spec: FieldSpec, value: unknown) {
  if (typeof spec !== "string") {
    const values = Array.isArray(spec) ? spec : (spec as { readonly enum: readonly string[] }).enum;
    const optional = !Array.isArray(spec) && (spec as { readonly optional?: boolean }).optional === true;
    if (value === undefined && optional) return null;
    if (values.includes(value as string)) return null;
    return `${key} must be one of ${values.join(", ")}`;
  }
  if (value === undefined && isOptional(spec)) return null;
  if (spec === "string[]") {
    return Array.isArray(value) && value.every((item) => typeof item === "string") ? null : `${key} must be an array of strings`;
  }
  if (spec === "number[]") {
    return Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isFinite(item))
      ? null
      : `${key} must be an array of numbers`;
  }
  if (spec === "record") {
    return isRecord(value) ? null : `${key} must be an object`;
  }
  const { base } = parseType(spec as `${FieldType}` | `${FieldType}?`);
  return VALID[base](value) ? null : `${key} must be ${EXPECTED[base]}`;
}

export function jsonSchema(schema: BodySchema) {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, spec] of Object.entries(schema)) {
    if (typeof spec !== "string") {
      const values = Array.isArray(spec) ? spec : (spec as { readonly enum: readonly string[] }).enum;
      const optional = !Array.isArray(spec) && (spec as { readonly optional?: boolean }).optional === true;
      properties[key] = { type: "string", enum: values };
      if (!optional) required.push(key);
      continue;
    }
    if (spec === "record") {
      properties[key] = { type: "object", additionalProperties: true };
      required.push(key);
      continue;
    }
    if (spec === "string[]" || spec === "number[]") {
      properties[key] = { type: "array", items: { type: spec === "string[]" ? "string" : "number" } };
      required.push(key);
      continue;
    }
    const { base, optional } = parseType(spec as `${FieldType}` | `${FieldType}?`);
    if (!optional) required.push(key);
    properties[key] = { type: base };
  }
  return { type: "object", properties, required };
}

export const BODY_TOO_LARGE = "body too large";

export function readBody(req: IncomingMessage) {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      reject(new Error(BODY_TOO_LARGE));
      req.destroy();
    } else chunks.push(chunk);
  });
  req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  req.on("error", reject);
  return promise;
}

export { isRecord as isJsonObject };

/** The input's JSON schema for the OpenAPI document and MCP; parts JSON schema can't express are left out. */
export function inputJsonSchema(input: Parameters<typeof toJsonSchema>[0]) {
  try {
    return toJsonSchema(input, { errorMode: "ignore" });
  } catch {
    return undefined;
  }
}
