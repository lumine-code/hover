const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// Guards for the pulsar-hover -> hover rebrand and the TypeScript/Rollup/Less
// -> plain CommonJS/CSS modernization. The command prefix, config namespace,
// and package name all move to `hover`; markdown rendering moves to the
// built-in `lumine.tools.markdown` API, and the legacy atom-ide back-compat
// services are dropped.
describe("hover package assets", () => {
  it("ships the keymap as JSON, not CSON", () => {
    assert.equal(exists("keymaps/main.json"), true);
    assert.equal(exists("keymaps/hover.cson"), false);
    assert.equal(exists("keymaps/pulsar-hover.cson"), false);
    assert.equal(exists("keymaps/pulsar-hover.json"), false);
  });

  it("uses the hover: command prefix and escape dismissal in the keymap", () => {
    const keymap = lumine.keymaps.readKeymap(path.join(root, "keymaps/main.json"));
    assert.equal(keymap["lumine-workspace"]["cmdorctrl-k shift-h"], "hover:toggle-trace");
    assert.equal(keymap["lumine-text-editor"]["cmdorctrl-k h"], "hover:toggle");
    assert.equal(keymap["lumine-text-editor"]["cmdorctrl-k j"], "hover:toggle-signature-help");
    assert.equal(keymap["lumine-text-editor.hover-active"]["escape"], "hover:dismiss");
    assert.ok(!read("keymaps/main.json").includes("pulsar-hover:"));
  });

  it("ships a CSS stylesheet built on custom properties, not Less", () => {
    assert.equal(exists("styles/main.css"), true);
    assert.equal(exists("styles/hover.less"), false);
    assert.equal(exists("styles/pulsar-hover.less"), false);
    const css = read("styles/main.css");
    assert.ok(css.includes(".hover-overlay-view-container"));
    assert.ok(css.includes(".hover-active-parameter"));
    assert.ok(css.includes("var(--"));
    assert.ok(!css.includes("pulsar"));
    assert.ok(!css.includes("@import"));
    assert.doesNotMatch(css, /\bfade\(|\bcontrast\(|\blighten\(|\bdarken\(|@[a-z-]+:/);
  });

  it("is named `hover`, has no runtime dependencies, and drops the build step", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "hover");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/hover");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/hover/issues");
    assert.equal(pkg.main, "./lib/main");
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies.typescript, undefined);
    assert.equal(pkg.devDependencies.rollup, undefined);
    assert.equal(pkg.devDependencies.marked, undefined);
    assert.equal(pkg.devDependencies.dompurify, undefined);
    assert.equal(exists("tsconfig.json"), false);
    assert.equal(exists("rollup.config.mjs"), false);
    assert.equal(exists("src"), false);
  });

  it("consumes shared context help and signature and provides no legacy services", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.consumedServices["hover.provider"], undefined);
    assert.equal(
      pkg.consumedServices["context-help.registry"].versions["^1.0.0"],
      "consumeContextHelp",
    );
    assert.equal(
      pkg.consumedServices["context-help.panel"].versions["^1.0.0"],
      "consumeContextHelpPanel",
    );
    assert.equal(
      pkg.consumedServices["hover.signature-provider"].versions["^1.0.0"],
      "consumeHoverSignature",
    );
    assert.equal(pkg.consumedServices["status-bar"].versions["^2.0.0"], "consumeStatusBar");
    assert.equal(
      pkg.providedServices["background-tips.provider"].versions["1.0.0"],
      "provideBackgroundTips",
    );
  });

  it("defines the config schema under the hover namespace without order keys", () => {
    const pkg = JSON.parse(read("package.json"));
    const schema = pkg.configSchema;
    assert.deepEqual(Object.keys(schema).sort(), [
      "hideDelay",
      "includeSignatureDocumentation",
      "showDelay",
      "showOnCursorMove",
      "showSignatureWhileTyping",
      "statusBar",
      "trace",
    ]);
    assert.equal(schema.trace.type, "boolean");
    assert.equal(schema.trace.default, true);
    assert.equal(schema.statusBar.type, "boolean");
    assert.equal(schema.statusBar.default, false);
    for (const entry of Object.values(schema)) {
      assert.equal(entry.order, undefined);
      assert.notEqual(entry.title, undefined);
      assert.notEqual(entry.description, undefined);
      assert.notEqual(entry.type, undefined);
      // `default` must be the last key of every entry.
      const keys = Object.keys(entry);
      assert.equal(keys[keys.length - 1], "default");
    }
  });

  it("keeps the README description in sync with package.json", () => {
    const pkg = JSON.parse(read("package.json"));
    const lines = read("README.md").split(/\r?\n/);
    assert.equal(lines[0], "# hover");
    const sentence = lines.find((line, index) => index > 0 && line.trim().length > 0);
    assert.equal(sentence, pkg.description);
  });

  it("has no leftover pulsar / atom-ide / marked / dompurify references in lib", () => {
    const libDir = path.join(root, "lib");
    for (const file of fs.readdirSync(libDir)) {
      if (!file.endsWith(".js")) continue;
      const src = fs.readFileSync(path.join(libDir, file), "utf8");
      assert.ok(!src.toLowerCase().includes("pulsar"));
      assert.ok(!src.includes("atom-ide"));
      assert.ok(!src.includes('require("marked")'));
      assert.ok(!src.includes('require("dompurify")'));
      assert.ok(!src.includes("datatip"));
    }
  });
});
