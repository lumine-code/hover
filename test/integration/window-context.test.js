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
    assert.deepEqual(
      remoteHover.mock.calls.map((call) => call.arguments),
      [[second, second.getCursorBufferPosition()]],
    );
    assert.equal(localHover.mock.callCount(), 0);

    const provider = {
      getSignature: t.mock.fn(async () => result),
    };
    providerLease = main.consumeHoverSignature(provider);
    await service.toggleSignatureHelp(first);
    await service.toggleSignatureHelp(second);
    assert.deepEqual(
      provider.getSignature.mock.calls.map((call) => call.arguments).map(([editor]) => editor),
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
    assert.deepEqual(
      showHover.mock.calls.map((call) => call.arguments),
      [[editor, editor.getCursorBufferPosition()]],
    );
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

  it("coalesces hover measurement and waits for the latest placement before revealing", async (t) => {
    const editor = await lumine.workspace.open();
    editor.setText("hover");
    const manager = main.overlayManager;
    const { domWindow } = manager;
    const frames = [];
    const request = t.mock.method(domWindow, "requestAnimationFrame", (callback) =>
      frames.push(callback),
    );
    let align;
    const observer = { observe: t.mock.fn(), disconnect: t.mock.fn() };
    t.mock.method(domWindow, "ResizeObserver", function (callback) {
      align = callback;
      return observer;
    });
    const reflow = t.mock.method(editor.getElement().getComponent(), "scheduleUpdate", () => {});
    const element = manager.document.createElement("div");
    let width = 80;
    Object.defineProperty(element, "offsetWidth", { get: () => width });
    manager.mountOverlay(editor, null, [0, 0], element, { type: "hover", highlight: false });

    try {
      assert.deepEqual(
        observer.observe.mock.calls.map((call) => call.arguments),
        [[element]],
      );
      align();
      width = 120;
      align();
      assert.equal(request.mock.callCount(), 1);
      frames[0](1);

      width = 160;
      align();
      assert.equal(request.mock.callCount(), 2);
      frames[1](2);
      assert.equal(element.style.visibility, "hidden");
      // Animated provider content can keep changing width every frame.
      // Repositioning it must not keep the controls hidden indefinitely.
      width = 180;
      align();
      assert.equal(request.mock.callCount(), 3);
      frames[2](3);
      assert.equal(element.style.visibility, "");

      reflow.mock.resetCalls();
      width = 200;
      align();
      assert.equal(reflow.mock.callCount(), 1);
      assert.equal(request.mock.callCount(), 3);
    } finally {
      manager.unmountOverlay();
    }
    assert.equal(observer.disconnect.mock.callCount(), 1);
  });

  it("cancels unrevealed hover frames before its source pane is attached", async (t) => {
    const editor = await lumine.workspace.open();
    editor.setText("hover");
    const extra = await lumine.workspace.detachItem(editor);
    const manager = main.getManager(extra);
    const frames = [];
    t.mock.method(extra.getDOMWindow(), "requestAnimationFrame", (callback) =>
      frames.push(callback),
    );
    const cancel = t.mock.method(extra.getDOMWindow(), "cancelAnimationFrame", () => {});
    const element = extra.getDocument().createElement("div");
    element.textContent = "Pending hover";
    manager.mountOverlay(editor, null, [0, 0], element, { type: "hover", highlight: false });
    assert.ok(frames.length > 0);
    await lumine.workspace.attachWindow(extra);
    assert.ok(cancel.mock.callCount() > 0);
    assert.equal(manager.overlayElement, null);
    const count = frames.length;
    for (const callback of frames.slice()) callback();
    assert.equal(frames.length, count);
    assert.equal(element.style.visibility, "hidden");
  });
});
