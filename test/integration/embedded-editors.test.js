const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Disposable } = require("lumine");
const { overlayDecorations, overlayItem, microtasks, openHover } = require("./hover-fixture");

let editor,
  disposables,
  showDelay,
  mainModule,
  timers,
  addHoverProvider,
  addSignatureProvider,
  addRegisteredEditor,
  pixelFor,
  movePointerTo,
  dispose;
beforeEach(async (t) => {
  ({
    editor,
    disposables,
    showDelay,
    mainModule,
    timers,
    addHoverProvider,
    addSignatureProvider,
    addRegisteredEditor,
    pixelFor,
    movePointerTo,
    dispose,
  } = await openHover(t));
});
afterEach(() => dispose?.());

describe("registered embedded editors", () => {
  it("drops a pending command at the previous cursor in an unfocused fragment", async () => {
    const fragment = addRegisteredEditor();
    assert.ok(
      mainModule.overlayManager.editor !== fragment.editor,
      "Keep the workspace editor focused",
    );
    const reply = Promise.withResolvers();
    addSignatureProvider({ getSignature: () => reply.promise });
    const pending = mainModule.provideHover().toggleSignatureHelp(fragment.editor);
    fragment.editor.setCursorBufferPosition([0, 2]);
    reply.resolve({ signatures: [{ label: "obsolete()" }] });
    await pending;
    assert.equal(overlayItem(fragment.editor), null);
  });

  it("moves signature help from another editor to the fragment supplied by the service", async () => {
    const fragment = addRegisteredEditor();
    const provider = addSignatureProvider();
    const service = mainModule.provideHover();

    await service.toggleSignatureHelp(editor);
    assert.notEqual(overlayItem(editor), null);
    await service.toggleSignatureHelp(fragment.editor);

    assert.equal(provider.getSignature.mock.calls.at(-1).arguments[0], fragment.editor);
    assert.equal(overlayItem(editor), null);
    assert.notEqual(overlayItem(fragment.editor), null);
  });

  it("shows pointer and command hover in a fragment editor outside a workspace pane", async (t) => {
    timers.enable({ apis: ["setTimeout"] });
    const fragment = addRegisteredEditor();
    const response = {
      range: [
        [0, 0],
        [0, 3],
      ],
      contents: { kind: "markdown", value: "fragment docs" },
    };
    const hover = t.mock.fn(async () => response);
    addHoverProvider(hover, fragment.editor);

    movePointerTo(pixelFor([0, 1], fragment.editor), fragment.editor);
    timers.tick(showDelay);
    await microtasks();

    assert.ok(hover.mock.callCount() > 0);
    assert.equal(hover.mock.calls.at(-1).arguments[0], fragment.editor);
    assert.ok(overlayItem(fragment.editor).textContent.includes("fragment docs"));

    lumine.commands.dispatch(fragment.view, "hover:dismiss");
    fragment.editor.setCursorBufferPosition([0, 1]);
    lumine.commands.dispatch(fragment.view, "hover:toggle");
    await microtasks();

    assert.equal(hover.mock.callCount(), 2);
    assert.equal(overlayDecorations(fragment.editor).length, 1);
  });

  it("shows signature help while typing in a registered fragment", async () => {
    const fragment = addRegisteredEditor("fragment", "add");
    const provider = addSignatureProvider({ targetEditor: fragment.editor });
    fragment.view.focus();
    fragment.editor.setCursorBufferPosition([0, 3]);
    await microtasks();

    fragment.editor.insertText("(");
    await microtasks();

    assert.ok(provider.getSignature.mock.callCount() > 0);
    assert.equal(provider.getSignature.mock.calls.at(-1).arguments[0], fragment.editor);
    assert.equal(
      overlayItem(fragment.editor).querySelector(".hover-signature").textContent,
      "add(a: number, b: number): number",
    );
  });

  it("stops watching a fragment when it is unregistered or destroyed", async () => {
    const unregistered = addRegisteredEditor();
    addHoverProvider(
      async () => ({ contents: { kind: "plaintext", value: "registered docs" } }),
      unregistered.editor,
    );
    assert.equal(mainModule.overlayManager.editorWatches.has(unregistered.editor), true);
    lumine.commands.dispatch(unregistered.view, "hover:toggle");
    await microtasks();
    assert.equal(overlayDecorations(unregistered.editor).length, 1);

    unregistered.registration.dispose();
    assert.equal(mainModule.overlayManager.editorWatches.has(unregistered.editor), false);
    assert.equal(overlayDecorations(unregistered.editor).length, 0);

    const destroyed = addRegisteredEditor();
    assert.equal(mainModule.overlayManager.editorWatches.has(destroyed.editor), true);

    destroyed.editor.destroy();
    assert.equal(mainModule.overlayManager.editorWatches.has(destroyed.editor), false);
  });

  it("ignores an unregistered hidden editor without building its view", (t) => {
    const hidden = lumine.workspace.buildTextEditor({ mini: false });
    const getView = t.mock.method(lumine.views, "getView");
    disposables.add(
      new Disposable(() => {
        if (!hidden.isDestroyed()) hidden.destroy();
      }),
    );

    assert.equal(mainModule.overlayManager.editorWatches.has(hidden), false);
    assert.ok(!getView.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [hidden])));
  });

  it("watches a registered viewer as a normal surface", () => {
    const viewer = addRegisteredEditor("viewer");

    assert.equal(mainModule.overlayManager.editorWatches.has(viewer.editor), true);
  });
});
