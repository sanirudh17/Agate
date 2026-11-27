import test from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry, validateSchema } from "../src/core/tools.js";
import { PermissionError, ToolError } from "../src/core/errors.js";

test("validateSchema catches missing fields, bad types, and enums", () => {
  const schema = {
    type: "object",
    properties: {
      name: { type: "string", minLength: 2 },
      count: { type: "integer" },
      mode: { type: "string", enum: ["fast", "full"] },
    },
    required: ["name", "mode"],
  };

  assert.deepEqual(validateSchema(schema, { name: "ada", count: 3, mode: "fast" }), []);
  const errs = validateSchema(schema, { name: "a", count: 1.5, mode: "bogus" });
  assert.equal(errs.length, 3);
});

test("ToolRegistry refuses OS tools unless allowOsInput is enabled", async () => {
  const reg = new ToolRegistry({ allowOsInput: false }).register({
    name: "os.click",
    permission: "os",
    description: "os click",
    input: { type: "object", properties: { x: { type: "integer" } }, required: ["x"] },
    handler: async ({ x }) => ({ ok: true, x }),
  });

  await assert.rejects(reg.execute("os.click", { x: 10 }), PermissionError);
  reg.allowOsInput = true;
  assert.deepEqual(await reg.execute("os.click", { x: 10 }), { ok: true, x: 10 });
});

test("ToolRegistry rejects unknown tools and duplicate names", async () => {
  const reg = new ToolRegistry().register({
    name: "ping",
    description: "ping",
    handler: async () => ({ ok: true }),
  });

  assert.throws(() => reg.register({ name: "ping", handler: () => {} }), /Duplicate tool/);
  await assert.rejects(reg.execute("missing", {}), ToolError);
});
