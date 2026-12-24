import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";

const credentials = { AGENT_MEMORY_STORE_ID: "example-store", AGENT_MEMORY_API_KEY: "test-key" };

test("bridge configuration rejects unsafe memory endpoints", () => {
  for (const endpoint of [
    "http://memory.example.test",
    "HtTp://memory.example.test",
    "http://127.0.0.1",
    "//memory.example.test",
    "https://",
    "https://user:password@memory.example.test",
  ]) {
    assert.throws(() => loadConfig({ ...credentials, AGENT_MEMORY_BASE_URL: endpoint }), {
      message: "AGENT_MEMORY_BASE_URL must be an HTTPS URL without embedded credentials",
    });
  }
});

test("bridge configuration preserves the HTTPS service path and store credentials", () => {
  const config = loadConfig({ ...credentials, AGENT_MEMORY_BASE_URL: " https://memory.example.test:8443/service/// " });
  assert.equal(config.baseUrl, "https://memory.example.test:8443/service");
  assert.equal(config.storeId, credentials.AGENT_MEMORY_STORE_ID);
  assert.equal(config.apiKey, credentials.AGENT_MEMORY_API_KEY);
});
