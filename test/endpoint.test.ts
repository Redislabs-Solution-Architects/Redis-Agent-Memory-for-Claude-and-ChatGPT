import assert from "node:assert/strict";
import test from "node:test";
import { isAllowedMemoryEndpoint } from "../src/endpoint.js";

test("memory endpoints must be HTTPS, except plain HTTP on the loopback interface", () => {
  for (const url of ["https://memory.example.test", "https://127.0.0.1:9000", "http://127.0.0.1:19000",
    "http://localhost:19000/", "http://[::1]:19000", "http://127.12.0.1"]) {
    assert.equal(isAllowedMemoryEndpoint(new URL(url)), true, url);
  }
  for (const url of ["http://memory.example.test", "http://10.0.0.5:19000", "http://localhost.example.test",
    "http://127.0.0.1.nip.io", "https://user:secret@memory.example.test", "http://user@127.0.0.1:19000", "ftp://127.0.0.1"]) {
    assert.equal(isAllowedMemoryEndpoint(new URL(url)), false, url);
  }
});
