const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Point, Range } = require("lumine");
const {
  frames,
  overlayDecorations,
  overlayItem,
  microtasks,
  openHover,
} = require("./hover-fixture");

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
  it("keeps the mounted documentation when only the active parameter changes", async (t) => {
    const signature = {
      label: "add(first, second)",
      parameters: [{ label: "first" }, { label: [11, 17] }],
      documentation: { kind: "markdown", value: "**Example**\n\n".repeat(30) },
    };
    addSignatureProvider({ getSignature: () => ({ signatures: [signature] }) });
    editor.setCursorBufferPosition([0, 3]);
    editor.insertText("(");
    await microtasks();
    await frames(3);
    const item = overlayItem(editor);
    const view = item.querySelector(".hover-overlay-view");
    const markdown = item.querySelector("strong");
    assert.ok(markdown);
    assert.equal(item.querySelector(".hover-active-parameter").textContent, "first");
    view.scrollTop = 55;
    assert.ok(view.scrollTop > 0);
    const offset = view.scrollTop;
    const render = t.mock.method(lumine.tools.markdown, "render");
    signature.activeParameter = 1;
    editor.insertText("1,");
    await microtasks();
    await frames();
    assert.ok(overlayItem(editor) === item && item.isConnected, "Keep the signature panel mounted");
    assert.ok(item.querySelector("strong") === markdown, "Keep the rendered Markdown");
    assert.equal(render.mock.callCount(), 0);
    assert.equal(view.scrollTop, offset);
    assert.equal(item.querySelector(".hover-active-parameter").textContent, "second");
    assert.ok(
      overlayDecorations(editor)[0]
        .getMarker()
        .getBufferRange()
        .isEqual([
          [0, 6],
          [0, 6],
        ]),
    );
    signature.documentation.value = "**New**";
    editor.insertText("2,");
    await microtasks();
    assert.equal(overlayItem(editor).querySelector("strong").textContent, "New");
    signature.documentation.kind = "plaintext";
    editor.insertText("3,");
    await microtasks();
    assert.equal(overlayItem(editor).querySelector("p").textContent, "**New**");
  });

  it("selects the first highest priority provider and follows live scope changes", async () => {
    const first = addSignatureProvider();
    const second = addSignatureProvider();
    const preferred = addSignatureProvider();
    const scopes = new Set();
    preferred.priority = 2;
    Object.defineProperty(preferred, "grammarScopes", { get: () => scopes });
    editor.insertText("(");
    await microtasks();
    assert.equal(first.getSignature.mock.callCount(), 1);
    assert.equal(second.getSignature.mock.callCount(), 0);
    assert.equal(preferred.getSignature.mock.callCount(), 0);
    scopes.add(editor.getGrammar().scopeName);
    editor.insertText("(");
    await microtasks();
    assert.equal(first.getSignature.mock.callCount(), 1);
    assert.equal(preferred.getSignature.mock.callCount(), 1);
  });

  it("retires a pending signature when the cursor moves before the answer", async () => {
    const reply = Promise.withResolvers();
    addSignatureProvider({ getSignature: () => reply.promise });
    const pending = mainModule.overlayManager.toggleSignatureHelp(editor);
    editor.setCursorBufferPosition([1, 2]);
    reply.resolve({ signatures: [{ label: "old()" }] });
    await pending;
    assert.equal(overlayItem(editor), null);
  });

  it("typesets Markdown summaries and preserves plain parameters, code and literal signature labels", async () => {
    lumine.config.set("hover.includeSignatureDocumentation", true);
    addSignatureProvider({
      getSignature: () => ({
        signatures: [
          {
            label: "square($x$)",
            parameters: [
              { label: "$x$", documentation: { kind: "plaintext", value: "$x$ is **literal**" } },
            ],
            documentation: { kind: "markdown", value: "Extra `$x$` and $x^2$. <b>raw</b>" },
          },
        ],
        activeParameter: 0,
      }),
    });
    await mainModule.overlayManager.toggleSignatureHelp(editor);
    const item = overlayDecorations(editor)[0].getProperties().item;
    assert.equal(item.querySelector(".hover-signature").textContent, "square($x$)");
    assert.equal(item.querySelector(".hover-active-parameter").textContent, "$x$");
    assert.equal(item.querySelector("p").textContent, "$x$ is **literal**");
    assert.ok(item.querySelector("hr"));
    assert.equal(item.querySelector("p code").textContent, "$x$");
    assert.equal(item.querySelectorAll(".lumine-math").length, 1);
    assert.ok(item.querySelector(".lumine-math-inline svg path"));
    assert.ok(item.textContent.includes("<b>raw</b>"));
    assert.equal(item.querySelector("b, [data-mjx-error]"), null);
  });

  it("cancels a superseded signature conversion and ignores a late result", async (t) => {
    const pending = Promise.withResolvers();
    const render = t.mock.method(lumine.tools.markdown, "renderAsync", () => pending.promise);
    const highlight = t.mock.method(lumine.tools.markdown, "applySyntaxHighlighting");
    let documentation = { kind: "markdown", value: "$x^2$" };
    addSignatureProvider({
      getSignature: () => ({ signatures: [{ label: "square(x)", documentation }] }),
    });
    const manager = mainModule.overlayManager;
    const first = manager.toggleSignatureHelp(editor);
    await microtasks();
    assert.equal(render.mock.callCount(), 1);
    const { signal } = render.mock.calls[0].arguments[1];
    assert.equal(signal.aborted, false);
    documentation = { kind: "markdown", value: "New **answer**" };
    await manager.toggleSignatureHelp(editor);
    assert.equal(signal.aborted, true);
    pending.resolve("<pre><code>obsolete</code></pre>");
    await first;
    assert.equal(highlight.mock.callCount(), 0);
    assert.equal(render.mock.callCount(), 1);
    const item = overlayDecorations(editor)[0].getProperties().item;
    assert.equal(item.querySelector("strong").textContent, "answer");
    assert.ok(!item.textContent.includes("obsolete"));
  });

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
