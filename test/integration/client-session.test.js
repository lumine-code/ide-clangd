const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const executable = process.env.CLANGD_PATH;
const liveSuite = executable || process.env.REQUIRE_CLANGD ? describe : describe.skip;
const source =
  "int add(int left, int right) {return left+right;}\n" +
  "int caller() { /* 🌟 */ return add(1, 2); }\n" +
  "int main() {return caller();}\n";
const positionOf = (text, token, occurrence = 0) => {
  let index = -1;
  for (let count = 0; count <= occurrence; count += 1) index = text.indexOf(token, index + 1);
  if (index < 0) throw new Error(`Missing clangd fixture token: ${token}`);
  const prefix = text.slice(0, index).split("\n");
  return { line: prefix.length - 1, character: prefix.at(-1).length };
};
const applyFormatEdits = (editor, edits) => {
  const { Range } = require("lumine");
  const normalized = edits.map((edit) => ({ ...edit, range: Range.fromObject(edit.oldRange) }));
  editor.transact(() => {
    for (const edit of normalized.sort(
      (first, second) =>
        second.range.start.row - first.range.start.row ||
        second.range.start.column - first.range.start.column,
    ))
      editor.setTextInBufferRange(edit.range, edit.newText);
  });
};

liveSuite("ide-clangd through the real ide service", () => {
  let root, file, uri, editor, clientMain, service, registration, originalPaths, session;
  const changed = new Set();
  const scoped = new Set();
  const configure = (key, value, options) => {
    (options ? scoped : changed).add(key);
    lumine.config.set(`ide-clangd.${key}`, value, options);
  };
  const waitFor = async (check, label) => {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      try {
        const value = await check();
        if (value) return value;
      } catch (error) {
        if (![-32801, -32802].includes(error.code)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${label} timed out: ${JSON.stringify(service.getLog("ide-clangd"))}`);
  };
  const requestAt = (method, token, occurrence = 0, extra = {}) =>
    session.request(method, {
      textDocument: { uri },
      position: positionOf(editor.getText(), token, occurrence),
      ...extra,
    });

  beforeEach(
    async () => {
      if (!executable) throw new Error("The live client suite requires CLANGD_PATH.");
      root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "ide-clangd-client-"));
      file = path.join(root, "main.cpp");
      fs.writeFileSync(file, source);
      uri = pathToFileURL(file).href;
      originalPaths = lumine.project.getPaths();
      const clientPackage = await lumine.packages.activatePackage("ide");
      clientMain = clientPackage.mainModule;
      service = clientMain.provideIde();
      const clangPackage = await lumine.packages.activatePackage("ide-clangd");
      configure("serverPath", executable);
      configure("arguments", ["--background-index", "--log=error"]);

      // Own this service edge explicitly, while exercising the real package's
      // consumption hook. Remove any bootstrap edge before registering ours.
      const bootstrap = clientMain.manager.adapters.get("ide-clangd");
      if (bootstrap) await clientMain.manager.unregisterAdapter(bootstrap);
      registration = clangPackage.mainModule.consumeIde(service);

      await lumine.packages.activatePackage("language-c");
      lumine.project.setPaths([root]);
      editor = await lumine.workspace.open(file);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.cpp"));
      editor.setSoftTabs(true);
      editor.setTabLength(2);
      session = await waitFor(
        () => service.activeSessionForFeature(editor, "textDocument/hover", "hover"),
        "clangd session startup",
      );
      await waitFor(() => requestAt("textDocument/hover", "add", 1), "clangd parse");
    },
    { timeout: 90000 },
  );

  afterEach(
    async () => {
      for (const key of scoped)
        lumine.config.unset(`ide-clangd.${key}`, { scopeSelector: ".source.cpp" });
      for (const key of changed) lumine.config.unset(`ide-clangd.${key}`);
      scoped.clear();
      changed.clear();
      registration?.dispose();
      for (const current of service?.getSessions() || [])
        if (current.adapter.id === "ide-clangd") await service.stop(current);
      for (const item of lumine.workspace.getTextEditors())
        if (root && item.getPath()?.startsWith(root)) item.destroy();
      if (originalPaths) lumine.project.setPaths(originalPaths);
      await lumine.packages.deactivatePackage("ide-clangd");
      await lumine.packages.deactivatePackage("ide");
      if (root) {
        const prefix = path.join(fs.realpathSync.native(os.tmpdir()), "ide-clangd-client-");
        if (!root.startsWith(prefix)) throw new Error("Unexpected clangd fixture cleanup path.");
        await fs.promises.rm(root, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 200,
        });
      }
    },
    { timeout: 30000 },
  );

  it(
    "routes definitions and callers, formats the buffer and applies UTF-16 rename edits",
    { timeout: 90000 },
    async () => {
      assert.equal(session.adapter.id, "ide-clangd");
      assert.equal(editor.getGrammar().scopeName, "source.cpp");
      const callPosition = positionOf(source, "add", 1);
      const prefix = source.split("\n")[callPosition.line].slice(0, callPosition.character);
      assert.equal(callPosition.character, Array.from(prefix).length + 1);

      const definitions = await requestAt("textDocument/definition", "add", 1);
      assert.deepEqual(definitions[0].targetSelectionRange?.start || definitions[0].range.start, {
        line: 0,
        character: 4,
      });
      const references = await requestAt("textDocument/references", "add", 1, {
        context: { includeDeclaration: true },
      });
      assert.equal(references.length, 2);
      assert.equal(
        references.some(
          ({ range }) =>
            range.start.line === callPosition.line &&
            range.start.character === callPosition.character,
        ),
        true,
      );
      const items = await requestAt("textDocument/prepareCallHierarchy", "add", 1);
      const callers = await session.request("callHierarchy/incomingCalls", { item: items[0] });
      assert.equal(
        callers.some(({ from }) => from.name === "caller"),
        true,
      );

      const fileProvider = clientMain.provideCodeFormatFile();
      const saveProvider = clientMain.provideCodeFormatOnSave();
      const edits = await fileProvider.formatEntireFile(editor);
      const saveEdits = await saveProvider.formatOnSave(editor);
      assert.ok(edits.length > 0);
      assert.ok(saveEdits.length > 0);
      assert.equal(
        edits.every(({ oldRange, newText }) => oldRange && typeof newText === "string"),
        true,
      );
      applyFormatEdits(editor, edits);
      assert.ok(editor.getText().includes("left + right"));
      assert.ok(editor.getText().includes("🌟"));
      await waitFor(
        () => requestAt("textDocument/hover", "add", 1),
        "formatted-buffer synchronization",
      );

      const renamed = await requestAt("textDocument/rename", "add", 1, { newName: "sum" });
      const applied = await service.applyWorkspaceEdit(renamed, "Rename C++ function", session);
      if (!applied)
        throw new Error(
          `clangd rename was refused: ${lumine.notifications
            .getNotifications()
            .map((notification) => notification.getDetail())
            .join("; ")}`,
        );
      assert.ok(editor.getText().includes("int sum(int left, int right)"));
      assert.ok(editor.getText().includes("return sum(1, 2);"));
      assert.ok(!editor.getText().includes("add("));
      assert.ok(editor.getText().includes("🌟"));
      const hover = await waitFor(
        () => requestAt("textDocument/hover", "sum", 1),
        "renamed-buffer synchronization",
      );
      assert.ok(hover.contents.value.includes("int sum"));
    },
  );

  it(
    "honors scoped feature gates and releases routing and the native process on stop and unload",
    { timeout: 90000 },
    async () => {
      configure("features.hover", false);
      configure("features.format", false);
      assert.equal(
        await service.activeSessionForFeature(editor, "textDocument/hover", "hover"),
        null,
      );
      assert.equal(await clientMain.provideCodeFormatFile().formatEntireFile(editor), null);
      assert.equal(await clientMain.provideCodeFormatOnSave().formatOnSave(editor), null);

      configure("features.hover", true, { scopeSelector: ".source.cpp" });
      configure("features.format", true, { scopeSelector: ".source.cpp" });
      assert.equal(
        await service.activeSessionForFeature(editor, "textDocument/hover", "hover"),
        session,
      );
      const cEditor = lumine.workspace.buildTextEditor();
      try {
        cEditor.setGrammar(lumine.grammars.grammarForScopeName("source.c"));
        assert.equal(service.featureEnabled(session.adapter, "hover", cEditor), false);
        assert.equal(service.featureEnabled(session.adapter, "format", cEditor), false);
      } finally {
        cEditor.destroy();
      }
      assert.ok((await clientMain.provideCodeFormatFile().formatEntireFile(editor)).length > 0);
      assert.ok(
        (await requestAt("textDocument/hover", "add", 1)).contents.value.includes("int add"),
      );

      await service.stop(session);
      assert.equal(session.state, "stopped");
      assert.equal(session.processExited, true);
      assert.equal(service.getSessions().includes(session), false);
      registration.dispose();
      registration = null;
      await lumine.packages.deactivatePackage("ide-clangd");
      await lumine.packages.unloadPackage("ide-clangd");
      assert.equal(
        service.adaptersForEditor(editor).some(({ id }) => id === "ide-clangd"),
        false,
      );
      assert.equal(
        await service.activeSessionForFeature(editor, "textDocument/hover", "hover"),
        null,
      );
    },
  );
});
