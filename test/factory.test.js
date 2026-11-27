import test from "node:test";
import assert from "node:assert/strict";
import { createAgent } from "../src/factory.js";
import { AdapterError } from "../src/core/errors.js";
import { FakeDriver } from "./helpers/fake-driver.js";

test("createAgent drives aside, comet, trycua, trikuwa, and dia through one universal engine", async () => {
  for (const product of ["aside", "comet", "trycua", "trikuwa", "dia", "universal"]) {
    const driver = new FakeDriver();
    const agent = createAgent({ product, brain: "mock", driver, batch: true });
    const result = await agent.run("Fill in the signup form and submit it");

    assert.equal(result.ok, true, `${product} failed`);
    assert.match(result.summary, /Welcome aboard/);
    assert.equal(result.steps, 2);
    assert.equal(agent.session.state, "done");

    if (product === "dia") {
      assert.equal(agent.product.status, "UNKNOWN");
      assert.equal(agent.brain.meta.nativeBrainStatus, "UNKNOWN");
    }
    await agent.close({ closeDriver: false });
  }
});

test("createAgent rejects unknown product adapters loudly", () => {
  const driver = new FakeDriver();
  assert.throws(() => createAgent({ product: "mystery", brain: "mock", driver }), AdapterError);
});
