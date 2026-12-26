const { mock, describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");

const fakeConnection = () => {
  const handlers = new Map();
  const connection = {
    onNotification(method, handler) {
      handlers.set(method, handler);
      return { dispose: () => handlers.delete(method) };
    },
    sendNotification: mock.fn(async () => {}),
    sendRequest: mock.fn(
      (
        (value) => () =>
          value
      )(new Promise(() => {})),
    ),
  };
  return {
    connection,
    handlers,
    emit(method, params) {
      handlers.get(method)?.(params);
    },
  };
};

describe("clangd initial document readiness", () => {
  const uri = "file:///fixture/main.cpp";
  const method = "textDocument/clangd.fileStatus";
  let client, fake;
  beforeEach(() => {
    fake = fakeConnection();
    client = new LiveLspClient({ displayName: "clangd" }, "/fixture");
    client.connection = fake.connection;
    client.startupDeadline = Date.now() + 30000;
  });

  it("requires this document's idle notification after didOpen", async () => {
    client.notifications.push({ method, params: { uri, state: "idle" } });
    let ready = false;
    const pending = client.open(uri, "cpp", "int main() {}").then(() => (ready = true));
    fake.emit("textDocument/publishDiagnostics", { uri, diagnostics: [] });
    fake.emit(method, { uri: "file:///fixture/other.cpp", state: "idle" });
    fake.emit(method, { uri, state: "parsing main file" });
    await Promise.resolve();
    assert.equal(ready, false);
    assert.equal(fake.connection.sendNotification.mock.callCount(), 1);
    assert.equal(
      fake.connection.sendNotification.mock.calls.at(-1).arguments[0],
      "textDocument/didOpen",
    );
    fake.emit(method, { uri, state: "idle" });
    await pending;
    assert.equal(ready, true);
    assert.equal(fake.handlers.size, 0);
  });

  it("subscribes before sending didOpen so an immediate acknowledgement is retained", async () => {
    fake.connection.sendNotification.mock.mockImplementation(() => {
      assert.equal(fake.handlers.has(method), true);
      fake.emit(method, { uri, state: "idle" });
      return Promise.resolve();
    });
    await client.open(uri, "cpp", "int main() {}");
    assert.equal(fake.handlers.size, 0);
  });

  it("does not reuse readiness from a previous connection generation", async () => {
    const previous = client.open(uri, "cpp", "int main() {}");
    const rejected = assert.rejects(previous, { message: /connection changed/ });
    const next = fakeConnection();
    client.connection = next.connection;
    let ready = false;
    const pending = client.open(uri, "cpp", "int main() {}").then(() => (ready = true));
    fake.emit(method, { uri, state: "idle" });
    await rejected;
    assert.equal(ready, false);
    next.emit(method, { uri, state: "idle" });
    await pending;
    assert.equal(ready, true);
  });

  it("uses only the remaining startup budget and keeps ordinary requests at 10 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    client.startupDeadline = Date.now() + 1000;
    const startup = assert.rejects(client.open(uri, "cpp", "int main() {}"), {
      message: /timed out after 1000ms/,
    });
    t.mock.timers.tick(1000);
    await startup;
    assert.equal(fake.handlers.size, 0);
    let failed = false;
    const request = client.request("textDocument/definition", {}).catch((error) => {
      failed = true;
      assert.ok(error.message.includes("timed out after 10000ms"));
    });
    t.mock.timers.tick(9999);
    await Promise.resolve();
    assert.equal(failed, false);
    t.mock.timers.tick(1);
    await request;
    assert.equal(failed, true);
    assert.equal(fake.connection.sendRequest.mock.callCount(), 1);
  });
});
