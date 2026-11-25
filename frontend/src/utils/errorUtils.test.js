import test from "node:test";
import assert from "node:assert/strict";
import { formatApiError } from "./errorUtils.js";

test("formatApiError includes error_type, stage, and request_id for INTERNAL_ERROR", () => {
  const formatted = formatApiError({
    error: "INTERNAL_ERROR",
    error_type: "OperationalError",
    stage: "db_create",
    request_id: "req-12345",
  });
  assert.match(formatted, /INTERNAL_ERROR/);
  assert.match(formatted, /type: OperationalError/);
  assert.match(formatted, /stage: db_create/);
  assert.match(formatted, /request_id: req-12345/);
});

test("formatApiError handles FastAPI 422 validation detail arrays", () => {
  const formatted = formatApiError({
    detail: [{ loc: ["query", "name"], msg: "field required" }],
  });
  assert.equal(formatted, "Validation Error: name: field required");
});
