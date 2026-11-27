import assert from "node:assert/strict";
import { CdpDriver, launchChrome } from "../browser/cdp-driver.js";
import { createAgent } from "../factory.js";
import { startDemoServer } from "./server.js";

const PRODUCTS = ["aside", "comet", "trycua", "dia"];

export async function runSmokeSuite({ headed = process.argv.includes("--headed") } = {}) {
  const server = await startDemoServer();
  const launchStart = performance.now();
  const chrome = await launchChrome({ headless: !headed });
  const driver = await CdpDriver.connect(chrome.wsUrl);
  const launchMs = Math.round((performance.now() - launchStart) * 10) / 10;

  console.log(`Real-Chrome smoke test (launch + CDP connect: ${launchMs} ms, page: ${server.url})\n`);

  const rows = [];
  try {
    for (const product of PRODUCTS) {
      await driver.open(server.url);
      const agent = createAgent({ product, brain: "mock", driver, batch: true });
      try {
        const result = await agent.run("Fill in the signup form and submit it");
        assert.equal(result.ok, true, `${product} failed: ${result.reason}`);
        assert.match(result.summary, /welcome aboard/i, `${product} did not reach confirmation`);

        const { timing } = result;
        rows.push({
          product: agent.product.id,
          status: agent.product.status,
          steps: result.steps,
          observeMs: timing.observeMs,
          decideMs: timing.decideMs,
          actMs: timing.actMs,
          totalMs: timing.totalMs,
          summary: result.summary,
        });
      } finally {
        await agent.close({ closeDriver: false });
      }
    }
  } finally {
    await driver.close().catch(() => {});
    await chrome.close().catch(() => {});
    await server.close().catch(() => {});
  }

  for (const row of rows) {
    console.log(
      `✓ ${row.product.padEnd(8)} [${row.status.padEnd(8)}] steps=${row.steps}  observe=${row.observeMs}ms  decide=${row.decideMs}ms  act=${row.actMs}ms  total=${row.totalMs}ms  -> ${row.summary}`,
    );
  }
  return rows;
}

if (import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href) {
  runSmokeSuite()
    .then(() => {
      console.log("\nAll 4 adapter smoke runs passed.");
    })
    .catch((error) => {
      console.error(`\nSmoke test failed: ${error.message}`);
      process.exitCode = 1;
    });
}
