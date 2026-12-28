const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Point, Range } = require("lumine");
const { overlayDecorations, microtasks, openHover } = require("./hover-fixture");

let editor, editorView, mainModule, addSignatureProvider, dispose;
beforeEach(async (t) => {
  ({ editor, editorView, mainModule, addSignatureProvider, dispose } = await openHover(t, {
    contextHelp: false,
  }));
});
afterEach(() => dispose?.());

it("reads only the signature trigger character from a source-backed bulk change", async (t) => {
  const provider = addSignatureProvider();
  const manager = mainModule.overlayManager;
  const show = t.mock.method(manager, "showSignatureHelp", async () => {});
  editor.setCursorBufferPosition([0, 1]);
  const read = t.mock.fn(() => "(");
  await manager.checkSignatureTrigger(
    {
      changes: [
        {
          oldRange: new Range([0, 0], [0, 0]),
          newRange: new Range([0, 0], [0, 512 * 1024 * 1024]),
          oldTextSource: { length: 0 },
          newTextSource: { length: 512 * 1024 * 1024, slice: read },
          get oldText() {
            throw new Error("full removed text");
          },
          get newText() {
            throw new Error("full inserted text");
          },
        },
      ],
    },
    editor,
  );
  assert.deepEqual(globalThis.callArgs(read), [[0, 1]]);
  globalThis.assertCalledWith(show, provider, editor, new Point(0, 1), {
    triggerKind: 2,
    triggerCharacter: "(",
    isRetrigger: false,
  });
});
describe("signature help", () => {
  it("does not treat selecting a closing character as typing through a pair", async (t) => {
    editor.setText("add()");
    editor.setCursorBufferPosition([0, 4]);
    await microtasks();
    const provider = addSignatureProvider({ triggerCharacters: () => new Set([")"]) });
    const check = t.mock.method(mainModule.overlayManager, "checkSignatureTrigger");
    editor.setSelectedBufferRange([
      [0, 4],
      [0, 5],
    ]);
    await microtasks();
    assert.equal(check.mock.callCount(), 0);
    assert.equal(provider.getSignature.mock.callCount(), 0);
  });

  it("reads a skipped closing character once and reuses it as a signature trigger", async (t) => {
    editor.setText("add()");
    editor.setCursorBufferPosition([0, 5]);
    await microtasks();
    const provider = addSignatureProvider({ triggerCharacters: () => new Set([")"]) });
    const read = t.mock.method(editor, "getTextInBufferRange");
    const snapshot = t.mock.method(editor.getBuffer(), "getTextSnapshot");

    mainModule.overlayManager.checkSignatureCursorMove({
      cursor: editor.getLastCursor(),
      oldBufferPosition: new Point(0, 4),
      newBufferPosition: new Point(0, 5),
    });

    assert.deepEqual(globalThis.callArgs(read), [[new Range([0, 4], [0, 5])]]);
    assert.equal(snapshot.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(provider.getSignature), [
      [
        editor,
        new Point(0, 5),
        {
          triggerKind: 2,
          triggerCharacter: ")",
          isRetrigger: false,
        },
      ],
    ]);
    await microtasks();
  });

  it("shows the active signature when a trigger character is typed", async () => {
    const provider = addSignatureProvider();
    editor.setText("add");
    editor.setCursorBufferPosition([0, 3]);
    await microtasks();

    editor.insertText("(");
    await microtasks();

    assert.ok(provider.getSignature.mock.callCount() > 0);
    const [signatureEditor, point, context] = provider.getSignature.mock.calls.at(-1).arguments;
    assert.equal(signatureEditor, editor);
    assert.equal(point.isEqual([0, 4]), true);
    assert.deepEqual(context, { triggerKind: 2, triggerCharacter: "(", isRetrigger: false });

    const decorations = overlayDecorations(editor);
    assert.equal(decorations.length, 1);
    const item = decorations[0].getProperties().item;
    const signature = item.querySelector(".hover-signature");
    assert.equal(signature.textContent, "add(a: number, b: number): number");
    assert.equal(item.querySelector(".hover-active-parameter").textContent, "a: number");
    // The active parameter's documentation is rendered as markdown.
    const documentation = signature.nextElementSibling;
    assert.ok(documentation.classList.contains("hover-after-pre"));
    assert.equal(documentation.querySelector("strong").textContent, "first");
    // The signature documentation is excluded by default.
    assert.ok(!item.textContent.includes("Adds two numbers."));
  });

  it("keeps an open overlay updating on retrigger characters", async () => {
    const provider = addSignatureProvider();
    editor.setText("add");
    editor.setCursorBufferPosition([0, 3]);
    editor.insertText("(");
    await microtasks();
    assert.equal(provider.getSignature.mock.callCount(), 1);

    editor.insertText("1,");
    await microtasks();
    assert.equal(provider.getSignature.mock.callCount(), 2);
    assert.deepEqual(provider.getSignature.mock.calls.at(-1).arguments[2], {
      triggerKind: 2,
      triggerCharacter: ",",
      isRetrigger: true,
    });
    assert.equal(overlayDecorations(editor).length, 1);

    // A retrigger character with no open overlay does not query the provider.
    lumine.commands.dispatch(editorView, "hover:dismiss");
    editor.insertText(",");
    await microtasks();
    assert.equal(provider.getSignature.mock.callCount(), 2);
    assert.equal(overlayDecorations(editor).length, 0);
  });

  it("re-reads the trigger character getters on every keystroke", async (t) => {
    const triggerCharacters = t.mock.fn(() => new Set(["("]));
    addSignatureProvider({ triggerCharacters });
    editor.setText("add");
    editor.setCursorBufferPosition([0, 3]);
    await microtasks();

    editor.insertText("x");
    await microtasks();
    const readsAfterFirstKeystroke = triggerCharacters.mock.callCount();
    assert.ok(readsAfterFirstKeystroke > 0);

    editor.insertText("(");
    await microtasks();
    assert.ok(triggerCharacters.mock.callCount() > readsAfterFirstKeystroke);
    assert.equal(overlayDecorations(editor).length, 1);
  });

  it("dismisses the overlay on escape and when the cursor leaves the row", async () => {
    addSignatureProvider();
    // A second row so the cursor can actually leave the signature's row.
    editor.setText("add\nnext");
    editor.setCursorBufferPosition([0, 3]);
    editor.insertText("(");
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);

    lumine.commands.dispatch(editorView, "hover:dismiss");
    assert.equal(overlayDecorations(editor).length, 0);

    editor.insertText("1");
    await microtasks();
    lumine.commands.dispatch(editorView, "hover:toggle-signature-help");
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);

    editor.setCursorBufferPosition([1, 0]);
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 0);
  });

  it("does not trigger while typing when the setting is disabled, but the command still works", async () => {
    lumine.config.set("hover.showSignatureWhileTyping", false);
    const provider = addSignatureProvider();
    editor.setText("add");
    editor.setCursorBufferPosition([0, 3]);
    editor.insertText("(");
    await microtasks();
    assert.equal(provider.getSignature.mock.callCount(), 0);
    assert.equal(overlayDecorations(editor).length, 0);

    lumine.commands.dispatch(editorView, "hover:toggle-signature-help");
    await microtasks();
    assert.ok(provider.getSignature.mock.callCount() > 0);
    assert.deepEqual(provider.getSignature.mock.calls.at(-1).arguments[2], {
      triggerKind: 1,
      isRetrigger: false,
    });
    assert.equal(overlayDecorations(editor).length, 1);
  });
});
