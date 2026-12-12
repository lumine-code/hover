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
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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

  it("uses the supplied editor's presentation for both service operations", async () => {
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
    const localHover = spyOn(local, "showHoverOverlay");
    const remoteHover = spyOn(remote, "showHoverOverlay").and.resolveTo();
    await service.toggle(second);
    expect(remoteHover).toHaveBeenCalledOnceWith(second, second.getCursorBufferPosition());
    expect(localHover).not.toHaveBeenCalled();

    const provider = { getSignature: jasmine.createSpy("signature").and.resolveTo(result) };
    providerLease = main.consumeHoverSignature(provider);
    await service.toggleSignatureHelp(first);
    await service.toggleSignatureHelp(second);
    expect(provider.getSignature.calls.allArgs().map(([editor]) => editor)).toEqual([
      first,
      second,
    ]);
    expect(remote.overlayEditor).toBe(second);
    expect(local.overlayEditor).toBe(first);
    await service.toggleSignatureHelp(second);
    expect(remote.overlayElement).toBeNull();
    expect(local.overlayEditor).toBe(first);
  });

  it("retires the service with its activation and publishes a new instance", async () => {
    consumeHoverService();
    const editor = await lumine.workspace.open();
    const retired = service;
    await lumine.packages.deactivatePackage("hover");
    expect(service).toBeNull();
    expect(retired.toggle(editor)).toBeUndefined();
    main = (await lumine.packages.activatePackage("hover")).mainModule;
    expect(service).not.toBe(retired);
    const showHover = spyOn(main.overlayManager, "showHoverOverlay").and.resolveTo();
    expect(retired.toggle(editor)).toBeUndefined();
    expect(retired.toggleSignatureHelp(editor)).toBeUndefined();
    expect(showHover).not.toHaveBeenCalled();
    await service.toggle(editor);
    expect(showHover).toHaveBeenCalledOnceWith(editor, editor.getCursorBufferPosition());
  });

  it("shares trace while keeping signature overlays, selection and dismissal local", async () => {
    const workspace = lumine.workspace;
    const first = await workspace.open();
    first.setText("call(value)");
    const extra = await workspace.openEditorWindow({ show: false });
    const second = workspace.buildTextEditor();
    second.setText("call(value)");
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    const provider = { getSignature: jasmine.createSpy("signature").and.resolveTo(result) };
    providerLease = main.consumeHoverSignature(provider);
    const local = main.overlayManager,
      remote = main.getManager(extra);
    expect(local.signatureRegistry).toBe(remote.signatureRegistry);
    await lumine.commands.dispatch(first.getElement(), "hover:toggle-signature-help");
    await lumine.commands.dispatch(second.getElement(), "hover:toggle-signature-help");
    expect(provider.getSignature.calls.count()).toBe(2);
    expect(local.overlayEditor).toBe(first);
    expect(remote.overlayEditor).toBe(second);
    expect(remote.overlayElement.ownerDocument).toBe(extra.getDocument());
    const range = extra.getDocument().createRange();
    range.selectNodeContents(remote.overlayElement.querySelector("code"));
    const selection = extra.getDocument().defaultView.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    expect(remote.overlaySelection()).toBe(selection);
    expect(remote.overlaySelection().toString()).toBe("call(value)");
    expect(local.overlaySelection()).toBeNull();
    await lumine.commands.dispatch(extra.getElement(), "hover:toggle-trace");
    expect(local.trace).toBe(false);
    expect(remote.trace).toBe(false);
    expect(remote.traceStatusElement.ownerDocument).toBe(extra.getDocument());
    await lumine.commands.dispatch(second.getElement(), "hover:dismiss");
    expect(remote.overlayElement).toBeNull();
    expect(local.overlayElement).not.toBeNull();
    await workspace.detachPane(workspace.paneForItem(first), { window: extra });
    expect(local.overlayElement).toBeNull();
    await workspace.closeEditorWindow(extra);
    expect(main.managers.has(extra)).toBe(false);
    expect(remote.disposed).toBe(true);
  });
  it("synchronizes every icon and gives future windows the current workspace mode", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const local = main.overlayManager;
    const remote = main.getManager(extra);
    remote.traceStatusElement.click();
    expect(main.trace).toBeFalse();
    expect(local.trace).toBeFalse();
    expect(remote.trace).toBeFalse();
    expect(local.traceStatusElement.getAttribute("aria-pressed")).toBe("false");
    expect(remote.traceStatusElement.getAttribute("aria-pressed")).toBe("false");
    expect(lumine.config.get("hover.trace")).toBeTrue();
    const future = await workspace.openEditorWindow({ show: false });
    const futureManager = main.getManager(future);
    expect(futureManager.trace).toBeFalse();
    expect(futureManager.traceStatusElement.classList.contains("active")).toBeFalse();
    futureManager.traceStatusElement.dispatchEvent(
      new (future.getDOMWindow().KeyboardEvent)("keydown", { key: " ", bubbles: true }),
    );
    for (const manager of main.managers.values()) {
      expect(manager.trace).toBeTrue();
      expect(manager.traceStatusElement.getAttribute("aria-pressed")).toBe("true");
    }
    await workspace.closeEditorWindow(extra);
    local.traceStatusElement.click();
    expect(local.trace).toBeFalse();
    expect(futureManager.trace).toBeFalse();
    lumine.config.set("hover.trace", false);
    lumine.config.set("hover.trace", true);
    expect(local.trace).toBeTrue();
    expect(futureManager.trace).toBeTrue();
  });
  it("does not let a retired presentation toggle the replacement workspace mode", async () => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const retired = main.getManager(extra);
    const retiredToggle = retired.onToggleTrace;
    await lumine.packages.deactivatePackage("hover");
    main = (await lumine.packages.activatePackage("hover")).mainModule;
    expect(main.trace).toBeTrue();
    retiredToggle();
    retired.toggleTrace();
    expect(main.trace).toBeTrue();
    expect(main.overlayManager.trace).toBeTrue();
    expect(main.getManager(extra).trace).toBeTrue();
  });

  it("coalesces hover measurement and waits for the latest placement before revealing", async () => {
    const editor = await lumine.workspace.open();
    editor.setText("hover");
    const manager = main.overlayManager;
    const { domWindow } = manager;
    const frames = [];
    const request = spyOn(domWindow, "requestAnimationFrame").and.callFake((callback) =>
      frames.push(callback),
    );
    let align;
    const observer = { observe: jasmine.createSpy(), disconnect: jasmine.createSpy() };
    spyOn(domWindow, "ResizeObserver").and.callFake(function (callback) {
      align = callback;
      return observer;
    });
    const reflow = spyOn(editor.getElement().getComponent(), "scheduleUpdate");
    const element = manager.document.createElement("div");
    let width = 80;
    Object.defineProperty(element, "offsetWidth", { get: () => width });
    manager.mountOverlay(editor, null, [0, 0], element, { type: "hover", highlight: false });

    try {
      expect(observer.observe).toHaveBeenCalledOnceWith(element);
      align();
      width = 120;
      align();
      expect(request).toHaveBeenCalledTimes(1);
      frames[0](1);

      width = 160;
      align();
      expect(request).toHaveBeenCalledTimes(2);
      frames[1](2);
      expect(element.style.visibility).toBe("hidden");
      // Animated provider content can keep changing width every frame.
      // Repositioning it must not keep the controls hidden indefinitely.
      width = 180;
      align();
      expect(request).toHaveBeenCalledTimes(3);
      frames[2](3);
      expect(element.style.visibility).toBe("");

      reflow.calls.reset();
      width = 200;
      align();
      expect(reflow).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      manager.unmountOverlay();
    }
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
  });

  it("cancels unrevealed hover frames before its source pane is attached", async () => {
    const editor = await lumine.workspace.open();
    editor.setText("hover");
    const extra = await lumine.workspace.detachItem(editor);
    const manager = main.getManager(extra);
    const frames = [];
    spyOn(extra.getDOMWindow(), "requestAnimationFrame").and.callFake((callback) =>
      frames.push(callback),
    );
    const cancel = spyOn(extra.getDOMWindow(), "cancelAnimationFrame");
    const element = extra.getDocument().createElement("div");
    element.textContent = "Pending hover";
    manager.mountOverlay(editor, null, [0, 0], element, { type: "hover", highlight: false });
    expect(frames.length).toBeGreaterThan(0);
    await lumine.workspace.attachWindow(extra);
    expect(cancel).toHaveBeenCalled();
    expect(manager.overlayElement).toBeNull();
    const count = frames.length;
    for (const callback of frames.slice()) callback();
    expect(frames.length).toBe(count);
    expect(element.style.visibility).toBe("hidden");
  });
});
