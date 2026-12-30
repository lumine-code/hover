const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");

describe("shared hover tracing and window-local presentations", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, providerLease, serviceLease, service;
  const result = {
    signatures: [{ label: "call(value)", parameters: [{ label: "value" }] }],
    activeSignature: 0,
    activeParameter: 0,
  };
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("status-bar");
    main = (await lumine.packages.activatePackage("hover")).mainModule;
    lumine.config.set("hover.statusBar", true);
  });
  afterEach(async () => {
    serviceLease?.dispose();
    serviceLease = service = null;
    providerLease?.dispose();
    providerLease = null;
    await lumine.packages.deactivatePackage("hover");
    await lumine.workspace.discardEditorWindows();
  });

  function consumeHoverService() {
    serviceLease = lumine.packages.serviceHub.consume("hover", "^1.0.0", (value) => {
      service = value;
      return new Disposable(() => (service = null));
    });
  }

  it("uses the supplied editor's presentation for both service operations", async (t) => {
    consumeHoverService();
    const workspace = lumine.workspace;
    const first = await workspace.open();
    first.setText("call(value)");
    const extra = await workspace.openEditorWindow({ show: false });
    const second = workspace.buildTextEditor();
    second.setText("call(value)");
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });

    const local = main.overlayManager;
    const remote = main.getManager(extra);
    const localHover = t.mock.method(local, "showHoverOverlay", () => {});
    const remoteHover = t.mock.method(remote, "showHoverOverlay", async () => {});
    await service.toggle(second);
    assert.deepEqual(globalThis.callArgs(remoteHover), [
      [second, second.getCursorBufferPosition()],
    ]);
    assert.equal(localHover.mock.callCount(), 0);

    const provider = {
      getSignature: t.mock.fn(async () => result),
    };
    providerLease = main.consumeHoverSignature(provider);
    await service.toggleSignatureHelp(first);
    await service.toggleSignatureHelp(second);
    assert.deepEqual(
      globalThis.callArgs(provider.getSignature).map(([editor]) => editor),
      [first, second],
    );
    assert.equal(remote.overlayEditor, second);
    assert.equal(local.overlayEditor, first);
    await service.toggleSignatureHelp(second);
    assert.equal(remote.overlayElement, null);
    assert.equal(local.overlayEditor, first);
  });

  it("retires the service with its activation and publishes a new instance", async (t) => {
    consumeHoverService();
    const editor = await lumine.workspace.open();
    const retired = service;
    await lumine.packages.deactivatePackage("hover");
    assert.equal(service, null);
    assert.equal(retired.toggle(editor), undefined);
    main = (await lumine.packages.activatePackage("hover")).mainModule;
    assert.notEqual(service, retired);
    const showHover = t.mock.method(main.overlayManager, "showHoverOverlay", async () => {});
    assert.equal(retired.toggle(editor), undefined);
    assert.equal(retired.toggleSignatureHelp(editor), undefined);
    assert.equal(showHover.mock.callCount(), 0);
    await service.toggle(editor);
    assert.deepEqual(globalThis.callArgs(showHover), [[editor, editor.getCursorBufferPosition()]]);
  });

  it("shares trace while keeping signature overlays, selection and dismissal local", async (t) => {
    const workspace = lumine.workspace;
    const first = await workspace.open();
    first.setText("call(value)");
    const extra = await workspace.openEditorWindow({ show: false });
    const second = workspace.buildTextEditor();
    second.setText("call(value)");
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    const provider = {
      getSignature: t.mock.fn(async () => result),
    };
    providerLease = main.consumeHoverSignature(provider);
    const local = main.overlayManager,
      remote = main.getManager(extra);
    assert.equal(local.signatureRegistry, remote.signatureRegistry);
    await lumine.commands.dispatch(first.getElement(), "hover:toggle-signature-help");
    await lumine.commands.dispatch(second.getElement(), "hover:toggle-signature-help");
    assert.equal(provider.getSignature.mock.callCount(), 2);
    assert.equal(local.overlayEditor, first);
    assert.equal(remote.overlayEditor, second);
    assert.equal(remote.overlayElement.ownerDocument, extra.getDocument());
    const range = extra.getDocument().createRange();
    range.selectNodeContents(remote.overlayElement.querySelector("code"));
    const selection = extra.getDocument().defaultView.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    assert.equal(remote.overlaySelection(), selection);
    assert.equal(remote.overlaySelection().toString(), "call(value)");
    assert.equal(local.overlaySelection(), null);
    await lumine.commands.dispatch(extra.getElement(), "hover:toggle-trace");
    assert.equal(local.trace, false);
    assert.equal(remote.trace, false);
    assert.equal(remote.traceStatusElement.ownerDocument, extra.getDocument());
    await lumine.commands.dispatch(second.getElement(), "hover:dismiss");
    assert.equal(remote.overlayElement, null);
    assert.notEqual(local.overlayElement, null);
    await workspace.detachPane(workspace.paneForItem(first), { window: extra });
    assert.equal(local.overlayElement, null);
    await workspace.closeEditorWindow(extra);
    assert.equal(main.managers.has(extra), false);
    assert.equal(remote.disposed, true);
  });
  it("synchronizes every icon and gives future windows the current workspace mode", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const local = main.overlayManager;
    const remote = main.getManager(extra);
    remote.traceStatusElement.click();
    assert.equal(main.trace, false);
    assert.equal(local.trace, false);
    assert.equal(remote.trace, false);
    assert.equal(local.traceStatusElement.getAttribute("aria-pressed"), "false");
    assert.equal(remote.traceStatusElement.getAttribute("aria-pressed"), "false");
    assert.equal(lumine.config.get("hover.trace"), true);
    const future = await workspace.openEditorWindow({ show: false });
    const futureManager = main.getManager(future);
    assert.equal(futureManager.trace, false);
    assert.equal(futureManager.traceStatusElement.classList.contains("active"), false);
    futureManager.traceStatusElement.dispatchEvent(
      new (future.getDOMWindow().KeyboardEvent)("keydown", { key: " ", bubbles: true }),
    );
    for (const manager of main.managers.values()) {
      assert.equal(manager.trace, true);
      assert.equal(manager.traceStatusElement.getAttribute("aria-pressed"), "true");
    }
    await workspace.closeEditorWindow(extra);
    local.traceStatusElement.click();
    assert.equal(local.trace, false);
    assert.equal(futureManager.trace, false);
    lumine.config.set("hover.trace", false);
    lumine.config.set("hover.trace", true);
    assert.equal(local.trace, true);
    assert.equal(futureManager.trace, true);
  });
  it("does not let a retired presentation toggle the replacement workspace mode", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const retired = main.getManager(extra);
    const retiredToggle = retired.onToggleTrace;
    await lumine.packages.deactivatePackage("hover");
    main = (await lumine.packages.activatePackage("hover")).mainModule;
    assert.equal(main.trace, true);
    retiredToggle();
    retired.toggleTrace();
    assert.equal(main.trace, true);
    assert.equal(main.overlayManager.trace, true);
    assert.equal(main.getManager(extra).trace, true);
  });

  it("places the first visible frame and resizes against both window edges", async () => {
    const editor = await lumine.workspace.open();
    const workspace = lumine.workspace.getElement();
    const previous = workspace.style.cssText;
    workspace.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh";
    const view = editor.getElement();
    const component = view.getComponent();
    const manager = main.overlayManager;
    const frame = () => new Promise(requestAnimationFrame);
    try {
      editor.setSoftWrapped(false);
      editor.setText("x".repeat(300));
      await frame();
      const character = editor.getDefaultCharWidth();
      const middle = Math.floor(view.getWidth() / (2 * character));
      assert.ok(middle > 10, "The fixture must have room for the tooltip");
      for (const column of [middle, 0, middle * 2 - 5]) {
        editor.setCursorBufferPosition([0, column]);
        component.updateSync();
        const point = editor.getCursorScreenPosition();
        const anchor =
          view.querySelector(".lines").getBoundingClientRect().left +
          component.pixelPositionForScreenPosition(point).left;
        const element = document.createElement("div");
        element.className = "hover-overlay-view-container";
        element.textContent = "Documentation";
        element.style.width = "240px";
        manager.mountOverlay(editor, null, [0, column], element, {
          type: "hover",
          highlight: false,
        });
        component.updateSync();
        const wrapper = element.closest("lumine-overlay");
        const checkPlacement = () => {
          assert.equal(getComputedStyle(element).visibility, "visible");
          const box = element.getBoundingClientRect();
          assert.ok(box.width > 0 && box.height > 0);
          const margin = Math.round(character / 2 - box.width / 4);
          const left = Math.max(0, Math.min(innerWidth - box.width, anchor + margin));
          assert.ok(Math.abs(box.left - left) <= 1, `Expected left ${left}, got ${box.left}`);
          const offset = parseFloat(wrapper.style.getPropertyValue("--overlay-anchor-offset"));
          assert.ok(
            Math.abs(box.left + offset - anchor) <= 1,
            `Arrow at ${box.left} + ${offset}, source at ${anchor} for width ${box.width}`,
          );
          return [box.left, box.top, box.width, box.height];
        };
        const first = checkPlacement();
        await frame();
        assert.deepEqual(checkPlacement(), first);
        if (column === middle) {
          const box = element.getBoundingClientRect();
          const y = box.top + box.height / 2;
          assert.ok(element.contains(document.elementFromPoint(box.left + 5, y)));
          assert.ok(
            !wrapper.contains(document.elementFromPoint(box.right + 5, y)),
            "The shifted panel must not intercept clicks beyond its right edge",
          );
        }
        for (const width of [321, 180, 407]) {
          // A frame callback can run before Chromium delivers this resize.
          // Sample after Core has placed the overlay, still before paint.
          const resized = new Promise((resolve) => {
            const observer = new ResizeObserver(() => {
              observer.disconnect();
              resolve();
            });
            observer.observe(wrapper);
          });
          element.style.width = width + "px";
          // The margin must follow the new size during layout, before any observer runs.
          assert.equal(
            parseFloat(getComputedStyle(element).marginLeft),
            Math.round(character / 2 - element.getBoundingClientRect().width / 4),
          );
          await resized;
          checkPlacement();
          await frame();
        }
        manager.unmountOverlay();
        component.updateSync();
      }
    } finally {
      manager.unmountOverlay();
      workspace.style.cssText = previous;
    }
  });

  it("retires the detached window's hover when its source pane returns", async () => {
    const editor = await lumine.workspace.open();
    editor.setText("hover");
    const extra = await lumine.workspace.detachItem(editor);
    const manager = main.getManager(extra);
    const element = extra.getDocument().createElement("div");
    element.className = "hover-overlay-view-container";
    element.textContent = "Pending hover";
    manager.mountOverlay(editor, null, [0, 0], element, { type: "hover", highlight: false });
    await lumine.workspace.attachWindow(extra);
    assert.equal(manager.overlayElement, null);
    await new Promise(requestAnimationFrame);
    assert.ok(!element.isConnected, "A retired tooltip must not reappear in the original window");
    assert.equal(editor.getElement().classList.contains("hover-active"), false);
  });
});
