const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Point } = require("lumine");
const {
  overlayDecorations,
  overlayItem,
  SIGNATURE_HELP,
  frames,
  microtasks,
  openHover,
} = require("./hover-fixture");

let editor, editorView, disposables, mainModule, addHoverProvider, addSignatureProvider, dispose;
beforeEach(async (t) => {
  ({
    editor,
    editorView,
    disposables,
    mainModule,
    addHoverProvider,
    addSignatureProvider,
    dispose,
  } = await openHover(t));
});
afterEach(() => dispose?.());

it("clears signatures for None and stops both signature and hover provider requests", async (t) => {
  const signature = addSignatureProvider();
  const help = t.mock.fn(() => null);
  addHoverProvider(help);
  const manager = mainModule.overlayManager;
  await manager.showSignatureHelp(signature, editor, [0, 0], {});
  assert.equal(overlayDecorations(editor).length, 1);
  editor.setGrammar(lumine.grammars.nullGrammar);
  assert.equal(overlayDecorations(editor).length, 0);
  signature.getSignature.mock.resetCalls();
  await manager.showSignatureHelp(signature, editor, [0, 0], {});
  await manager.showHoverOverlay(editor, [0, 0]);
  assert.equal(signature.getSignature.mock.callCount(), 0);
  assert.equal(help.mock.callCount(), 0);
});
describe("shared context help lifecycle", () => {
  for (const dismiss of [false, true]) {
    it(`keeps the previous answer intact until ${dismiss ? "early dismissal" : "the replacement render"}`, async () => {
      const released = [];
      addHoverProvider((_editor, position) => ({
        contents: {
          render() {
            const element = document.createElement("div");
            element.textContent = "answer " + position.column;
            return { element, dispose: () => released.push(position.column) };
          },
        },
      }));
      const manager = mainModule.overlayManager;
      editorView.setUpdatedSynchronously(false);
      await manager.showHoverOverlay(editor, new Point(0, 0));
      await frames();
      const first = overlayItem(editor);
      assert.ok(first.isConnected);
      await manager.showHoverOverlay(editor, new Point(0, 1));
      assert.ok(
        first.isConnected && first.inert && first.textContent.includes("answer 0"),
        "Keep the displayed answer through measurement",
      );
      const middle = overlayItem(editor);
      await manager.showHoverOverlay(editor, new Point(0, 2));
      // Measuring the next column can flush the intermediate decoration.
      // Exactly one intact answer must bridge the gap to the next paint.
      const visible = [first, middle].filter((item) => item.isConnected);
      assert.equal(visible.length, 1);
      const index = visible[0] === first ? 0 : 1;
      assert.ok(visible[0].inert && visible[0].textContent.includes("answer " + index));
      assert.deepEqual(released, [1 - index]);
      if (dismiss) manager.unmountOverlay();
      await frames();
      assert.ok(!first.isConnected);
      if (!dismiss) {
        const last = overlayItem(editor);
        assert.ok(last.isConnected && last.textContent.includes("answer 2"));
        assert.deepEqual(released.sort(), [0, 1]);
        manager.unmountOverlay();
      }
      assert.deepEqual(released.sort(), [0, 1, 2]);
      assert.equal(manager.retiredContent, null);
    });
  }

  it("switches directly from the signature to documentation at the same caret", async () => {
    addSignatureProvider();
    addHoverProvider(() => ({ contents: { kind: "plaintext", value: "documentation" } }));
    const service = mainModule.provideHover();
    await service.toggleSignatureHelp(editor);
    assert.ok(overlayItem(editor).querySelector(".hover-signature"));
    await service.toggle(editor);
    assert.ok(overlayItem(editor)?.textContent.includes("documentation"));
    assert.equal(overlayDecorations(editor).length, 1);
  });

  it("preserves a newer command issued while aborting the previous request", async () => {
    const manager = mainModule.overlayManager;
    let newest;
    const calls = [];
    addHoverProvider((_editor, position, { signal }) => {
      calls.push(position.column);
      if (position.column === 0) {
        return new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              newest = manager.showHoverOverlay(editor, new Point(0, 2));
              resolve(null);
            },
            { once: true },
          );
        });
      }
      return { contents: { kind: "plaintext", value: "column " + position.column } };
    });
    const oldest = manager.showHoverOverlay(editor, new Point(0, 0));
    await microtasks();
    const middle = manager.showHoverOverlay(editor, new Point(0, 1));
    await Promise.all([oldest, middle, newest]);
    assert.deepEqual(calls, [0, 2]);
    assert.ok(overlayItem(editor)?.textContent.includes("column 2"));
  });

  it("retires pending and visible documentation when an inactive split is edited", async (t) => {
    const other = await lumine.workspace.open(undefined, { split: "right", activatePane: false });
    other.setText("symbol");
    editorView.focus();
    assert.ok(mainModule.overlayManager.editor !== other, "Source must be unfocused");
    const reply = Promise.withResolvers();
    const dispose = t.mock.fn();
    let signal;
    let pending = true;
    disposables.add(
      mainModule.consumeContextHelp({
        request: async () => ({ range: null }),
        render(_result, options) {
          signal = options.signal;
          if (pending) return reply.promise;
          return { element: document.createElement("div"), dispose };
        },
      }),
    );
    const service = mainModule.provideHover();
    const request = service.toggle(other);
    await microtasks();
    other.insertText("a");
    assert.ok(signal.aborted);
    reply.resolve({ element: document.createElement("div"), dispose });
    await request;
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(overlayItem(other), null);
    pending = false;
    await service.toggle(other);
    assert.ok(overlayItem(other));
    other.insertText("b");
    assert.equal(overlayItem(other), null);
    assert.equal(dispose.mock.callCount(), 2);
  });
  for (const [serviceName, property, setter] of [
    ["context-help.registry", "contextHelp", "setContextHelp"],
    ["context-help.panel", "contextHelpPanel", "setContextHelpPanel"],
  ]) {
    it(`restores the previous ${serviceName} registration when the newest leaves`, () => {
      const hub = lumine.packages.serviceHub;
      const manager = mainModule.overlayManager;
      const original = manager[property];
      const first = {};
      const second = {};
      const older = hub.provide(serviceName, "1.0.0", first);
      const newer = hub.provide(serviceName, "1.0.0", second);
      disposables.add(older, newer);

      assert.equal(manager[property], second);
      newer.dispose();
      assert.equal(manager[property], first);
      older.dispose();
      assert.equal(manager[property], original);
    });

    it(`keeps ${serviceName} bound until the last registration of a shared value leaves`, (t) => {
      const hub = lumine.packages.serviceHub;
      const manager = mainModule.overlayManager;
      const original = manager[property];
      const shared = {};
      const first = hub.provide(serviceName, "1.0.0", shared);
      disposables.add(first);
      const update = t.mock.method(manager, setter);
      const second = hub.provide(serviceName, "1.0.0", shared);
      const third = hub.provide(serviceName, "1.0.0", shared);
      disposables.add(second, third);

      first.dispose();
      third.dispose();
      assert.equal(manager[property], shared);
      assert.equal(update.mock.callCount(), 0);

      second.dispose();
      assert.equal(manager[property], original);
      assert.deepEqual(globalThis.callArgs(update), [[original]]);
    });
  }

  it("keeps the newest registry when cancelling a request publishes another provider", async () => {
    const hub = lumine.packages.serviceHub;
    const manager = mainModule.overlayManager;
    const replacement = {};
    const latest = {};
    const pending = {
      request: (_editor, _position, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              disposables.add(hub.provide("context-help.registry", "1.0.0", latest));
              resolve(null);
            },
            { once: true },
          );
        }),
    };
    disposables.add(hub.provide("context-help.registry", "1.0.0", pending));
    const hover = manager.showHoverOverlay(editor, [0, 0]);

    disposables.add(hub.provide("context-help.registry", "1.0.0", replacement));
    await hover;
    assert.equal(manager.contextHelp, latest);
  });

  it("does not mount a request that completes after dismissal", async () => {
    let resolveHelp;
    let signal;
    addHoverProvider(
      (_editor, _position, context) =>
        new Promise((resolve) => {
          resolveHelp = resolve;
          signal = context.signal;
        }),
    );
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    lumine.commands.dispatch(editorView, "hover:dismiss");
    assert.equal(signal.aborted, true);
    resolveHelp({ contents: { kind: "markdown", value: "late docs" } });
    await microtasks();
    assert.equal(overlayItem(editor), null);
  });

  it("cancels a pending hover answer when the mouse wheel reaches its editor", async () => {
    let resolveHelp;
    let signal;
    addHoverProvider(
      (_editor, _position, context) =>
        new Promise((resolve) => {
          resolveHelp = resolve;
          signal = context.signal;
        }),
    );
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    editorView.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 }),
    );
    assert.equal(signal.aborted, true);
    resolveHelp({ contents: { kind: "markdown", value: "late docs" } });
    await microtasks();
    assert.equal(overlayItem(editor), null);
  });

  it("keeps the newer request when an older provider finishes last", async () => {
    const answers = [];
    addHoverProvider(
      () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
    );
    const manager = mainModule.overlayManager;
    const older = manager.showHoverOverlay(editor, new Point(0, 0));
    await microtasks();
    const newer = manager.showHoverOverlay(editor, new Point(0, 1));
    await microtasks();
    answers[1]({ contents: { kind: "markdown", value: "newer docs" } });
    await newer;
    answers[0]({ contents: { kind: "markdown", value: "older docs" } });
    await older;
    assert.ok(overlayItem(editor).textContent.includes("newer docs"));
    assert.ok(!overlayItem(editor).textContent.includes("older docs"));
  });

  it("disposes a rendered node when dismissal wins the rendering race", async (t) => {
    addHoverProvider(async () => ({ contents: { kind: "markdown", value: "docs" } }));
    let finishRender;
    const dispose = t.mock.fn();
    const manager = mainModule.overlayManager;
    const registry = manager.contextHelp;
    disposables.add(
      mainModule.consumeContextHelp({
        request: (...args) => registry.request(...args),
        render: () =>
          new Promise((resolve) => {
            finishRender = resolve;
          }),
      }),
    );
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    lumine.commands.dispatch(editorView, "hover:dismiss");
    finishRender({ element: document.createElement("div"), dispose });
    await microtasks();
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(overlayItem(editor), null);
  });

  it("cancels requests when the source editor is destroyed", async () => {
    let resolveHelp;
    addHoverProvider(
      () =>
        new Promise((resolve) => {
          resolveHelp = resolve;
        }),
    );
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    editor.destroy();
    resolveHelp({ contents: { kind: "markdown", value: "late docs" } });
    await microtasks();
    assert.equal(mainModule.overlayManager.overlayElement, null);
  });

  it("cancels requests when the registry service disappears", async () => {
    let resolveHelp;
    addHoverProvider(
      () =>
        new Promise((resolve) => {
          resolveHelp = resolve;
        }),
    );
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    await lumine.packages.deactivatePackage("documentation-view");
    resolveHelp({ contents: { kind: "markdown", value: "late docs" } });
    await microtasks();
    assert.equal(mainModule.overlayManager.contextHelp, null);
    assert.equal(overlayItem(editor), null);
  });

  it("keeps visible signature help when the documentation registry disconnects and reconnects", async () => {
    addSignatureProvider();
    lumine.commands.dispatch(editorView, "hover:toggle-signature-help");
    await microtasks();
    const item = overlayItem(editor);
    assert.notEqual(item.querySelector(".hover-signature"), null);
    await lumine.packages.deactivatePackage("documentation-view");
    assert.equal(mainModule.overlayManager.contextHelp, null);
    assert.equal(overlayItem(editor), item);
    await lumine.packages.activatePackage("documentation-view");
    assert.notEqual(mainModule.overlayManager.contextHelp, null);
    assert.equal(overlayItem(editor), item);
  });

  it("removes documentation without aborting a signature request already replacing it", async () => {
    addHoverProvider(async () => ({ contents: { kind: "markdown", value: "docs" } }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    assert.ok(overlayItem(editor).textContent.includes("docs"));
    let resolveSignature;
    addSignatureProvider({
      getSignature: () =>
        new Promise((resolve) => {
          resolveSignature = resolve;
        }),
    });
    lumine.commands.dispatch(editorView, "hover:toggle-signature-help");
    await microtasks();
    await lumine.packages.deactivatePackage("documentation-view");
    assert.equal(overlayItem(editor), null);
    resolveSignature(structuredClone(SIGNATURE_HELP));
    await microtasks();
    assert.notEqual(overlayItem(editor).querySelector(".hover-signature"), null);
  });

  it("keeps a visible signature while cancelling a pending documentation request", async () => {
    addSignatureProvider();
    lumine.commands.dispatch(editorView, "hover:toggle-signature-help");
    await microtasks();
    const item = overlayItem(editor);
    let resolveHelp;
    addHoverProvider(
      () =>
        new Promise((resolve) => {
          resolveHelp = resolve;
        }),
    );
    const request = mainModule.overlayManager.showHoverOverlay(editor, new Point(0, 1));
    await microtasks();
    await lumine.packages.deactivatePackage("documentation-view");
    resolveHelp({ contents: { kind: "markdown", value: "late documentation" } });
    await request;
    assert.equal(overlayItem(editor), item);
  });

  it("does not mount a provider result after the package is deactivated", async () => {
    let resolveHelp;
    addHoverProvider(
      () =>
        new Promise((resolve) => {
          resolveHelp = resolve;
        }),
    );
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    const manager = mainModule.overlayManager;
    await lumine.packages.deactivatePackage("hover");
    resolveHelp({ contents: { kind: "markdown", value: "late docs" } });
    await microtasks();
    assert.equal(manager.overlayElement, null);
    assert.equal(overlayItem(editor), null);
  });

  it("lets the toolbar receive Enter without dismissing its subject first", async () => {
    addHoverProvider(async () => ({ contents: { kind: "markdown", value: "toolbar docs" } }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    const item = overlayItem(editor);
    editorView.getComponent().updateSync();
    await frames();
    const button = item.querySelector(".hover-open-documentation");
    assert.equal(button.classList.contains("icon-book"), true);
    assert.equal(button.textContent, "");
    assert.equal(button.getAttribute("aria-label"), "Open in Documentation View");
    assert.equal(button.title, "Open in Documentation View");
    assert.equal(getComputedStyle(button.parentElement).position, "absolute");
    button.focus();
    assert.equal(document.activeElement, button);
    assert.equal(getComputedStyle(button.parentElement).opacity, "1");
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(overlayItem(editor), item);
    button.click();
    await microtasks();
    assert.equal(overlayItem(editor), null);
    assert.equal(lumine.workspace.getRightDock().isVisible(), true);
  });

  async function showInteractiveContent(tag, clicked = () => {}) {
    addHoverProvider(async () => ({
      contents: {
        render() {
          const root = document.createElement("div");
          const control = document.createElement(tag);
          if (tag === "button") control.type = "button";
          else control.href = "#diagnostic-reference";
          control.className = "provider-source-action";
          const label = document.createElement("span");
          label.textContent = "Open source";
          control.appendChild(label);
          control.addEventListener("click", (event) => {
            event.preventDefault();
            clicked();
          });
          root.appendChild(control);
          return root;
        },
      },
    }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    editorView.getComponent().updateSync();
    await frames();
    const item = overlayItem(editor);
    const control = item.querySelector(".provider-source-action");
    control.focus();
    return { item, control };
  }

  for (const tag of ["button", "a"]) {
    it(`keeps a provider ${tag} focused for activation and keyboard navigation`, async (t) => {
      const clicked = t.mock.fn();
      const { item, control } = await showInteractiveContent(tag, clicked);
      assert.equal(document.activeElement, control);
      control.querySelector("span").dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      assert.equal(document.activeElement, control);
      const keydown = t.mock.fn();
      control.addEventListener("keydown", keydown);
      for (const key of ["Enter", " ", "Tab"]) {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        control.dispatchEvent(event);
        globalThis.assertCalledWith(keydown, event);
        assert.equal(event.defaultPrevented, false);
        assert.equal(overlayItem(editor), item);
        assert.equal(document.activeElement, control);
      }
      control.click();
      assert.equal(clicked.mock.callCount(), 1);
      assert.equal(overlayItem(editor), item);
    });

    it(`returns typing from a provider ${tag} to the editor and dismisses the overlay`, async () => {
      const { control } = await showInteractiveContent(tag);
      control.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }));
      assert.equal(overlayItem(editor), null);
      assert.equal(editorView.hasFocus(), true);
    });

    it(`dismisses a focused provider ${tag} on Escape even with modifiers`, async () => {
      const { control } = await showInteractiveContent(tag);
      control.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", ctrlKey: true, bubbles: true }),
      );
      assert.equal(overlayItem(editor), null);
    });
  }

  it("does not treat an outside button as an overlay action", async () => {
    const { item } = await showInteractiveContent("button");
    const outside = document.createElement("button");
    globalThis.attachToDOM(outside);
    outside.focus();
    outside.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.notEqual(overlayItem(editor), item);
    assert.equal(overlayItem(editor), null);
  });

  it("opens the same snapshot in the panel with fresh provider content", async (t) => {
    const created = [];
    const response = {
      contents: {
        render() {
          const element = document.createElement("button");
          element.textContent = "Provider action";
          element.addEventListener("click", () => element.classList.add("clicked"));
          created.push(element);
          return element;
        },
      },
    };
    const getHelp = t.mock.fn(async () => response);
    addHoverProvider(getHelp);
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    const item = overlayItem(editor);
    const button = item.querySelector(".hover-open-documentation");
    assert.notEqual(button, null);
    const original = item.querySelector(".context-help-provided button");
    button.click();
    await microtasks();
    assert.equal(getHelp.mock.callCount(), 1);
    assert.equal(created.length, 2);
    assert.equal(created[0], original);
    assert.notEqual(created[1], original);
    assert.equal(created[1].isConnected, true);
    created[1].click();
    assert.equal(created[1].classList.contains("clicked"), true);
    assert.equal(overlayItem(editor), null);
    assert.equal(editorView.hasFocus(), true);
  });

  it("hides the panel action when the optional panel service is removed", async () => {
    addHoverProvider(async () => ({ contents: { kind: "markdown", value: "docs" } }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    const manager = mainModule.overlayManager;
    const item = overlayItem(editor);
    assert.notEqual(item.querySelector(".hover-open-documentation"), null);
    manager.setContextHelpPanel(null);
    assert.equal(item.querySelector(".hover-open-documentation"), null);
    assert.equal(overlayItem(editor), item);
  });

  it("disconnects retired tooltip events and panel actions before another result takes over", async (t) => {
    const pending = Promise.withResolvers();
    const show = t.mock.fn(() => pending.promise);
    disposables.add(mainModule.consumeContextHelpPanel({ show }));
    addHoverProvider((_editor, position) => ({
      contents: { kind: "plaintext", value: "column " + position.column },
    }));
    const manager = mainModule.overlayManager;
    await manager.showHoverOverlay(editor, new Point(0, 0));
    const first = overlayItem(editor);
    const button = first.querySelector(".hover-open-documentation");
    button.click();
    await manager.showHoverOverlay(editor, new Point(0, 1));
    const second = overlayItem(editor);
    pending.resolve({ destroyed: false });
    await microtasks();
    button.click();
    assert.equal(show.mock.callCount(), 1);
    first.dispatchEvent(new MouseEvent("mouseenter"));
    assert.equal(manager.pointer.overOverlay, false);
    first.dispatchEvent(new MouseEvent("mouseleave"));
    assert.ok(overlayItem(editor) === second, "The old action cannot dismiss a new result");
    assert.equal(manager.hideTimer.timeout, null);
  });
});
