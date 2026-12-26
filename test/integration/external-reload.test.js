const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const { TextBuffer } = require("lumine");

const SIGNATURE_HELP = {
  signatures: [{ label: "add(value)", parameters: [{ label: "value" }] }],
  activeSignature: 0,
  activeParameter: 0,
};

async function microtasks() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe("Signature help across external reloads", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, source, lease;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("documentation-view");
    main = (await lumine.packages.activatePackage("hover")).mainModule;
    source = {
      text: "add",
      getPath: () => null,
      existsSync: () => true,
      createReadStream() {
        return Readable.from([this.text]);
      },
      onDidChange() {
        return { dispose() {} };
      },
    };
    const buffer = await TextBuffer.load(source);
    editor = lumine.workspace.buildTextEditor({ buffer });
    lumine.workspace.getActivePane().addItem(editor);
    editor.setCursorBufferPosition([0, 3]);
    lumine.views.getView(editor).focus();
    await microtasks();
  });

  afterEach(async () => {
    lease?.dispose();
    editor?.destroy();
    await lumine.packages.deactivatePackage("hover");
    await lumine.packages.deactivatePackage("documentation-view");
    editor = source = lease = main = null;
  });

  function provideSignature(getSignature) {
    const provider = {
      packageName: "reload-signature",
      grammarScopes: [editor.getGrammar().scopeName],
      triggerCharacters: new Set(["("]),
      retriggerCharacters: new Set([","]),
      getSignature: getSignature ?? mock.fn(async () => SIGNATURE_HELP),
    };
    lease = main.consumeHoverSignature(provider);
    return provider;
  }

  function overlays() {
    return editor
      .getOverlayDecorations()
      .filter((decoration) => decoration.getProperties().class === "hover-overlay");
  }

  it("ignores a reloaded trigger while allowing the next typed trigger", async () => {
    const provider = provideSignature();
    source.text = "add(";
    await editor.getBuffer().load({ internal: true });
    await microtasks();

    assert.equal(provider.getSignature.mock.callCount(), 0);
    assert.equal(overlays().length, 0);
    assert.equal(editor.getFileState(), "unmodified");

    editor.insertText("(");
    await microtasks();
    assert.equal(provider.getSignature.mock.callCount(), 1);
    assert.deepEqual(provider.getSignature.mock.calls.at(-1).arguments[2], {
      triggerKind: 2,
      triggerCharacter: "(",
      isRetrigger: false,
    });
    assert.equal(overlays().length, 1);
  });

  it("retires a pending signature request when the source reloads", async (t) => {
    let finish;
    const getSignature = t.mock.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    provideSignature(getSignature);
    lumine.commands.dispatch(lumine.views.getView(editor), "hover:toggle-signature-help");
    await microtasks();
    assert.equal(getSignature.mock.callCount(), 1);

    source.text = "add(";
    await editor.getBuffer().load({ internal: true });
    finish(SIGNATURE_HELP);
    await microtasks();

    assert.equal(getSignature.mock.callCount(), 1);
    assert.equal(overlays().length, 0);
    assert.equal(main.overlayManager.requestController, null);
  });

  it("dismisses visible signature help when the source reloads", async () => {
    const provider = provideSignature();
    lumine.commands.dispatch(lumine.views.getView(editor), "hover:toggle-signature-help");
    await microtasks();
    assert.equal(overlays().length, 1);

    source.text = "add(";
    await editor.getBuffer().load({ internal: true });
    await microtasks();

    assert.equal(provider.getSignature.mock.callCount(), 1);
    assert.equal(overlays().length, 0);
  });

  it("retires a pending signature when a forced reload has no text difference", async (t) => {
    let finish;
    const getSignature = t.mock.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    provideSignature(getSignature);
    lumine.commands.dispatch(lumine.views.getView(editor), "hover:toggle-signature-help");
    await microtasks();
    assert.equal(getSignature.mock.callCount(), 1);

    await editor.getBuffer().load({ internal: true, discardChanges: true });
    finish(SIGNATURE_HELP);
    await microtasks();

    assert.equal(getSignature.mock.callCount(), 1);
    assert.equal(overlays().length, 0);
    assert.equal(main.overlayManager.requestController, null);
  });

  it("dismisses visible signature help on a forced reload without text changes", async () => {
    const provider = provideSignature();
    lumine.commands.dispatch(lumine.views.getView(editor), "hover:toggle-signature-help");
    await microtasks();
    assert.equal(overlays().length, 1);

    await editor.getBuffer().load({ internal: true, discardChanges: true });
    await microtasks();

    assert.equal(provider.getSignature.mock.callCount(), 1);
    assert.equal(overlays().length, 0);
  });
});
