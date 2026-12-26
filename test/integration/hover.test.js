const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");

function isCloseTo(actual, expected, precision = 2) {
  if (actual === null || expected === null) throw new TypeError("Expected numbers");
  if (Math.abs(expected) === Infinity) return actual === expected;
  const scale = 10 ** (precision + 1);
  return Math.round(Math.abs(expected - actual) * scale) <= (10 ** -precision / 2) * scale;
}
const windowService = require("../../spec/helpers/window-service");
const path = require("path");
const { CompositeDisposable, Disposable, Point, Range } = require("lumine");

const packageRoot = path.join(__dirname, "../..");

// Flushes pending microtasks so async provider/render chains settle without
// advancing the fake clock.
async function microtasks(count = 40) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

// The overlay reaches the DOM on the editor's next render, and is shown once
// it has been measured and placed. Both take a frame, and the spec clock does
// not drive frames.
async function frames(count = 2) {
  for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame);
}

function overlayDecorations(editor) {
  return editor.getOverlayDecorations().filter((d) => d.getProperties().class === "hover-overlay");
}

function overlayItem(editor) {
  return overlayDecorations(editor)[0]?.getProperties().item ?? null;
}

const SIGNATURE_HELP = {
  signatures: [
    {
      label: "add(a: number, b: number): number",
      documentation: "Adds two numbers.",
      parameters: [
        { label: "a: number", documentation: { kind: "markdown", value: "The **first** addend." } },
        { label: "b: number" },
      ],
    },
  ],
  activeSignature: 0,
  activeParameter: 0,
};

