import assert from "node:assert/strict";
import test from "node:test";
import { triggerBlobDownload } from "../src/lib/download.ts";

test("triggerBlobDownload keeps the blob URL alive after the click, then revokes it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const link = { click: t.mock.fn() };
  globalThis.document = { createElement: () => link };
  t.after(() => { delete globalThis.document; });
  const create = t.mock.method(URL, "createObjectURL", () => "blob:kenri-test");
  const revoke = t.mock.method(URL, "revokeObjectURL", () => {});

  triggerBlobDownload("receipt.json", "application/json", '{"ok":true}');

  const blob = create.mock.calls[0].arguments[0];
  assert.equal(blob.type, "application/json");
  assert.equal(await blob.text(), '{"ok":true}');
  assert.equal(link.href, "blob:kenri-test");
  assert.equal(link.download, "receipt.json");
  assert.equal(link.click.mock.callCount(), 1);
  assert.equal(revoke.mock.callCount(), 0);

  t.mock.timers.tick(1000);
  assert.deepEqual(revoke.mock.calls.map((call) => call.arguments), [["blob:kenri-test"]]);
});
