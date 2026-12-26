const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { resolver, serverContext, installContext } = require("../../spec/helpers/server-resolver");
const fs = require("fs");
const os = require("os");
const path = require("path");

describe("ide-clangd adapter", () => {
  let main, adapter, registration;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-clangd")).mainModule;
    registration = { dispose: mock.fn() };
    main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return registration;
      },
      reportMissingServer() {},
    });
  });
  afterEach(async () => {
    registration.dispose();
    await lumine.packages.deactivatePackage("ide-clangd");
  });

  it("registers all four supported grammars and releases its service edge", () => {
    assert.deepEqual(adapter.grammarScopes, [
      "source.c",
      "source.cpp",
      "source.objc",
      "source.objcpp",
    ]);
    assert.equal(adapter.languageIdForScope("source.cpp"), "cpp");
    assert.equal(adapter.languageIdForScope("source.objcpp"), "objective-cpp");
    assert.equal(main.consumeIde({ registerAdapter: () => registration }), registration);
  });

  it("passes compiler flags and resolves the compilation database against the project", async () => {
    lumine.config.set("ide-clangd.serverPath", process.execPath);
    lumine.config.set("ide-clangd.arguments", ["--background-index", "--log=error"]);
    lumine.config.set("ide-clangd.compileCommandsPath", "build debug");
    lumine.config.set("ide-clangd.fallbackFlags", ["-std=c++20", "-Iinclude"]);
    const launch = await adapter.resolveServer(serverContext({ rootPath: specDirectory }));
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.cwd, specDirectory);
    assert.deepEqual(launch.args, [
      "--background-index",
      "--log=error",
      `--compile-commands-dir=${path.join(specDirectory, "build debug")}`,
    ]);
    assert.deepEqual(adapter.getInitializationOptions().fallbackFlags, ["-std=c++20", "-Iinclude"]);
  });

  it("does not mutate the configured argument list", async () => {
    lumine.config.set("ide-clangd.serverPath", process.execPath);
    lumine.config.set("ide-clangd.compileCommandsPath", "build");
    await adapter.resolveServer(serverContext({ rootPath: specDirectory }));
    await adapter.resolveServer(serverContext({ rootPath: specDirectory }));
    assert.deepEqual(lumine.config.get("ide-clangd.arguments"), [
      "--background-index",
      "--clang-tidy",
    ]);
  });

  it("reports a missing server through the hub", async (t) => {
    t.mock.method(resolver, "select", async () => null);
    const reportMissingServer = mock.fn();
    main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return registration;
      },
      reportMissingServer,
    });
    assert.equal(await adapter.resolveServer(serverContext({ rootPath: specDirectory })), null);
    const [id, options] = reportMissingServer.mock.calls.at(-1).arguments;
    assert.equal(id, "ide-clangd");
    assert.equal(typeof options.description, "string");
  });

  it("selects only the official x64 archives", () => {
    const server = require("../../lib/server");
    for (const [platform, system] of [
      ["win32", "windows"],
      ["linux", "linux"],
      ["darwin", "mac"],
    ]) {
      assert.equal(
        server.assetFor({ platform, arch: "x64", version: "23.1.0" }),
        `clangd-${system}-23.1.0.zip`,
      );
      assert.equal(server.assetFor({ platform, arch: "arm64", version: "23.1.0" }), null);
    }
    assert.equal(server.assetFor({ platform: "freebsd", arch: "x64", version: "23.1.0" }), null);
  });

  for (const platform of ["win32", "linux", "darwin"]) {
    it(`installs the verified ${platform}/x64 archive with its builtin-header directory`, async () => {
      const server = require("../../lib/server");
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ide-clangd-install-"));
      try {
        const binary = path.join(
          root,
          "clangd_23.1.0",
          "bin",
          platform === "win32" ? "clangd.exe" : "clangd",
        );
        const header = path.join(
          root,
          "clangd_23.1.0",
          "lib",
          "clang",
          "23",
          "include",
          "stddef.h",
        );
        const asset = {
          name: server.assetFor({ platform, arch: "x64", version: "23.1.0" }),
          url: "https://example.test/clangd.zip",
          digest: "sha256:abc",
        };
        const api = {
          setServerInstallationStatus: mock.fn(),
          latestGithubRelease: async () => ({ version: "23.1.0", assets: [asset] }),
          downloadFile: mock.fn(async () => {
            fs.mkdirSync(path.dirname(binary), { recursive: true });
            fs.writeFileSync(binary, "binary");
            fs.mkdirSync(path.dirname(header), { recursive: true });
            fs.writeFileSync(header, "header");
          }),
          makeFileExecutable: mock.fn(async () => {}),
        };
        const result = await server.installServer(
          installContext({
            storagePath: root,
            api,
            platform,
            arch: "x64",
          }),
        );
        assert.equal(result.binary, path.relative(root, binary));
        assert.equal(fs.existsSync(header), true);
        assert.ok(
          api.downloadFile.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [
              asset.url,
              root,
              {
                type: "zip",
                digest: asset.digest,
              },
            ]),
          ),
        );
        assert.ok(
          api.makeFileExecutable.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [binary]),
          ),
        );
      } finally {
        if (root.startsWith(path.join(os.tmpdir(), "ide-clangd-install-")))
          fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("refuses an unsupported architecture before downloading", async () => {
    const server = require("../../lib/server");
    const api = {
      setServerInstallationStatus() {},
      latestGithubRelease: async () => ({
        version: "23.1.0",
        assets: [{ name: "clangd-mac-23.1.0.zip", digest: "sha256:abc" }],
      }),
      downloadFile: mock.fn(),
    };
    await assert.rejects(
      server.installServer(
        installContext({ storagePath: specDirectory, api, platform: "darwin", arch: "arm64" }),
      ),
      { message: /No clangd release is available for darwin\/arm64/ },
    );
    assert.equal(api.downloadFile.mock.callCount(), 0);
  });

  it("refuses a release without a checksum before downloading", async () => {
    const server = require("../../lib/server");
    const api = {
      setServerInstallationStatus() {},
      latestGithubRelease: async () => ({
        version: "23.1.0",
        assets: [
          {
            name: server.assetFor({
              platform: "linux",
              arch: "x64",
              version: "23.1.0",
            }),
            url: "https://example.test/clangd.zip",
          },
        ],
      }),
      downloadFile: mock.fn(),
    };
    await assert.rejects(
      server.installServer(
        installContext({ storagePath: specDirectory, api, platform: "linux", arch: "x64" }),
      ),
      { message: /checksum/ },
    );
    assert.equal(api.downloadFile.mock.callCount(), 0);
  });

  it("exposes every verified feature without unsupported code lenses", () => {
    const manifest = require("../../package.json");
    assert.equal(manifest.configSchema.features.properties.codeLens, undefined);
    assert.notEqual(manifest.configSchema.features.properties.typeHierarchy, undefined);
    assert.equal(main.provideBackgroundTips().packageName, manifest.name);
  });
});