describe("hover", () => {
  let testMocks, timers;
  beforeEach((t) => {
    testMocks = t.mock;
    timers = t.mock.timers;
  });

  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule;
  let contextHelpModule;
  let editor;
  let editorView;
  let disposables;
  let showDelay;
  let hideDelay;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    disposables = new CompositeDisposable();

    const helpPack = await lumine.packages.activatePackage("documentation-view");
    contextHelpModule = helpPack.mainModule;
    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    showDelay = lumine.config.get("hover.showDelay");
    hideDelay = lumine.config.get("hover.hideDelay");

    editor = await lumine.workspace.open();
    editor.setText("add\nsecond line\n");
    editor.setCursorBufferPosition([0, 0]);
    editorView = lumine.views.getView(editor);
    editorView.focus();
    await microtasks();
  });

  afterEach(async () => {
    timers.reset();
    disposables.dispose();
    await lumine.packages.deactivatePackage("hover");
    await lumine.packages.deactivatePackage("documentation-view");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });

  function addHoverProvider(hover, targetEditor = editor) {
    const provider = {
      name: "Hover Stub",
      packageName: "hover-spec",
      priority: 1,
      get grammarScopes() {
        return [targetEditor.getGrammar().scopeName];
      },
      getHelp: hover,
    };
    disposables.add(contextHelpModule.consumeContextHelp(provider));
    return provider;
  }

  function addSignatureProvider({
    getSignature = testMocks.fn(async () => structuredClone(SIGNATURE_HELP)),
    triggerCharacters = () => new Set(["("]),
    retriggerCharacters = () => new Set([","]),
    targetEditor = editor,
  } = {}) {
    const provider = {
      name: "Signature Stub",
      packageName: "hover-spec",
      priority: 1,
      get grammarScopes() {
        return [targetEditor.getGrammar().scopeName];
      },
      get triggerCharacters() {
        return triggerCharacters();
      },
      get retriggerCharacters() {
        return retriggerCharacters();
      },
      getSignature,
    };
    disposables.add(mainModule.consumeHoverSignature(provider));
    return provider;
  }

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
    assert.deepEqual(
      read.mock.calls.map((call) => call.arguments),
      [[0, 1]],
    );
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        show.mock.calls,
        [
          provider,
          editor,
          new Point(0, 1),
          {
            triggerKind: 2,
            triggerCharacter: "(",
            isRetrigger: false,
          },
        ],
      ),
    );
  });

  function addRegisteredEditor(role = "fragment", text = "add\n") {
    const targetEditor = lumine.workspace.buildTextEditor({ mini: false });
    targetEditor.setGrammar(editor.getGrammar());
    targetEditor.setText(text);
    const targetView = lumine.views.getView(targetEditor);
    targetView.style.height = "100px";
    globalThis.attachToDOM(targetView);
    const registration = lumine.textEditors.add(targetEditor, { role });
    disposables.add(
      new Disposable(() => {
        registration.dispose();
        if (!targetEditor.isDestroyed()) targetEditor.destroy();
        targetView.remove();
      }),
    );
    return { editor: targetEditor, view: targetView, registration };
  }

  // Where a buffer position sits in the editor's content coordinates. The
  // pointer moves below stay on the first row: the component clamps a mouse
  // event to its scroll container, and a spec editor is short.
  function pixelFor(bufferPosition, targetEditor = editor) {
    const targetView = lumine.views.getView(targetEditor);
    const component = targetView.getComponent();
    component.updateSync();
    const { left, top } = component.pixelPositionForScreenPosition(
      targetEditor.screenPositionForBufferPosition(bufferPosition),
    );
    return { left, top: top + component.getLineHeight() / 2 };
  }

  // Selects everything in the mounted overlay, the way a drag across it would.
  // It only takes if the package's stylesheet has turned native selection back
  // on for the overlay, which the editor around it turns off.
  function selectTooltipContents() {
    const range = document.createRange();
    range.selectNodeContents(overlayItem(editor).querySelector(".hover-overlay-view"));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return selection;
  }

  // A pointer event at a content coordinate, carrying the client coordinates
  // the component reads back out of it.
  function movePointerTo({ left, top }, targetEditor = editor) {
    const targetView = lumine.views.getView(targetEditor);
    const component = targetView.getComponent();
    component.updateSync();
    const screenRow = component.screenPositionForPixelPosition({ left, top }).row;
    const line = targetView.querySelector(`.line[data-screen-row="${screenRow}"]`);
    const lines = targetView.querySelector(".lines").getBoundingClientRect();
    const event = new MouseEvent("mousemove", {
      bubbles: true,
      clientX: lines.left + left,
      clientY: lines.top + top,
    });
    line.dispatchEvent(event);
    return event;
  }

  // Synthetic mouse events do not move the native pointer. Supply only the
  // corresponding hit-test result, leaving the editor's coordinate conversion
  // and all mouse/command dispatch on their normal paths.
  function pointerHitTesting() {
    let pointer;
    testMocks.method(document, "elementFromPoint", (clientX, clientY) => {
      if (clientX !== pointer?.clientX || clientY !== pointer?.clientY) return null;
      return pointer.target;
    });
    return {
      moveTo(point, targetEditor = editor) {
        pointer = movePointerTo(point, targetEditor);
      },
      moveToElement(target) {
        const rect = target.getBoundingClientRect();
        pointer = new MouseEvent("mousemove", {
          bubbles: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        });
        target.dispatchEvent(pointer);
      },
    };
  }

  describe("trace mode", () => {
    it("takes its initial state from config and resets the workspace override on activation", async () => {
      lumine.config.set("hover.trace", false);
      await lumine.packages.deactivatePackage("hover");
      mainModule = (await lumine.packages.activatePackage(packageRoot)).mainModule;
      assert.equal(mainModule.overlayManager.trace, false);

      mainModule.overlayManager.toggleTrace();
      assert.equal(mainModule.overlayManager.trace, true);
      assert.equal(lumine.config.get("hover.trace"), false);

      await lumine.packages.deactivatePackage("hover");
      mainModule = (await lumine.packages.activatePackage(packageRoot)).mainModule;
      assert.equal(mainModule.overlayManager.trace, false);
    });

    it("uses config changes to replace the local override", () => {
      assert.equal(mainModule.overlayManager.trace, true);
      mainModule.overlayManager.toggleTrace();
      assert.equal(mainModule.overlayManager.trace, false);
      assert.equal(lumine.config.get("hover.trace"), true);

      lumine.config.set("hover.trace", false);
      mainModule.overlayManager.toggleTrace();
      assert.equal(mainModule.overlayManager.trace, true);
      assert.equal(lumine.config.get("hover.trace"), false);

      lumine.config.set("hover.trace", true);
      assert.equal(mainModule.overlayManager.trace, true);
      lumine.config.set("hover.trace", false);
      assert.equal(mainModule.overlayManager.trace, false);
    });

    it("cancels pointer rest when disabled and resumes tracking when enabled", async (t) => {
      timers.enable({ apis: ["setTimeout"] });
      const pointer = pointerHitTesting();
      const response = {
        contents: { kind: "markdown", value: "pointer docs" },
      };
      const hover = t.mock.fn(async () => response);
      addHoverProvider(hover);
      const point = pixelFor([0, 1]);
      pointer.moveTo(point);
      mainModule.overlayManager.toggleTrace();
      timers.tick(showDelay);
      await microtasks();
      assert.equal(hover.mock.callCount(), 0);

      pointer.moveTo(point);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(hover.mock.callCount(), 0);

      mainModule.overlayManager.toggleTrace();
      await microtasks();
      assert.equal(hover.mock.callCount(), 1);
      assert.ok(overlayItem(editor).textContent.includes("pointer docs"));
      timers.tick(showDelay);
      await microtasks();
      assert.equal(hover.mock.callCount(), 1);
    });

    it("rejects a pointer answer even after tracking is enabled again", async () => {
      timers.enable({ apis: ["setTimeout"] });
      const pointer = pointerHitTesting();
      const requests = [];
      addHoverProvider(
        (_editor, _position, context) =>
          new Promise((resolve) => {
            requests.push({ resolve, signal: context.signal });
          }),
      );
      pointer.moveTo(pixelFor([0, 1]));
      timers.tick(showDelay);
      await microtasks();
      assert.equal(requests.length, 1);

      mainModule.overlayManager.toggleTrace();
      assert.equal(requests[0].signal.aborted, true);
      mainModule.overlayManager.toggleTrace();
      await microtasks();
      assert.equal(requests.length, 2);
      requests[0].resolve({ contents: { kind: "markdown", value: "stale pointer docs" } });
      await microtasks();
      assert.equal(overlayItem(editor), null);
      requests[1].resolve({ contents: { kind: "markdown", value: "current pointer docs" } });
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("current pointer docs"));
      assert.ok(!overlayItem(editor).textContent.includes("stale pointer docs"));
    });

    it("immediately requests help at the latest pointer position when enabled", async (t) => {
      const pointer = pointerHitTesting();
      lumine.config.set("hover.trace", false);
      const response = {
        contents: { kind: "markdown", value: "latest symbol docs" },
      };
      const hover = t.mock.fn(async () => response);
      addHoverProvider(hover);
      pointer.moveTo(pixelFor([0, 0]));
      pointer.moveTo(pixelFor([0, 2]));
      assert.equal(hover.mock.callCount(), 0);

      lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "hover:toggle-trace");
      await microtasks();
      assert.equal(hover.mock.callCount(), 1);
      const [hoveredEditor, position] = hover.mock.calls.at(-1).arguments;
      assert.equal(hoveredEditor, editor);
      assert.equal(position.isEqual([0, 2]), true);
      assert.ok(overlayItem(editor).textContent.includes("latest symbol docs"));
      assert.equal(lumine.config.get("hover.trace"), false);
    });

    it("uses the editor reached while tracking was disabled instead of the previous one", async (t) => {
      const pointer = pointerHitTesting();
      const fragment = addRegisteredEditor();
      lumine.config.set("hover.trace", false);
      const response = {
        contents: { kind: "markdown", value: "fragment docs" },
      };
      const hover = t.mock.fn(async () => response);
      addHoverProvider(hover);
      pointer.moveTo(pixelFor([0, 1]));
      pointer.moveTo(pixelFor([0, 2], fragment.editor), fragment.editor);

      lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "hover:toggle-trace");
      await microtasks();
      assert.equal(hover.mock.callCount(), 1);
      const [hoveredEditor, position] = hover.mock.calls.at(-1).arguments;
      assert.equal(hoveredEditor, fragment.editor);
      assert.equal(position.isEqual([0, 2]), true);
      assert.ok(overlayItem(fragment.editor).textContent.includes("fragment docs"));
      assert.equal(overlayItem(editor), null);
    });

    it("immediately closes a visible hover when tracking is disabled", async () => {
      timers.enable({ apis: ["setTimeout"] });
      const pointer = pointerHitTesting();
      addHoverProvider(async () => ({ contents: { kind: "markdown", value: "pointer docs" } }));
      pointer.moveTo(pixelFor([0, 1]));
      timers.tick(showDelay);
      await microtasks();
      assert.notEqual(overlayItem(editor), null);

      lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "hover:toggle-trace");
      assert.equal(overlayItem(editor), null);
      assert.equal(editorView.classList.contains("hover-active"), false);
    });

    it("cancels pending hover without closing visible signature help", async () => {
      addSignatureProvider();
      lumine.commands.dispatch(editorView, "hover:toggle-signature-help");
      await microtasks();
      const signature = overlayItem(editor);
      assert.notEqual(signature.querySelector(".hover-signature"), null);
      let resolveHelp;
      let signal;
      addHoverProvider(
        (_editor, _position, context) =>
          new Promise((resolve) => {
            resolveHelp = resolve;
            signal = context.signal;
          }),
      );
      editor.setCursorBufferPosition([0, 1]);
      await microtasks();
      assert.equal(overlayItem(editor), signature);
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      assert.notEqual(resolveHelp, undefined);
      assert.notEqual(signal, undefined);

      lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "hover:toggle-trace");
      assert.equal(signal.aborted, true);
      assert.equal(overlayItem(editor), signature);
      resolveHelp({ contents: { kind: "markdown", value: "late hover docs" } });
      await microtasks();
      assert.equal(overlayItem(editor), signature);
      assert.ok(!signature.textContent.includes("late hover docs"));
    });

    it("keeps command and cursor hover available when tracking is disabled", async (t) => {
      timers.enable({ apis: ["setTimeout"] });
      lumine.config.set("hover.trace", false);
      lumine.config.set("hover.showOnCursorMove", true);
      const response = {
        contents: { kind: "markdown", value: "cursor docs" },
      };
      const hover = t.mock.fn(async () => response);
      addHoverProvider(hover);

      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("cursor docs"));
      lumine.commands.dispatch(editorView, "hover:dismiss");
      hover.mock.resetCalls();

      editor.setCursorBufferPosition([0, 2]);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(hover.mock.callCount(), 1);
      assert.ok(overlayItem(editor).textContent.includes("cursor docs"));
      assert.equal(mainModule.overlayManager.trace, false);
    });

    it("toggles once from workspace descendants without notifications when the icon is hidden", (t) => {
      t.mock.method(lumine.notifications, "addInfo", () => {});
      lumine.commands.dispatch(editorView, "hover:toggle-trace");
      assert.equal(mainModule.overlayManager.trace, false);
      assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);
      assert.equal(lumine.config.get("hover.trace"), true);

      lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "hover:toggle-trace");
      assert.equal(mainModule.overlayManager.trace, true);
      assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);
    });

    it("dispatches the trace chord from an editor and a panel through the workspace keymap", () => {
      const panelItem = document.createElement("div");
      const control = document.createElement("button");
      panelItem.appendChild(control);
      const panel = lumine.workspace.addBottomPanel({ item: panelItem });
      disposables.add(new Disposable(() => panel.destroy()));

      for (const [target, trace] of [
        [editorView, false],
        [control, true],
      ]) {
        const primary = process.platform === "darwin" ? "cmd" : "ctrl";
        const bindings = lumine.keymaps.findKeyBindings({
          keystrokes: `${primary}-k shift-h`,
          target,
        });
        assert.equal(
          bindings.some(
            ({ command, selector }) =>
              command === "hover:toggle-trace" && selector === "lumine-workspace",
          ),
          true,
        );
        for (const [key, modifiers] of [
          ["k", { [primary]: true }],
          ["h", { shift: true }],
        ])
          lumine.keymaps.handleKeyboardEvent(
            lumine.keymaps.constructor.buildKeydownEvent(key, { ...modifiers, target }),
          );
        assert.equal(mainModule.overlayManager.trace, trace);
        assert.equal(lumine.config.get("hover.trace"), true);
      }
    });
  });

  describe("trace status bar", () => {
    let statusBar;
    let statusSubscription;
    let tiles;
    let tooltipDisposals;

    beforeEach((t) => {
      tiles = [];
      tooltipDisposals = [];
      statusBar = {
        addRightTile: t.mock.fn(({ item }) => {
          globalThis.attachToDOM(item);
          const tile = {
            item,
            destroy: t.mock.fn(() => item.remove()),
          };
          tiles.push(tile);
          return tile;
        }),
      };
      t.mock.method(lumine.tooltips, "add", () => {
        const dispose = t.mock.fn();
        tooltipDisposals.push(dispose);
        return new Disposable(dispose);
      });
      statusSubscription = mainModule.consumeStatusBar(windowService(statusBar));
      disposables.add(statusSubscription);
    });

    it("shows an optional right-side icon whose state follows local and config changes", () => {
      assert.equal(lumine.config.get("hover.statusBar"), false);
      assert.equal(statusBar.addRightTile.mock.callCount(), 0);
      lumine.config.set("hover.statusBar", true);
      assert.equal(statusBar.addRightTile.mock.callCount(), 1);
      const item = tiles[0].item;
      assert.equal(statusBar.addRightTile.mock.calls.at(-1).arguments[0].priority, 245);
      assert.equal(item.matches("status-bar-tile.hover-trace-status.active"), true);
      assert.notEqual(item.querySelector(".icon.is-icon-only.icon-light-bulb"), null);
      assert.equal(item.textContent, "");
      assert.match(item.getAttribute("aria-label"), /enabled/i);
      assert.equal(lumine.tooltips.add.mock.calls.at(-1).arguments[0], item);
      const tooltip = lumine.tooltips.add.mock.calls.at(-1).arguments[1];
      assert.equal(tooltip.title(), "Mouse hover tooltips on. Click to toggle.");
      assert.equal(tooltip.keyBindingCommand, "hover:toggle-trace");
      assert.equal(tooltip.keyBindingExtra, undefined);

      item.click();
      assert.equal(mainModule.overlayManager.trace, false);
      assert.equal(lumine.config.get("hover.trace"), true);
      assert.equal(item.classList.contains("active"), false);
      assert.match(item.getAttribute("aria-label"), /disabled/i);
      assert.equal(tooltip.title(), "Mouse hover tooltips off. Click to toggle.");

      lumine.config.set("hover.trace", false);
      lumine.config.set("hover.trace", true);
      assert.equal(item.classList.contains("active"), true);
      assert.match(item.getAttribute("aria-label"), /enabled/i);
    });

    it("toggles without notifications and recreates the icon with the current workspace state", (t) => {
      t.mock.method(lumine.notifications, "addInfo", () => {});
      lumine.config.set("hover.statusBar", true);
      lumine.commands.dispatch(editorView, "hover:toggle-trace");
      assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);
      assert.equal(tiles[0].item.classList.contains("active"), false);

      lumine.config.set("hover.statusBar", false);
      assert.equal(tiles[0].destroy.mock.callCount(), 1);
      assert.equal(tooltipDisposals[0].mock.callCount(), 1);
      lumine.commands.dispatch(editorView, "hover:toggle-trace");
      assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);

      lumine.config.set("hover.statusBar", true);
      assert.equal(statusBar.addRightTile.mock.callCount(), 2);
      assert.equal(tiles[1].item.classList.contains("active"), true);
    });

    it("does not reopen the previous editor hover when enabled from its status icon", async (t) => {
      timers.enable({ apis: ["setTimeout"] });
      const pointer = pointerHitTesting();
      lumine.config.set("hover.statusBar", true);
      const response = {
        contents: { kind: "markdown", value: "pointer docs" },
      };
      const hover = t.mock.fn(async () => response);
      addHoverProvider(hover);
      pointer.moveTo(pixelFor([0, 1]));
      timers.tick(showDelay);
      await microtasks();
      assert.notEqual(overlayItem(editor), null);

      const item = tiles[0].item;
      lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "hover:toggle-trace");
      assert.equal(overlayItem(editor), null);
      hover.mock.resetCalls();
      pointer.moveToElement(item.querySelector(".icon"));
      item.click();
      await microtasks();
      assert.equal(mainModule.overlayManager.trace, true);
      assert.equal(hover.mock.callCount(), 0);
      assert.equal(overlayItem(editor), null);
    });

    it("destroys its tile and tooltip when the service disconnects and on deactivation", async () => {
      lumine.config.set("hover.statusBar", true);
      const disconnectedTile = tiles[0];
      const disconnectedTooltip = tooltipDisposals[0];
      statusSubscription.dispose();
      assert.equal(disconnectedTile.destroy.mock.callCount(), 1);
      assert.equal(disconnectedTooltip.mock.callCount(), 1);

      disposables.add(mainModule.consumeStatusBar(windowService(statusBar)));
      const deactivatedTile = tiles[tiles.length - 1];
      const deactivatedTooltip = tooltipDisposals[tooltipDisposals.length - 1];
      await lumine.packages.deactivatePackage("hover");
      assert.equal(deactivatedTile.destroy.mock.callCount(), 1);
      assert.equal(deactivatedTooltip.mock.callCount(), 1);

      mainModule = (await lumine.packages.activatePackage(packageRoot)).mainModule;
      disposables.add(mainModule.consumeStatusBar(windowService(statusBar)));
      const activeTile = tiles[tiles.length - 1];
      assert.equal(activeTile.item.classList.contains("active"), true);
      activeTile.item.click();
      assert.equal(mainModule.overlayManager.trace, false);
    });
  });

  describe("shared context help lifecycle", () => {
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
        assert.deepEqual(
          update.mock.calls.map((call) => call.arguments),
          [[original]],
        );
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

    async function showInteractiveContent(tag) {
      const clicked = testMocks.fn();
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
      return { item, control, clicked };
    }

    for (const tag of ["button", "a"]) {
      it(`keeps a provider ${tag} focused for activation and keyboard navigation`, async (t) => {
        const { item, control, clicked } = await showInteractiveContent(tag);
        assert.equal(document.activeElement, control);
        control.querySelector("span").dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        assert.equal(document.activeElement, control);
        const keydown = t.mock.fn();
        control.addEventListener("keydown", keydown);
        for (const key of ["Enter", " ", "Tab"]) {
          const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
          control.dispatchEvent(event);
          assert.ok(keydown.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [event])));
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
  });

  describe("registered embedded editors", () => {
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

  describe("hover tooltips", () => {
    it("shows rendered markdown from the provider for hover:toggle, and toggles it away", async (t) => {
      const hover = t.mock.fn(async () => ({
        range: [
          [0, 0],
          [0, 3],
        ],
        contents: { kind: "markdown", value: "**Adds** two `numbers`." },
      }));
      addHoverProvider(hover);
      editor.setCursorBufferPosition([0, 1]);

      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();

      assert.ok(hover.mock.callCount() > 0);
      const [hoveredEditor, point] = hover.mock.calls.at(-1).arguments;
      assert.equal(hoveredEditor, editor);
      assert.equal(point.isEqual([0, 1]), true);

      const decorations = overlayDecorations(editor);
      assert.equal(decorations.length, 1);
      const item = decorations[0].getProperties().item;
      assert.equal(item.classList.contains("hover-overlay-view-container"), true);
      assert.equal(item.querySelector("strong").textContent, "Adds");
      assert.ok(item.textContent.includes("numbers"));

      // The provider range is marked with a highlight decoration.
      const highlights = editor
        .getHighlightDecorations()
        .filter((d) => d.getProperties().class === "hover-highlight-region");
      assert.equal(highlights.length, 1);
      assert.equal(
        highlights[0]
          .getMarker()
          .getBufferRange()
          .isEqual([
            [0, 0],
            [0, 3],
          ]),
        true,
      );

      // Toggling again at the same position dismisses the tooltip.
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      assert.equal(overlayDecorations(editor).length, 0);
    });

    it("honors the hover delay when showing on cursor rest", async (t) => {
      timers.enable({ apis: ["setTimeout"] });
      lumine.config.set("hover.showOnCursorMove", true);
      const hover = t.mock.fn(async () => ({
        contents: { kind: "markdown", value: "docs" },
      }));
      addHoverProvider(hover);

      editor.setCursorBufferPosition([0, 2]);
      await microtasks();
      assert.equal(hover.mock.callCount(), 0);

      timers.tick(showDelay - 1);
      await microtasks();
      assert.equal(hover.mock.callCount(), 0);
      assert.equal(overlayDecorations(editor).length, 0);

      timers.tick(1);
      await microtasks();
      assert.ok(hover.mock.callCount() > 0);
      assert.equal(overlayDecorations(editor).length, 1);
    });

    it("dismisses the tooltip with the escape-bound dismiss command", async () => {
      addHoverProvider(async () => ({
        range: [
          [0, 0],
          [0, 3],
        ],
        contents: { kind: "markdown", value: "docs" },
      }));
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      assert.equal(overlayDecorations(editor).length, 1);

      // While an overlay is open the editor carries the class that scopes the
      // escape keybinding to it.
      assert.equal(editorView.classList.contains("hover-active"), true);
      const bindings = lumine.keymaps
        .findKeyBindings({ keystrokes: "escape", target: editorView })
        .map((binding) => binding.command);
      assert.ok(bindings.includes("hover:dismiss"));

      lumine.commands.dispatch(editorView, "hover:dismiss");
      assert.equal(overlayDecorations(editor).length, 0);
      assert.equal(editorView.classList.contains("hover-active"), false);
    });

    describe("with the pointer", () => {
      // Points on the hovered word "add", and two well past its last
      // character but still on its row.
      let inside;
      let outside;
      let furtherOutside;

      beforeEach(async () => {
        timers.enable({ apis: ["setTimeout"] });
        // Hiding well inside the show delay keeps the two paths apart: a
        // pointer that comes to rest off the text is dismissed by the show
        // path, and these specs are about the other one.
        lumine.config.set("hover.hideDelay", Math.round(showDelay / 5));
        hideDelay = lumine.config.get("hover.hideDelay");

        // Enough rows below the hovered word for the buffer to scroll.
        editor.setText(`add\n${"second line\n".repeat(40)}`);

        addHoverProvider(async () => ({
          range: [
            [0, 0],
            [0, 3],
          ],
          contents: { kind: "markdown", value: "docs" },
        }));
        const charWidth = editor.getDefaultCharWidth();
        inside = pixelFor([0, 1]);
        const end = pixelFor([0, 3]);
        outside = { left: end.left + 3 * charWidth, top: end.top };
        furtherOutside = { left: end.left + 6 * charWidth, top: end.top };

        movePointerTo(inside);
        timers.tick(showDelay);
        await microtasks();
        await frames();
        assert.equal(overlayDecorations(editor).length, 1);
      });

      it("retires the tooltip once the pointer has left the range, moving or not", () => {
        movePointerTo(outside);
        timers.tick(hideDelay - 1);
        // Still moving, and away: a deadline every move pushed back would
        // never arrive, which is what left the tooltip standing over text it
        // no longer describes.
        movePointerTo(furtherOutside);
        assert.equal(overlayDecorations(editor).length, 1);

        timers.tick(1);
        assert.equal(overlayDecorations(editor).length, 0);
      });

      it("keeps the tooltip while the pointer moves within the range", async () => {
        movePointerTo(pixelFor([0, 2]));
        timers.tick(hideDelay * 2);
        await microtasks();
        assert.equal(overlayDecorations(editor).length, 1);
      });

      it("retires the tooltip when the text scrolls out from under a still pointer", () => {
        // No pointer event at all: the range moves, the pointer does not, and
        // nothing would ask the question if the scroll did not.
        const component = editorView.getComponent();
        editorView.style.height = "40px";
        component.measureDimensions();
        component.updateSync();
        editorView.setScrollTop(component.getLineHeight() * 3);
        component.updateSync();
        assert.ok(editorView.getScrollTop() > 0);

        timers.tick(hideDelay);
        assert.equal(overlayDecorations(editor).length, 0);
      });

      it("keeps the tooltip while the pointer is over it", () => {
        movePointerTo(outside);
        overlayItem(editor).dispatchEvent(new MouseEvent("mouseenter"));
        timers.tick(hideDelay * 2);
        assert.equal(overlayDecorations(editor).length, 1);

        // Leaving the tooltip starts the countdown again.
        overlayItem(editor).dispatchEvent(new MouseEvent("mouseleave"));
        timers.tick(hideDelay);
        assert.equal(overlayDecorations(editor).length, 0);
      });

      it("retires the tooltip when the pointer leaves the editor", () => {
        editorView.dispatchEvent(new MouseEvent("mouseleave"));
        timers.tick(hideDelay);
        assert.equal(overlayDecorations(editor).length, 0);
      });

      it("waits out the hide delay however short the show delay is", async () => {
        // A show delay well below the hide delay used to retire the tooltip
        // almost at once: the timer that asks for one also decided to drop
        // one, so the hide delay never got a say.
        lumine.config.set("hover.showDelay", 1);
        lumine.config.set("hover.hideDelay", 500);
        movePointerTo(inside);
        timers.tick(1);
        await microtasks();
        assert.equal(overlayDecorations(editor).length, 1);

        movePointerTo(outside);
        timers.tick(499);
        await microtasks();
        assert.equal(overlayDecorations(editor).length, 1);

        timers.tick(1);
        assert.equal(overlayDecorations(editor).length, 0);
      });

      it("retires the tooltip the moment a key is pressed", () => {
        // Reaching for a modifier is not a keystroke yet, and a chord may be
        // for the tooltip itself — the copy that takes what is selected in it.
        editorView.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", bubbles: true }));
        editorView.dispatchEvent(
          new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }),
        );
        assert.equal(overlayDecorations(editor).length, 1);

        // Anything else, and the reader has gone back to work. No delay: the
        // cursor moving used to be noticed a show delay later and acted on a
        // hide delay after that.
        editorView.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
        );
        assert.equal(overlayDecorations(editor).length, 0);
      });

      it("retires the tooltip the moment a click lands outside it", () => {
        overlayItem(editor).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        assert.equal(overlayDecorations(editor).length, 1);

        // No delay: a click elsewhere is not an ambiguous signal.
        editorView.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        assert.equal(overlayDecorations(editor).length, 0);
      });

      it("keeps the tooltip when the pointer leaves it and comes straight back", () => {
        const item = overlayItem(editor);
        item.dispatchEvent(new MouseEvent("mouseenter"));
        item.dispatchEvent(new MouseEvent("mouseleave"));
        movePointerTo(outside);
        item.dispatchEvent(new MouseEvent("mouseenter"));

        // Long enough for both delays: the hide is cancelled by coming back,
        // and the request left pending over the text must not answer for a
        // position the pointer has left.
        timers.tick(Math.max(showDelay, hideDelay) * 2);
        assert.equal(overlayDecorations(editor).length, 1);
      });

      it("keeps the tooltip while its text is selected", (t) => {
        const selection = selectTooltipContents();
        const read = t.mock.method(selection, "toString");
        movePointerTo(outside);
        timers.tick(hideDelay * 2);
        assert.equal(overlayDecorations(editor).length, 1);
        assert.equal(read.mock.callCount(), 0);

        // Once the selection is gone the pointer decides again.
        window.getSelection().removeAllRanges();
        movePointerTo(furtherOutside);
        timers.tick(hideDelay);
        assert.equal(overlayDecorations(editor).length, 0);
      });

      it("copies the tooltip's selection rather than the editor's", () => {
        editor.setSelectedBufferRange([
          [1, 0],
          [1, 6],
        ]);
        lumine.clipboard.write("untouched");
        selectTooltipContents();

        lumine.commands.dispatch(editorView, "core:copy");
        assert.equal(lumine.clipboard.read(), "docs");

        // With nothing selected in it the editor's own copy runs as before.
        window.getSelection().removeAllRanges();
        lumine.commands.dispatch(editorView, "core:copy");
        assert.equal(lumine.clipboard.read(), "second");
      });
    });

    it("does not look through a block decoration for source text", async (t) => {
      timers.enable({ apis: ["setTimeout"] });
      const response = {
        range: [
          [1, 0],
          [1, 6],
        ],
        contents: { kind: "markdown", value: "docs behind the result" },
      };
      const hover = t.mock.fn(async () => response);
      addHoverProvider(hover);

      const result = document.createElement("div");
      result.classList.add("inline-result");
      result.style.height = "30px";
      const marker = editor.markBufferPosition([0, Infinity]);
      const decoration = editor.decorateMarker(marker, {
        type: "block",
        position: "after",
        item: result,
      });
      disposables.add(
        new CompositeDisposable(
          new Disposable(() => decoration.destroy()),
          new Disposable(() => marker.destroy()),
        ),
      );
      editorView.getComponent().updateSync();

      const lines = editorView.querySelector(".lines").getBoundingClientRect();
      const resultRect = result.getBoundingClientRect();
      result.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: lines.left + editor.getDefaultCharWidth(),
          clientY: resultRect.top + resultRect.height / 2,
        }),
      );
      timers.tick(showDelay);
      await microtasks();

      assert.equal(hover.mock.callCount(), 0);
      assert.equal(overlayDecorations(editor).length, 0);
    });

    it("shows pointer hover in an editor that is not active", async (t) => {
      timers.enable({ apis: ["setTimeout"] });
      const otherEditor = await lumine.workspace.open(undefined, {
        split: "right",
        activatePane: false,
      });
      otherEditor.setText("other symbol\n");
      const otherView = lumine.views.getView(otherEditor);
      editorView.focus();
      await microtasks();
      // Keep the first row in the inactive pane's viewport.
      otherView.setScrollTop(0);

      const response = {
        range: [
          [0, 0],
          [0, 5],
        ],
        contents: { kind: "markdown", value: "other docs" },
      };
      const hover = t.mock.fn(async () => response);
      addHoverProvider(hover);

      movePointerTo(pixelFor([0, 2], otherEditor), otherEditor);
      timers.tick(showDelay);
      await microtasks();

      assert.equal(lumine.workspace.getActiveTextEditor(), editor);
      assert.ok(hover.mock.callCount() > 0);
      assert.equal(hover.mock.calls.at(-1).arguments[0], otherEditor);
      assert.equal(overlayDecorations(otherEditor).length, 1);
      assert.equal(overlayDecorations(editor).length, 0);
      assert.equal(otherView.classList.contains("hover-active"), true);
    });

    it("dismisses the tooltip when the cursor leaves the hovered range", async () => {
      timers.enable({ apis: ["setTimeout"] });
      addHoverProvider(async () => ({
        range: [
          [0, 0],
          [0, 3],
        ],
        contents: { kind: "markdown", value: "docs" },
      }));
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      assert.equal(overlayDecorations(editor).length, 1);

      // The cursor leaving is noticed on the show delay and acted on after the
      // hide delay, the one deadline every way of losing a tooltip goes
      // through.
      editor.setCursorBufferPosition([1, 3]);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(overlayDecorations(editor).length, 1);

      timers.tick(hideDelay);
      assert.equal(overlayDecorations(editor).length, 0);
    });

    it("keeps the tooltip when the next symbol has nothing to say", async () => {
      timers.enable({ apis: ["setTimeout"] });
      // Moving off a symbol onto one no provider answers for — a bracket, a
      // comma — is the pointer leaving, and leaving is the hide delay's to
      // time. An empty answer used to retire the tooltip there and then,
      // which a short show delay turned into an instant disappearance.
      lumine.config.set("hover.showDelay", 1);
      lumine.config.set("hover.hideDelay", 500);
      editor.setText("add and more\n");
      addHoverProvider(async (_editor, point) =>
        point.column <= 3
          ? {
              range: [
                [0, 0],
                [0, 3],
              ],
              contents: { kind: "markdown", value: "docs" },
            }
          : null,
      );

      movePointerTo(pixelFor([0, 1]));
      timers.tick(1);
      await microtasks();
      assert.equal(overlayDecorations(editor).length, 1);

      movePointerTo(pixelFor([0, 8]));
      timers.tick(1);
      await microtasks();
      assert.equal(overlayDecorations(editor).length, 1);

      timers.tick(499);
      assert.equal(overlayDecorations(editor).length, 0);
    });

    it("stacks what every provider has to say, the highest priority first", async () => {
      // A word can be both wrong and worth explaining. Priority decides the
      // order of the sections, not which of them is heard.
      const documentation = addHoverProvider(async () => ({
        range: [
          [0, 0],
          [0, 3],
        ],
        contents: { kind: "markdown", value: "Adds two numbers." },
      }));
      documentation.priority = 2;
      const diagnostic = addHoverProvider(async () => ({
        range: [
          [0, 0],
          [0, 3],
        ],
        contents: { kind: "markdown", value: "unused variable" },
      }));
      diagnostic.priority = 100;

      editor.setCursorBufferPosition([0, 1]);
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();

      const sections = overlayItem(editor).querySelectorAll(".context-help-section");
      assert.equal(sections.length, 2);
      assert.ok(sections[0].textContent.includes("unused variable"));
      assert.ok(sections[1].textContent.includes("Adds two numbers."));
    });

    it("mounts an element a provider built for itself", async () => {
      // Not every answer is prose: a linter message carries a severity and a
      // rule name that markdown would flatten into text.
      const built = document.createElement("div");
      built.classList.add("provider-built");
      built.textContent = "a message";
      addHoverProvider(async () => ({ contents: { render: () => built } }));

      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();

      const item = overlayItem(editor);
      assert.equal(item.querySelector(".provider-built"), built);
      // The popover drops its prose padding for a section that lays out its own.
      assert.ok(
        item.querySelector(".context-help-section").classList.contains("context-help-provided"),
      );
    });

    it("uses a separate horizontal scrollbar for a wide provider code block", async () => {
      const pre = document.createElement("pre");
      pre.style.cssText = "width: 160px; white-space: pre; overflow: auto";
      pre.textContent = "example".repeat(100);
      addHoverProvider(async () => ({ contents: { render: () => pre } }));
      await mainModule.overlayManager.showHoverOverlay(editor, new Point(0, 0));
      const item = overlayItem(editor);
      editorView.getComponent().updateSync();
      await waitForFrames(() => pre.classList.contains("lumine-scrollport"), { frames: 30 });
      const selector = ".horizontal.is-scrollable > .scrollbar-thumb";
      await waitForFrames(() => item.querySelector(selector)?.getClientRects().length, {
        frames: 30,
      });
      const thumb = item.querySelector(selector);
      assert.equal(getComputedStyle(thumb).cursor, "default");
      thumb.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 50 }));
      assert.ok(pre.scrollLeft > 0);
      assert.ok(item.querySelector(".hover-overlay-view").scrollLeft === 0);
      mainModule.overlayManager.unmountOverlay();
      await frames();
      assert.equal(pre.classList.contains("lumine-scrollport"), false);
    });

    for (const split of ["splitRight", "splitDown"]) {
      it(`takes pointer input above the pane divider after ${split}`, async () => {
        const workspace = lumine.workspace.getElement();
        const previousStyle = workspace.style.cssText;
        workspace.style.cssText = "position:fixed;inset:0;width:560px;height:220px";
        const pane = lumine.workspace.paneForItem(editor);
        const other = pane[split]({ activate: false });
        disposables.add(
          new Disposable(() => {
            other.destroy();
            workspace.style.cssText = previousStyle;
          }),
        );
        const handle = pane.getElement().nextElementSibling;
        editor.setText(" ".repeat(16) + "add");
        editor.setCursorBufferPosition([0, 16]);
        await frames();
        addHoverProvider(async () => ({
          contents: { kind: "plaintext", value: "Documentation for add. ".repeat(100) },
        }));
        await mainModule.overlayManager.showHoverOverlay(editor, editor.getCursorBufferPosition());
        const item = overlayItem(editor);
        // Leave part of each divider exposed beside the popup.
        item.style.width = "240px";
        await frames(4);
        const box = item.getBoundingClientRect();
        const divider = handle.getBoundingClientRect();
        const x = split === "splitRight" ? divider.left : box.left + 30;
        const y = split === "splitDown" ? divider.top : box.top + 40;
        assert.equal(item.contains(document.elementFromPoint(x, y)), true);
        const outside =
          split === "splitRight"
            ? document.elementFromPoint(x, divider.top + 5)
            : document.elementFromPoint(divider.right - 5, y);
        assert.equal(outside, handle);
        mainModule.overlayManager.unmountOverlay();
        editorView.getComponent().updateSync();
        assert.equal(document.elementFromPoint(x, y), handle);
      });
    }

    it("spaces the next element after a provider's pre while preserving separator spacing", async () => {
      const built = document.createElement("div");
      built.innerHTML = `
        <section>
          <pre>Example</pre>
          <!-- Comments are skipped when finding an element's next sibling. -->
          <p>Documentation</p>
          <p>More documentation</p>
          <pre>Another example</pre>
          <hr>
          <pre>Last block</pre>
        </section>
      `;
      addHoverProvider(async () => ({ contents: { render: () => built } }));

      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      editorView.getComponent().updateSync();

      const paragraph = built.querySelector("p");
      const separator = built.querySelector("hr");
      assert.deepEqual(Array.from(built.querySelectorAll(".hover-after-pre")), [
        paragraph,
        separator,
      ]);
      assert.ok(
        isCloseTo(
          Number.parseFloat(getComputedStyle(paragraph).marginTop),
          Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 2,
        ),
      );
      const separatorStyle = getComputedStyle(separator);
      assert.ok(
        isCloseTo(
          Number.parseFloat(separatorStyle.marginTop),
          Number.parseFloat(separatorStyle.fontSize) * 0.6,
        ),
      );

      paragraph.classList.remove("hover-after-pre");
      assert.equal(
        getComputedStyle(paragraph).marginTop,
        getComputedStyle(paragraph.nextElementSibling).marginTop,
      );
    });

    it("preserves tooltip scrolling, prose padding, plain-text breaks and overlay colors", async () => {
      addHoverProvider(async () => ({
        contents: { kind: "markdown", value: "```text\nexample\n```\n\nDocumentation." },
      }));
      addHoverProvider(async () => ({
        contents: { kind: "plaintext", value: "First line\nSecond line" },
      }));
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      const item = overlayItem(editor);
      item.style.setProperty("--overlay-border-color", "rgb(10, 20, 30)");
      item.style.setProperty("--overlay-background-color", "rgb(240, 250, 255)");
      item.style.setProperty("--overlay-documentation-background-color", "rgb(220, 230, 240)");
      item.style.setProperty("--tool-panel-background-color", "rgb(40, 50, 60)");
      item.style.setProperty("--ui-spacing", "12px");
      editorView.getComponent().updateSync();
      const content = item.querySelector(".context-help-content");
      const toolbar = item.querySelector(".hover-toolbar");
      const sections = item.querySelectorAll(".context-help-section");
      assert.equal(getComputedStyle(item).backgroundColor, "rgb(220, 230, 240)");
      assert.equal(getComputedStyle(toolbar).backgroundColor, "rgb(220, 230, 240)");
      const wrapper = item.closest("lumine-overlay");
      const arrowFill =
        wrapper.dataset.overlayPosition === "above" ? "borderTopColor" : "borderBottomColor";
      assert.equal(getComputedStyle(item, "::after")[arrowFill], "rgb(220, 230, 240)");
      assert.equal(getComputedStyle(toolbar).position, "absolute");
      assert.equal(item.offsetHeight, content.offsetHeight + 2);
      assert.equal(getComputedStyle(content).overflowY, "auto");
      assert.equal(getComputedStyle(content).maxHeight, "300px");
      assert.equal(getComputedStyle(content).userSelect, "text");
      assert.equal(getComputedStyle(sections[0]).paddingTop, "6px");
      assert.equal(getComputedStyle(sections[0]).paddingLeft, "12px");
      assert.equal(getComputedStyle(sections[1]).borderTopColor, "rgb(10, 20, 30)");
      assert.equal(
        getComputedStyle(content.querySelector("lumine-text-editor")).borderTopColor,
        "rgb(10, 20, 30)",
      );
      assert.equal(
        getComputedStyle(content.querySelector(".context-help-plaintext")).whiteSpace,
        "pre-wrap",
      );
    });

    it("asks about the row when the pointer rests on the gutter", async (t) => {
      timers.enable({ apis: ["setTimeout"] });
      const hover = t.mock.fn(async () => null);
      const hoverGutter = t.mock.fn(async () => ({
        contents: { kind: "markdown", value: "two problems on this line" },
      }));
      const provider = addHoverProvider(hover);
      provider.getGutterHelp = hoverGutter;

      // Tall enough for the second row to be reachable: the component clamps
      // a mouse event into its scroll container, and a spec editor is short.
      editorView.style.height = "100px";
      editorView.getComponent().measureDimensions();
      editorView.getComponent().updateSync();

      const gutterContainer = editorView.querySelector(".gutter-container");
      const gutter = gutterContainer.getBoundingClientRect();
      const lines = editorView.querySelector(".lines").getBoundingClientRect();
      // Dispatched on the gutter, because what marks a pointer event as a
      // gutter event is where it landed, not where it was heard.
      gutterContainer.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: gutter.left + gutter.width / 2,
          clientY: lines.top + pixelFor([1, 0]).top,
        }),
      );
      timers.tick(showDelay);
      await microtasks();

      // The row is the question, so the position-based method is not asked at
      // a column the pointer never rested on.
      assert.equal(hover.mock.callCount(), 0);
      assert.ok(hoverGutter.mock.callCount() > 0);
      assert.equal(hoverGutter.mock.calls.at(-1).arguments[1], 1);
      assert.equal(overlayDecorations(editor).length, 1);

      // An answer without a range stands for the whole row, so the highlight
      // covers the line and the pointer can travel along it.
      const highlight = editor
        .getHighlightDecorations()
        .find((d) => d.getProperties().class === "hover-highlight-region");
      assert.equal(
        highlight
          .getMarker()
          .getBufferRange()
          .isEqual([
            [1, 0],
            [1, editor.lineTextForBufferRow(1).length],
          ]),
        true,
      );
    });

    it("renders fenced code blocks as embedded read-only editors and destroys them on dismiss", async () => {
      addHoverProvider(async () => ({
        contents: { kind: "markdown", value: "```js\nlet x = 1;\n```\n\nSome docs." },
      }));
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();

      const item = overlayItem(editor);
      assert.notEqual(item, null);
      const embedded = item.querySelector("lumine-text-editor");
      assert.notEqual(embedded, null);
      const model = embedded.getModel();
      assert.equal(model.getText(), "let x = 1;");
      assert.ok(item.textContent.includes("Some docs."));

      lumine.commands.dispatch(editorView, "hover:dismiss");
      assert.equal(model.isDestroyed(), true);
    });

    it("sizes the tooltip to a code block when the answer is nothing else", async () => {
      // The overlay is as wide as what it holds, and an answer that is one
      // fenced signature holds a single embedded editor: it has to report its
      // own width or the tooltip collapses to its padding.
      addHoverProvider(async () => ({
        contents: { kind: "markdown", value: "```js\nfunction addTwoNumbers(a, b) {}\n```" },
      }));
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();

      // The overlay reaches the DOM on the editor's next render, and the code
      // block measures itself the moment it lands there.
      const item = overlayItem(editor);
      editorView.getComponent().updateSync();
      assert.equal(item.isConnected, true);
      assert.ok(item.getBoundingClientRect().width > 100);
    });

    it("passes wheel events from a short code block and tooltip padding to the editor and dismisses", async (t) => {
      addHoverProvider(async () => ({
        contents: { kind: "markdown", value: "```js\nlet x = 1;\n```" },
      }));
      const editorWheel = t.mock.fn();
      editorView.addEventListener("wheel", editorWheel);
      disposables.add(new Disposable(() => editorView.removeEventListener("wheel", editorWheel)));
      for (const targetKind of ["code", "content", "padding"]) {
        lumine.commands.dispatch(editorView, "hover:toggle");
        await microtasks();

        const item = overlayItem(editor);
        const embedded = item.querySelector("lumine-text-editor");
        editorView.getComponent().updateSync();
        embedded.getComponent().updateSync();
        editorView.getComponent().updateSync();
        await frames(3);
        const code = embedded.querySelector(".line");
        assert.notEqual(code, null);
        assert.equal(code.textContent, "let x = 1;");
        assert.equal(getComputedStyle(item).visibility, "visible");

        const targets = { code, content: item.querySelector(".hover-overlay-view"), padding: item };
        editorWheel.mock.resetCalls();
        targets[targetKind].dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 }),
        );
        assert.equal(editorWheel.mock.callCount(), 1);
        assert.equal(overlayItem(editor), null);
      }
    });

    it("sizes an embedded code editor when global soft wrap is enabled", async () => {
      const previousSoftWrap = lumine.config.get("editor.softWrap");
      lumine.config.set("editor.softWrap", true);
      disposables.add(new Disposable(() => lumine.config.set("editor.softWrap", previousSoftWrap)));
      const code = "function wrappedHoverCode(a, b) {}";
      addHoverProvider(async () => ({
        contents: { kind: "markdown", value: `\`\`\`js\n${code}\n\`\`\`` },
      }));

      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();

      const item = overlayItem(editor);
      const embedded = item.querySelector("lumine-text-editor");
      const model = embedded.getModel();
      assert.equal(model.isSoftWrapped(), true);
      assert.equal(model.displayLayer.softWrapColumn, model.unwrappedLineLengthLimit);
      assert.equal(model.getScreenLineCount(), 1);
      assert.equal(model.lineTextForScreenRow(0), code);
      embedded.getComponent().updateSync();
      assert.ok(item.getBoundingClientRect().width > 100);
    });

    it("renders plaintext contents literally and keeps raw HTML in markdown as text", async () => {
      const plainProvider = addHoverProvider(async () => ({
        contents: { kind: "plaintext", value: "a < b & c" },
      }));
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      assert.equal(
        overlayItem(editor).querySelector(".context-help-plaintext").textContent,
        "a < b & c",
      );
      lumine.commands.dispatch(editorView, "hover:dismiss");

      addHoverProvider(async () => ({
        contents: { kind: "markdown", value: "Mentions <pre> tags in prose." },
      }));
      // The first registered provider answers null so the second one is asked.
      plainProvider.getHelp = async () => null;
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      const item = overlayItem(editor);
      assert.equal(item.querySelector("pre"), null);
      assert.ok(item.textContent.includes("<pre>"));
    });

    it("shows nothing when every provider answers null", async (t) => {
      const hover = t.mock.fn(async () => null);
      addHoverProvider(hover);
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      assert.ok(hover.mock.callCount() > 0);
      assert.equal(overlayDecorations(editor).length, 0);
      assert.equal(editorView.classList.contains("hover-active"), false);
    });
  });

  for (const type of ["hover", "signature-help"]) {
    describe(`${type} placement and scrolling`, () => {
      let item;
      let content;
      let editorWheel;

      beforeEach(async (t) => {
        const documentation = "Scrolling documentation.\n\n".repeat(50);
        if (type === "hover") {
          addHoverProvider(async () => ({
            contents: { kind: "plaintext", value: documentation },
          }));
        } else {
          const help = structuredClone(SIGNATURE_HELP);
          help.signatures[0].parameters[0].documentation = documentation;
          addSignatureProvider({ getSignature: async () => help });
        }
        lumine.commands.dispatch(
          editorView,
          `hover:toggle${type === "hover" ? "" : "-signature-help"}`,
        );
        await microtasks();

        item = overlayItem(editor);
        content = item.querySelector(".hover-overlay-view");
        content.style.maxHeight = "40px";
        editorView.getComponent().updateSync();
        await frames(3);
        assert.equal(item.isConnected, true);
        assert.equal(getComputedStyle(item).visibility, "visible");
        assert.ok(content.scrollHeight > content.clientHeight);

        editorWheel = t.mock.fn();
        editorView.addEventListener("wheel", editorWheel);
        disposables.add(new Disposable(() => editorView.removeEventListener("wheel", editorWheel)));
      });

      function wheel(deltaY, deltaX = 0, target = content.firstElementChild) {
        editorWheel.mock.resetCalls();
        const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY, deltaX });
        target.dispatchEvent(event);
        return event;
      }

      it("prefers placement above the source", () => {
        const properties = overlayDecorations(editor)[0].getProperties();
        assert.equal(properties.side, "above");
        assert.equal(properties.lockSide, true);
      });

      it("highlights the shared scrollbar thumb under the pointer and removes it on dismissal", async () => {
        // The spec workspace has zero height by default, so Chromium would
        // hit the document body even with the tooltip in the viewport.
        const workspace = lumine.workspace.getElement();
        const previousHeight = workspace.style.height;
        workspace.style.height = "100vh";
        disposables.add(new Disposable(() => (workspace.style.height = previousHeight)));
        const { ipcRenderer } = require("electron");
        const move = (x, y) =>
          ipcRenderer.invoke("lumine:window", "sendInputEvent", { type: "mouseMove", x, y });
        const selector =
          ":scope > .lumine-scrollbar-overlay.is-gutter > .vertical.is-scrollable > .scrollbar-thumb";
        await waitForFrames(() => item.querySelector(selector)?.getClientRects().length, {
          frames: 30,
          description: "scrollbar",
        });
        const thumb = item.querySelector(selector);
        const rect = thumb.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        assert.equal(getComputedStyle(thumb).cursor, "default");
        assert.equal(getComputedStyle(content).userSelect, "text");
        item.style.setProperty("--scrollbar-color-editor-hover", "rgb(10, 20, 30)");
        try {
          await move(x - 30, y);
          await waitForFrames(() => !thumb.matches(":hover"), { frames: 30 });
          assert.notEqual(getComputedStyle(thumb).backgroundColor, "rgb(10, 20, 30)");
          await move(x, y);
          await waitForFrames(() => thumb.matches(":hover"), {
            frames: 30,
            description: "pointer over thumb",
          });
          assert.equal(getComputedStyle(thumb).backgroundColor, "rgb(10, 20, 30)");
          wheel(20, 0, thumb);
          assert.ok(content.scrollTop > 0);
          assert.equal(editorWheel.mock.callCount(), 0);
          assert.equal(overlayItem(editor), item);
          lumine.commands.dispatch(editorView, "hover:dismiss");
          await frames();
          assert.equal(item.querySelector(".lumine-scrollbar-overlay"), null);
          assert.equal(content.classList.contains("lumine-scrollport"), false);
        } finally {
          await move(1, 1);
        }
      });

      it("keeps its initial side while open and chooses again after reopening", async (t) => {
        lumine.commands.dispatch(editorView, "hover:dismiss");
        const component = editorView.getComponent();
        let contentTop = 0;
        t.mock.method(
          component.refs.content,
          "getBoundingClientRect",
          () => new DOMRect(100, contentTop, 500, 500),
        );
        t.mock.method(component, "getWindowInnerHeight", () => 2000);

        async function openOverlay() {
          lumine.commands.dispatch(
            editorView,
            `hover:toggle${type === "hover" ? "" : "-signature-help"}`,
          );
          await microtasks();
          component.updateSync();
          await frames(3);
          return overlayItem(editor);
        }

        const firstItem = await openOverlay();
        const firstWrapper = firstItem.closest("lumine-overlay");
        assert.equal(firstWrapper.dataset.overlayPosition, "below");

        // Moving the source down leaves enough room above. The current overlay
        // follows its source while keeping the side it initially selected.
        contentTop = 700;
        assert.ok(firstItem.offsetHeight < contentTop);
        component.updateSync();
        await frames(3);
        assert.equal(overlayItem(editor), firstItem);
        assert.equal(firstWrapper.dataset.overlayPosition, "below");

        lumine.commands.dispatch(editorView, "hover:dismiss");
        const reopenedItem = await openOverlay();
        assert.notEqual(reopenedItem, firstItem);
        assert.equal(reopenedItem.closest("lumine-overlay").dataset.overlayPosition, "above");
      });

      it("keeps wheel events inside a vertically scrollable overlay, including at its boundaries", () => {
        for (const [scrollTop, deltaY, deltaX] of [
          [0, -100, 0],
          [10, 100, 0],
          [content.scrollHeight, 100, 0],
          [0, 0, 100],
        ]) {
          content.scrollTop = scrollTop;
          assert.equal(wheel(deltaY, deltaX).defaultPrevented, false);
          assert.equal(editorWheel.mock.callCount(), 0);
        }
        assert.equal(overlayItem(editor), item);
      });

      it("keeps wheel events inside an overlay with only horizontal scrolling", () => {
        const wide = document.createElement("div");
        wide.style.width = "400px";
        wide.style.height = "10px";
        content.replaceChildren(wide);
        content.style.width = "100px";
        content.style.height = "40px";
        content.style.maxHeight = "none";
        content.style.overflowX = "auto";
        content.style.overflowY = "hidden";
        assert.ok(content.scrollWidth > content.clientWidth);
        assert.equal(content.scrollHeight, content.clientHeight);

        for (const [scrollLeft, deltaY, deltaX] of [
          [0, 0, -100],
          [10, 0, 100],
          [content.scrollWidth, 0, 100],
          [0, 100, 0],
        ]) {
          content.scrollLeft = scrollLeft;
          assert.equal(wheel(deltaY, deltaX).defaultPrevented, false);
          assert.equal(editorWheel.mock.callCount(), 0);
        }
        assert.equal(overlayItem(editor), item);
      });

      it("dismisses on an editor wheel event even when the viewport cannot move", () => {
        editorView.setScrollTop(0);
        editorView.getComponent().updateSync();
        wheel(-100, 0, editorView);
        assert.ok(editorView.getScrollTop() === 0);
        assert.equal(editorWheel.mock.callCount(), 1);
        assert.equal(overlayItem(editor), null);
      });

      it("dismisses when the mouse wheel targets another surface", () => {
        const outside = document.createElement("div");
        globalThis.attachToDOM(outside);
        wheel(100, 0, outside);
        assert.equal(editorWheel.mock.callCount(), 0);
        assert.equal(overlayItem(editor), null);
      });

      it("passes the wheel to the editor and dismisses when the panel no longer has scrollable content", () => {
        wheel(100);
        assert.equal(editorWheel.mock.callCount(), 0);
        assert.equal(overlayItem(editor), item);

        content.replaceChildren(document.createTextNode("Short documentation."));
        assert.equal(content.scrollHeight, content.clientHeight);
        assert.equal(content.scrollWidth, content.clientWidth);
        wheel(100, 0, content);
        assert.equal(editorWheel.mock.callCount(), 1);
        assert.equal(overlayItem(editor), null);
      });

      it("blocks wheel events over padding and siblings when a descendant can scroll", () => {
        const scroller = document.createElement("div");
        scroller.style.height = "25px";
        scroller.style.width = "100px";
        scroller.style.overflowY = "auto";
        const tall = document.createElement("div");
        tall.style.height = "100px";
        scroller.appendChild(tall);
        const sibling = document.createElement("div");
        sibling.textContent = "Short documentation.";
        content.replaceChildren(scroller, sibling);
        content.style.maxHeight = "none";
        assert.equal(content.scrollHeight, content.clientHeight);
        assert.equal(content.scrollWidth, content.clientWidth);
        assert.ok(scroller.scrollHeight > scroller.clientHeight);

        for (const target of [tall, sibling, content, item]) {
          for (const [scrollTop, deltaY] of [
            [0, -100],
            [scroller.scrollHeight, 100],
          ]) {
            scroller.scrollTop = scrollTop;
            assert.equal(wheel(deltaY, 0, target).defaultPrevented, false);
            assert.equal(editorWheel.mock.callCount(), 0);
          }
        }
        assert.equal(overlayItem(editor), item);

        scroller.style.overflowY = "hidden";
        wheel(100, 0, sibling);
        assert.equal(editorWheel.mock.callCount(), 1);
        assert.equal(overlayItem(editor), null);
      });

      it("passes wheel events when overflowing content is clipped rather than scrollable", () => {
        content.style.overflow = "hidden";
        assert.ok(content.scrollHeight > content.clientHeight);
        wheel(100);
        assert.equal(editorWheel.mock.callCount(), 1);
        assert.equal(overlayItem(editor), null);
      });

      for (const hiddenTarget of ["scroller", "wrapper"]) {
        it(`passes the wheel and dismisses while a descendant ${hiddenTarget} is hidden`, () => {
          const wrapper = document.createElement("div");
          const scroller = document.createElement("div");
          scroller.style.height = "25px";
          scroller.style.width = "100px";
          scroller.style.overflowY = "auto";
          const tall = document.createElement("div");
          tall.style.height = "100px";
          scroller.appendChild(tall);
          wrapper.appendChild(scroller);
          const sibling = document.createElement("div");
          sibling.textContent = "Short documentation.";
          content.replaceChildren(wrapper, sibling);
          content.style.maxHeight = "none";
          assert.equal(content.scrollHeight, content.clientHeight);
          assert.equal(content.scrollWidth, content.clientWidth);
          assert.ok(scroller.scrollHeight > scroller.clientHeight);

          assert.equal(wheel(100, 0, sibling).defaultPrevented, false);
          assert.equal(editorWheel.mock.callCount(), 0);
          assert.equal(overlayItem(editor), item);

          const hiddenNode = hiddenTarget === "wrapper" ? wrapper : scroller;
          hiddenNode.style.visibility = "hidden";
          assert.equal(getComputedStyle(scroller).visibility, "hidden");
          wheel(100, 0, sibling);
          assert.equal(editorWheel.mock.callCount(), 1);
          assert.equal(overlayItem(editor), null);
        });
      }
    });
  }

  describe("signature help", () => {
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

      assert.deepEqual(
        read.mock.calls.map((call) => call.arguments),
        [[new Range([0, 4], [0, 5])]],
      );
      assert.equal(snapshot.mock.callCount(), 0);
      assert.deepEqual(
        provider.getSignature.mock.calls.map((call) => call.arguments),
        [
          [
            editor,
            new Point(0, 5),
            {
              triggerKind: 2,
              triggerCharacter: ")",
              isRetrigger: false,
            },
          ],
        ],
      );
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
});
