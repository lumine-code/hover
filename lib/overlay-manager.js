const {
  AnimationFrame,
  CompositeDisposable,
  Disposable,
  Range,
  waitWithSignal,
} = require("lumine");
const ProviderRegistry = require("./provider-registry");
const {
  signatureContent,
  createSignaturePanel,
  destroyEmbeddedEditors,
  replaceSignatureContent,
  renderSignatureContent,
  updateSignatureLabel,
  wrapInPanel,
} = require("./render");

// `SignatureHelpTriggerKind` from the LSP specification.
const TRIGGER_KIND_INVOKED = 1;
const TRIGGER_KIND_TRIGGER_CHARACTER = 2;

const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "Control", "Meta", "Shift"]);
const INTERACTIVE_KEYS = new Set(["Enter", " ", "Spacebar", "Tab"]);

function textChanged(change) {
  const before = change.removed ?? change.oldTextSource;
  const after = change.inserted ?? change.newTextSource;
  if (after) {
    if (!before) return after.length !== 0 || change.oldText.length !== 0;
    if (before === after) return false;
    if (before.length !== after.length || before.length > 64 * 1024) return true;
    return !before.equals(after);
  }
  return change.oldText !== change.newText;
}

function interactiveControl(element, target) {
  const control = target?.closest?.("button:not(:disabled), a[href]");
  return control && element.contains(control) ? control : null;
}

function canScroll(node) {
  const overflowsY = node.scrollHeight > node.clientHeight;
  const overflowsX = node.scrollWidth > node.clientWidth;
  if (!overflowsY && !overflowsX) return false;
  const { overflowX, overflowY, visibility } =
    node.ownerDocument.defaultView.getComputedStyle(node);
  if (visibility === "hidden" || visibility === "collapse") return false;
  return (
    (overflowsY && (overflowY === "auto" || overflowY === "scroll")) ||
    (overflowsX && (overflowX === "auto" || overflowX === "scroll"))
  );
}

function findScrollport(element, previous) {
  // Recheck the last viewport before walking through highlighted tokens.
  // Providers can replace, hide or shrink it between two wheel events.
  if (previous && element.contains(previous) && canScroll(previous)) return previous;
  const walk = element.ownerDocument.createTreeWalker(element, 1);
  for (let node = element; node; node = walk.nextNode()) {
    if (node !== previous && canScroll(node)) return node;
  }
  return null;
}

// A cancellable deferred call; each `schedule` supersedes the previous one.
class Timer {
  constructor(handler, scheduler) {
    this.scheduler = scheduler;
    this.handler = handler;
    this.duration = 250;
    this.timeout = null;
  }

  schedule(...args) {
    this.unschedule();
    this.timeout = this.scheduler.setTimeout(() => {
      this.timeout = null;
      this.handler(...args);
    }, this.duration);
  }

  // Schedules only when nothing is pending. A deadline that every event pushed
  // back would never arrive while the mouse keeps moving, which is exactly
  // when the tooltip has to go.
  scheduleUnlessPending(...args) {
    if (this.timeout === null) this.schedule(...args);
  }

  unschedule() {
    if (this.timeout === null) return;
    this.scheduler.clearTimeout(this.timeout);
    this.timeout = null;
  }

  dispose() {
    this.unschedule();
  }
}

// Whether a cursor position change looks like the cursor skipping over the
// closing half of a typing pair (bracket-matcher moves the cursor instead of
// inserting the character, but signature help should still see a keystroke).
function typingPairSkipCharacter(event) {
  const { newBufferPosition: newPos, oldBufferPosition: oldPos } = event;
  if (newPos.row !== oldPos.row || oldPos.column + 1 !== newPos.column) return null;
  const character = event.cursor.editor.getTextInBufferRange(new Range(oldPos, newPos));
  return /[\])}>'"]/.test(character) ? character : null;
}

// Tracks the focused editor for caret-driven features, and every visible
// registered editor for pointer-driven hover. Both kinds of result are overlay
// decorations anchored in the editor they belong to.
module.exports = class OverlayManager {
  constructor({
    window = lumine.workspace.getMainWindow(),
    signatureRegistry = null,
    trace = lumine.config.get("hover.trace") ?? true,
    onToggleTrace = null,
  } = {}) {
    this.window = window;
    this.document = window.getDocument();
    this.domWindow = this.document.defaultView;
    this.subscriptions = new CompositeDisposable();
    this.contextHelp = null;
    this.contextHelpPanel = null;
    this.signatureRegistry = signatureRegistry ?? new ProviderRegistry();
    this.editorWatches = new Map();
    this.request = null;
    this.disposed = false;
    this.currentResult = null;
    this.currentSignature = null;
    this.signatureProvider = null;
    this.signatureMarkdown = null;
    this.overlayMarker = null;

    this.editor = null;
    this.editorView = null;
    this.editorSubscriptions = null;
    this.overlayDisposables = null;

    this.pointerEditor = null;
    this.pointerEditorView = null;
    this.pointerRevision = 0;
    this.pointerTargetKind = null;
    this.pointerPosition = null;

    this.overlayEditor = null;
    this.overlayEditorView = null;

    this.currentMarkerRange = null;
    this.currentOverlayType = null;
    this.currentAnchorRect = null;
    this.overlayElement = null;
    this.pointerContent = null;
    this.pointerOrigin = null;
    this.pointerFrame = new AnimationFrame();
    this.pointerScroll = { top: 0, left: 0 };
    this.pointerOverOverlay = false;

    this.showOnCursorMove = false;
    this.trace = trace;
    this.onToggleTrace = onToggleTrace;
    this.statusBar = null;
    this.statusBarTile = null;
    this.traceStatusElement = null;
    this.traceTooltip = null;
    this.showStatusBar = false;
    this.showSignatureWhileTyping = true;
    this.mouseMoveTimer = new Timer((...args) => this.onMouseRemain(...args), this.domWindow);
    this.cursorMoveTimer = new Timer((event) => this.onCursorRemain(event), this.domWindow);
    this.hideTimer = new Timer(() => {
      // This deadline belongs to the old tooltip. Keep selected text readable
      // and let any lookup for the next symbol finish independently.
      if (!this.overlaySelection()) this.unmountOverlay({ cancelRequest: false });
    }, this.domWindow);

    // Keep client coordinates even with trace off. Enabling it can then
    // hit-test the current DOM without needing another movement first.
    const recordPointerPosition = ({ type, clientX, clientY, buttons }) => {
      const last = this.pointerPosition;
      // Chromium can follow a release with a mousemove at the exact same
      // coordinates. Keep the selection readable until the pointer moves.
      const stationary = clientX === last?.clientX && clientY === last?.clientY;
      const suppressed = type === "mouseup" || (stationary && last.suppressed);
      this.pointerPosition = { clientX, clientY, buttons, suppressed, stationary };
    };
    const beginGesture = (event) => {
      recordPointerPosition(event);
      if (this.overlayElement?.contains(event.target)) return;
      // The press can be followed by wheel input without another mousemove.
      // Retire both the pending delay and any request already sent.
      this.cancelPendingHover();
    };
    const clearPointerPosition = () => {
      this.pointerPosition = null;
      if (this.pointerEditor) this.handleMouseLeave(this.pointerEditor);
    };
    // A key can arrive before either the delay or the provider has finished.
    // Keep listening while the tooltip is closed, including in detached windows.
    const keydown = (event) => {
      if (event.key !== "Escape") {
        if (MODIFIER_KEYS.has(event.key) || event.ctrlKey || event.metaKey) return;
        const element = this.overlayElement;
        if (element?.contains(event.target)) {
          if (event.target.closest?.(".hover-toolbar")) return;
          if (INTERACTIVE_KEYS.has(event.key) && interactiveControl(element, event.target)) return;
        }
      }
      this.suppressStationaryPointer();
      this.cancelPendingHover();
      if (event.key === "Escape" && this.request?.type === "signature-help") this.cancelRequest();
      if (this.currentOverlayType === "hover") this.unmountOverlay({ cancelRequest: false });
    };
    this.domWindow.addEventListener("keydown", keydown, true);
    this.document.addEventListener("mousemove", recordPointerPosition, true);
    this.document.addEventListener("mousedown", beginGesture, true);
    this.document.addEventListener("mouseup", recordPointerPosition, true);
    this.document.addEventListener("mouseleave", clearPointerPosition);
    this.domWindow.addEventListener("blur", clearPointerPosition);
    this.subscriptions.add(
      new Disposable(() => {
        this.domWindow.removeEventListener("keydown", keydown, true);
        this.document.removeEventListener("mousemove", recordPointerPosition, true);
        this.document.removeEventListener("mousedown", beginGesture, true);
        this.document.removeEventListener("mouseup", recordPointerPosition, true);
        this.document.removeEventListener("mouseleave", clearPointerPosition);
        this.domWindow.removeEventListener("blur", clearPointerPosition);
      }),
    );

    this.subscriptions.add(
      lumine.config.observe("hover.showDelay", (value) => {
        this.mouseMoveTimer.duration = this.cursorMoveTimer.duration = value ?? 250;
      }),
      lumine.config.observe("hover.hideDelay", (value) => {
        this.hideTimer.duration = value ?? 250;
      }),
      lumine.config.observe("hover.showOnCursorMove", (value) => {
        this.showOnCursorMove = value;
      }),
      lumine.config.observe("hover.statusBar", (value) => {
        this.showStatusBar = value;
        this.updateStatusBar();
      }),
      lumine.config.observe("hover.showSignatureWhileTyping", (value) => {
        this.showSignatureWhileTyping = value;
      }),
      lumine.textEditors.observe((editor) => this.watchEditor(editor)),
      lumine.textEditors.onDidRemoveEditor((editor) => this.unwatchEditor(editor)),
      lumine.workspace.observePanes((pane) => {
        const subscription = pane.onDidChangeWindow(() => {
          if (this.editorView && !this.ownsElement(this.editorView)) this.updateCurrentEditor(null);
          if (this.overlayEditorView && !this.ownsElement(this.overlayEditorView))
            this.unmountOverlay();
          if (this.request && !this.ownsElement(this.request.view)) this.cancelRequest();
        });
        const destroyed = pane.onDidDestroy(() => {
          subscription.dispose();
          destroyed.dispose();
          this.subscriptions.remove(subscription);
          this.subscriptions.remove(destroyed);
        });
        this.subscriptions.add(subscription, destroyed);
      }),
      // These commands explain whichever editor receives them, including mini
      // editors and registered notebook fragments outside workspace panes.
      lumine.commands.add("lumine-text-editor", {
        "hover:toggle": {
          description: "Show what the language server knows about the symbol at the cursor.",
          isAvailable: ({ currentTarget }) => {
            const editor = currentTarget.getModel?.();
            return Boolean(editor && editor.getGrammar?.() !== lumine.grammars.nullGrammar);
          },
          didDispatch: (event) => {
            if (this.ownsElement(event.target))
              return this.toggleHover(event.currentTarget.getModel());
          },
        },
        "hover:toggle-signature-help": {
          description: "Show the signature of the call the cursor is inside.",
          isAvailable: ({ currentTarget }) => {
            const editor = currentTarget.getModel?.();
            return Boolean(editor && editor.getGrammar?.() !== lumine.grammars.nullGrammar);
          },
          didDispatch: (event) => {
            if (this.ownsElement(event.target))
              return this.toggleSignatureHelp(event.currentTarget.getModel());
          },
        },
        "hover:dismiss": {
          description: "Close the hover overlay.",
          didDispatch: (event) => {
            if (this.ownsElement(event.target)) {
              this.cancelPendingHover();
              this.unmountOverlay();
            }
          },
        },
        // The overlay hangs inside the editor but is not part of its text, so
        // the editor's own copy has nothing to say about a selection made in
        // it. Registered after the editor's, which at equal specificity is
        // what puts this first.
        "core:copy": (event) => {
          if (!this.ownsElement(event.target)) return;
          const selection = this.overlaySelection();
          if (!selection) return;
          const text = lumine.tools.markdown.getSelectionText(selection);
          if (!text) return;
          lumine.clipboard.write(text);
          event.stopImmediatePropagation();
        },
      }),
    );
  }

  ownsElement(element) {
    return element?.ownerDocument === this.document;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.removeStatusBar();
    this.statusBar = null;
    this.unmountOverlay();
    this.mouseMoveTimer.dispose();
    this.pointerFrame.dispose();
    this.cursorMoveTimer.dispose();
    this.hideTimer.dispose();
    this.editorSubscriptions?.dispose();
    this.editorSubscriptions = null;
    for (const editor of [...this.editorWatches.keys()]) this.unwatchEditor(editor);
    this.subscriptions.dispose();
    this.contextHelp = null;
    this.contextHelpPanel = null;
  }

  setTrace(value) {
    const wasTracing = this.trace;
    this.trace = value;
    this.updateTraceStatus();
    if (!value) {
      this.clearPointerEditor();
      if (this.request?.type === "hover") this.cancelRequest();
      if (this.currentOverlayType === "hover") this.unmountOverlay({ cancelRequest: false });
    } else if (!wasTracing) {
      this.refreshPointerHover();
    }
  }

  toggleTrace() {
    if (this.disposed) return;
    if (this.onToggleTrace) return this.onToggleTrace();
    this.setTrace(!this.trace);
  }

  refreshPointerHover() {
    if (this.disposed || !this.pointerPosition || this.pointerPosition.buttons) return;
    const { clientX, clientY } = this.pointerPosition;
    const target = this.document.elementFromPoint(clientX, clientY);
    const editorView = target?.closest?.("lumine-text-editor");
    const editor = editorView?.getModel?.();
    if (!editorView?.isConnected || !this.editorWatches.has(editor) || editor.isDestroyed()) return;
    this.handleMouseMove(editor, { clientX, clientY, target }, { immediate: true });
  }

  setStatusBar(statusBar) {
    this.removeStatusBar();
    this.statusBar = statusBar;
    this.updateStatusBar();
  }

  updateStatusBar() {
    if (this.disposed || !this.statusBar || !this.showStatusBar) {
      this.removeStatusBar();
      return;
    }
    if (this.statusBarTile) return;

    const element = this.document.createElement("status-bar-tile");
    element.classList.add("hover-trace-status");
    element.setAttribute("data-context-menu-boundary", "");
    element.setAttribute("role", "button");
    element.tabIndex = 0;
    const icon = this.document.createElement("span");
    icon.classList.add("icon", "is-icon-only", "icon-light-bulb");
    icon.setAttribute("aria-hidden", "true");
    element.appendChild(icon);
    const toggle = () => lumine.commands.dispatch(this.window.getElement(), "hover:toggle-trace");
    const clickHandler = (event) => {
      if (event.button === 0 && !(process.platform === "darwin" && event.ctrlKey)) toggle();
    };
    const keyHandler = (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggle();
    };
    element.addEventListener("click", clickHandler);
    element.addEventListener("keydown", keyHandler);
    const manager = this;
    this.traceStatusSubscriptions = new CompositeDisposable(
      new Disposable(() => {
        element.removeEventListener("click", clickHandler);
        element.removeEventListener("keydown", keyHandler);
      }),
      lumine.contextMenu.add({
        ".hover-trace-status": {
          commandTarget: "focus",
          items: [
            { type: "separator" },
            {
              label: "Mouse Hover Tooltips",
              command: "hover:toggle-trace",
              type: "checkbox",
              shouldDisplay: ({ target }) => target.closest(".hover-trace-status") === element,
              created() {
                this.checked = manager.trace;
              },
            },
            { type: "separator" },
          ],
        },
      }),
    );
    this.traceStatusElement = element;
    this.updateTraceStatus();
    this.statusBarTile = this.statusBar.addRightTile({ item: element, priority: 245 });
    this.traceTooltip = lumine.tooltips.add(element, {
      title: () => `Mouse hover tooltips ${this.trace ? "on" : "off"}. Click to toggle.`,
      html: false,
      keyBindingCommand: "hover:toggle-trace",
      keyBindingTarget: this.window.getElement(),
    });
  }

  traceStatusTitle() {
    return `Hover trace is ${this.trace ? "enabled" : "disabled"}`;
  }

  updateTraceStatus() {
    if (!this.traceStatusElement) return;
    this.traceStatusElement.classList.toggle("active", this.trace);
    this.traceStatusElement.setAttribute("aria-label", this.traceStatusTitle());
    this.traceStatusElement.setAttribute("aria-pressed", String(this.trace));
  }

  removeStatusBar() {
    this.traceStatusSubscriptions?.dispose();
    this.traceStatusSubscriptions = null;
    this.traceTooltip?.dispose();
    this.traceTooltip = null;
    this.statusBarTile?.destroy();
    this.statusBarTile = null;
    this.traceStatusElement = null;
  }

  setContextHelp(registry) {
    if (this.contextHelp === registry) return;
    // Registry edges own documentation requests and content. Signature help
    // shares the overlay slot but has its own provider lifecycle.
    this.clearPointerEditor();
    if (this.request?.type === "hover") this.cancelRequest();
    if (this.currentOverlayType === "hover") this.unmountOverlay({ cancelRequest: false });
    this.contextHelp = registry;
  }

  setContextHelpPanel(panel) {
    this.contextHelpPanel = panel;
    if (!this.disposed && this.currentOverlayType === "hover") this.updatePanelButton();
  }

  beginRequest(editor, type, { pointerRevision = null, provider = null } = {}) {
    const previous = this.request;
    const controller = new AbortController();
    const view = lumine.views.getView(editor);
    const request = {
      editor,
      view,
      type,
      provider,
      controller,
      pointer: pointerRevision != null,
      signal: controller.signal,
      isCurrent: () =>
        this.request === request &&
        !this.disposed &&
        !editor.isDestroyed() &&
        this.ownsElement(view) &&
        (pointerRevision == null ||
          (this.pointerEditor === editor && this.pointerRevision === pointerRevision)),
    };
    // Aborting a provider may synchronously start a newer lookup. Publish
    // ownership first so that callback can supersede this request too.
    this.request = request;
    if (this.editor !== editor) {
      const retire = () => {
        if (this.request === request) this.cancelRequest();
      };
      request.source = this.observeInactiveSource(editor, retire);
      if (!request.pointer) request.source.add(editor.onDidChangeCursorPosition(retire));
    }
    if (previous) this.abortRequest(previous);
    return request;
  }

  // The focused editor already has buffer observers. A split or a registered
  // fragment only needs them while it owns a lookup or a visible result.
  observeInactiveSource(editor, retire) {
    const buffer = editor.getBuffer();
    return new CompositeDisposable(buffer.onDidChangeText(retire), buffer.onWillReload(retire));
  }

  abortRequest(request) {
    request.source?.dispose();
    request.controller.abort();
  }

  cancelRequest() {
    const request = this.request;
    this.request = null;
    if (request) this.abortRequest(request);
  }

  finishRequest(request) {
    if (this.request !== request) return;
    this.request = null;
    request.source?.dispose();
  }

  retireSignatureProvider(provider) {
    if (this.request?.provider === provider) this.cancelRequest();
    if (this.signatureProvider === provider) this.unmountOverlay({ cancelRequest: false });
  }

  updatePanelButton() {
    this.panelActionDisposable?.dispose();
    this.panelActionDisposable = null;
    if (!this.contextHelpPanel || !this.currentResult || !this.overlayElement) return;
    const toolbar = this.document.createElement("div");
    toolbar.classList.add("hover-toolbar");
    const button = this.document.createElement("button");
    button.type = "button";
    button.classList.add("icon", "icon-book", "native-key-bindings", "hover-open-documentation");
    button.title = "Open in Documentation View";
    button.setAttribute("aria-label", button.title);
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", async () => {
      const panel = this.contextHelpPanel;
      const result = this.currentResult;
      const overlay = this.overlayElement;
      if (!panel || !result) return;
      button.disabled = true;
      try {
        const view = await panel.show(result, { focus: false });
        if (view && !view.destroyed && this.overlayElement === overlay) this.unmountOverlay();
      } catch (error) {
        console.error(error);
      } finally {
        button.disabled = false;
      }
    });
    toolbar.appendChild(button);
    this.overlayElement.prepend(toolbar);
    // Result controls sit inside their surface, clear of its scrollbar. Keep
    // this corner over the content as its height and scroll gutter settle.
    const content = this.overlayElement.querySelector(".hover-overlay-view");
    const placeAction = () => {
      toolbar.style.right = `${Math.max(0, content.offsetWidth - content.clientWidth)}px`;
    };
    const observer = new this.domWindow.ResizeObserver(placeAction);
    observer.observe(content);
    this.panelActionDisposable = new Disposable(() => {
      observer.disconnect();
      toolbar.remove();
    });
  }

  watchEditor(editor) {
    if (this.editorWatches.has(editor)) return null;

    const editorView = lumine.views.getView(editor);
    if (this.ownsElement(editorView) && editorView.hasFocus()) this.updateCurrentEditor(editor);

    const local =
      (callback) =>
      (...args) => {
        if (this.ownsElement(editorView)) return callback(...args);
      };
    const focusListener = local(() => this.updateCurrentEditor(editor));
    const mouseMoveListener = local((event) => this.handleMouseMove(editor, event));
    const mouseLeaveListener = local(() => this.handleMouseLeave(editor));
    const wheelListener = local(() => this.handleWheel(editor));
    const retire = () => {
      if (this.pointerEditor === editor) this.clearPointerEditor();
      if (this.editor === editor) this.cursorMoveTimer.unschedule();
      if (this.request?.editor === editor) this.cancelRequest();
      if (this.overlayEditor === editor) this.unmountOverlay({ cancelRequest: false });
    };
    const detach = () => {
      retire();
      if (this.editor === editor) this.updateCurrentEditor(null);
    };
    editorView.addEventListener("focus", focusListener);
    editorView.addEventListener("mousemove", mouseMoveListener);
    editorView.addEventListener("mouseleave", mouseLeaveListener);
    editorView.addEventListener("wheel", wheelListener, { passive: true });

    const disposable = new CompositeDisposable(
      editor.onDidChangeGrammar(retire),
      editor.onDidChangePath(retire),
      editorView.onDidChangeVisibility((visible) => {
        if (!visible) retire();
      }),
      editorView.onDidChangeScrollTop(local(() => this.handleScroll(editor))),
      editorView.onDidChangeScrollLeft(
        local(() => {
          // A horizontal pan leaves the pointed gutter row in place.
          if (this.pointerTargetKind === "text") this.handleScroll(editor);
        }),
      ),
      editor.onDidDestroy(() => this.unwatchEditor(editor)),
      editorView.onDidDetach(detach),
      new Disposable(() => {
        editorView.removeEventListener("focus", focusListener);
        editorView.removeEventListener("mousemove", mouseMoveListener);
        editorView.removeEventListener("mouseleave", mouseLeaveListener);
        editorView.removeEventListener("wheel", wheelListener);
        detach();
      }),
    );
    this.editorWatches.set(editor, disposable);
    this.subscriptions.add(disposable);

    return disposable;
  }

  unwatchEditor(editor) {
    const disposable = this.editorWatches.get(editor);
    if (!disposable) return;
    this.editorWatches.delete(editor);
    disposable.dispose();
    this.subscriptions.remove(disposable);
  }

  updateCurrentEditor(editor) {
    if (editor === this.editor) return;
    this.cursorMoveTimer.unschedule();
    this.editorSubscriptions?.dispose();
    this.editorSubscriptions = null;
    this.unmountOverlay();
    this.editor = null;
    this.editorView = null;

    if (
      !editor ||
      !lumine.workspace.isTextEditor(editor) ||
      !this.ownsElement(lumine.views.getView(editor))
    )
      return;
    this.editor = editor;
    this.editorView = lumine.views.getView(editor);
    this.editorSubscriptions = new CompositeDisposable();

    this.editorSubscriptions.add(
      editor.onDidChangeCursorPosition((event) => {
        if (event.cursor === editor.getLastCursor()) this.handleCursorMove(event);
      }),
      editor.getBuffer().onWillReload(() => this.handleBufferReload(editor)),
      editor.getBuffer().onDidChangeText((event) => this.handleTextChange(event, editor)),
    );
  }

  handleBufferReload(editor) {
    this.cursorMoveTimer.unschedule();
    if (this.pointerEditor === editor) this.clearPointerEditor();
    this.unmountOverlay();
  }

  handleTextChange(event, editor) {
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (!this.ownsElement(this.editorView)) return;
    if (event.origin !== "edit") {
      this.handleBufferReload(editor);
      return;
    }
    if (event.changes.length === 0) return;
    if (this.pointerEditor === editor) this.clearPointerEditor();
    if (
      this.currentOverlayType === "hover" ||
      (this.request?.editor === editor && this.request.type === "hover")
    ) {
      this.unmountOverlay();
    } else if (this.request?.editor === editor) {
      this.cancelRequest();
    }
    if (this.showSignatureWhileTyping && this.signatureRegistry.hasProviders)
      this.checkSignatureTrigger(event, editor);
  }

  handleCursorMove(event) {
    if (event.cursor.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (!this.ownsElement(this.editorView)) return;
    if (!event.textChanged && this.request?.editor === event.cursor.editor && !this.request.pointer)
      this.cancelRequest();
    if (
      this.showSignatureWhileTyping &&
      (this.signatureRegistry.hasProviders || this.currentOverlayType === "signature-help")
    )
      this.checkSignatureCursorMove(event);
    if (
      event.textChanged ||
      this.pointerPosition?.buttons ||
      (!this.showOnCursorMove && this.currentOverlayType !== "hover")
    )
      this.cursorMoveTimer.unschedule();
    else this.cursorMoveTimer.schedule(event);
  }

  // Signature-help bookkeeping on cursor movement: leaving the row dismisses
  // the overlay, and a typing-pair skip counts as a typed character.
  checkSignatureCursorMove(event) {
    if (event.textChanged) return;
    // A one-column drag or Shift+Right can also cross an auto-closer.
    const character =
      !this.pointerPosition?.buttons && event.cursor.editor.getLastSelection().isEmpty()
        ? typingPairSkipCharacter(event)
        : null;
    if (!character) {
      if (
        this.currentOverlayType === "signature-help" &&
        event.newScreenPosition.row !== event.oldScreenPosition.row
      ) {
        this.unmountOverlay();
      }
      return;
    }
    this.checkSignatureTrigger(
      {
        changes: [
          {
            newRange: new Range(event.oldBufferPosition, event.newBufferPosition),
            oldText: "",
            newText: character,
          },
        ],
      },
      event.cursor.editor,
    );
  }

  // Requests signature help when the last keystroke was one of the provider's
  // trigger characters, or a retrigger character while the overlay is open.
  // The trigger sets are read through provider getters on every keystroke:
  // they reflect live language server sessions, which come and go.
  async checkSignatureTrigger(event, editor) {
    let change;
    for (const candidate of event.changes) {
      if (!textChanged(candidate)) continue;
      if (change) return;
      change = candidate;
    }
    if (!change) return;
    const source = change.inserted ?? change.newTextSource;

    // Autocomplete may leave a selection; its start is the effective cursor.
    const cursorPosition = editor.getSelectedBufferRange().start;
    if (
      (source?.length ?? change.newText.length) === 0 ||
      change.newRange.start.row !== change.newRange.end.row ||
      !change.newRange.containsPoint(cursorPosition)
    ) {
      if (this.currentOverlayType === "signature-help") this.unmountOverlay();
      return;
    }

    const provider = this.signatureRegistry.getProviderForEditor(editor);
    if (!provider) return;

    const index = Math.max(0, cursorPosition.column - change.newRange.start.column - 1);
    const character = source ? source.slice(index, index + 1) : change.newText[index];
    const alreadyOpen = this.currentOverlayType === "signature-help";
    const isTrigger = provider.triggerCharacters?.has(character) === true;
    const isRetrigger = alreadyOpen && provider.retriggerCharacters?.has(character) === true;
    if (!isTrigger && !isRetrigger) return;

    this.cancelRestTimers();
    await this.showSignatureHelp(provider, editor, cursorPosition, {
      triggerKind: TRIGGER_KIND_TRIGGER_CHARACTER,
      triggerCharacter: character,
      isRetrigger: alreadyOpen,
    });
  }

  // Keep the DOM selection live for visibility checks. Only copying needs text.
  overlaySelection() {
    if (!this.overlayElement) return null;
    const selection = this.domWindow.getSelection();
    if (!selection || selection.isCollapsed) return null;
    if (
      !this.overlayElement.contains(selection.anchorNode) &&
      !this.overlayElement.contains(selection.focusNode)
    ) {
      return null;
    }
    return selection;
  }

  // Only rendered source lines and gutters own editor hover. Decorations are
  // siblings of `.line` within `.lines`; accepting their bubbled events makes
  // their coordinates look like source above or below them.
  hoverTargetKind(editorView, event) {
    const target = event.target?.nodeType === 1 ? event.target : null;
    if (!target || !editorView.contains(target)) return null;
    if (target.closest("lumine-text-editor") !== editorView) return null;
    if (target.closest(".gutter-container")) return "gutter";
    const line = target.closest(".line:not(.dummy)");
    const lines = line?.parentElement?.parentElement;
    return lines?.classList.contains("lines") && editorView.contains(lines) ? "text" : null;
  }

  handleMouseMove(editor, event, { immediate = false } = {}) {
    if (!this.trace || !this.contextHelp || editor.getGrammar() === lumine.grammars.nullGrammar)
      return;
    if (this.overlayElement?.contains(event.target)) return;
    // A drag can enter from another window. Do not hit-test, read layout
    // or start a new hover timeout on the way through the editor.
    if (event.buttons) return this.cancelPendingHover(editor);
    if (!immediate && this.pointerPosition?.suppressed) return;

    const editorView = event.currentTarget ?? lumine.views.getView(editor);
    const targetKind = this.hoverTargetKind(editorView, event);
    if (
      !immediate &&
      this.request?.pointer &&
      this.pointerPosition?.stationary &&
      this.pointerEditor === editor &&
      this.pointerTargetKind === targetKind
    )
      return;
    if (this.request?.pointer) this.cancelRequest();
    this.pointerEditor = editor;
    this.pointerEditorView = editorView;
    this.pointerTargetKind = targetKind;
    const revision = ++this.pointerRevision;
    // Projecting client coordinates reads layout. Only a visible tooltip
    // needs to know immediately when the pointer leaves its range.
    this.pointerContent = null;
    if (this.currentOverlayType === "hover") {
      if (targetKind && this.overlayEditor === editor) {
        this.trackMousePosition(editorView, event, targetKind);
        // Multi-row boxes and the one-character fallback for a point can
        // include other positions. Confirm those after the delay.
        if (
          this.trackPointer(this.pointerContent) &&
          Number.isFinite(this.currentAnchorRect.right) &&
          this.currentMarkerRange &&
          !this.currentMarkerRange.isEmpty()
        ) {
          this.mouseMoveTimer.unschedule();
          return;
        }
      } else {
        this.hideTimer.scheduleUnlessPending();
      }
    }

    if (!targetKind) {
      this.mouseMoveTimer.unschedule();
      return;
    }
    if (immediate) {
      this.mouseMoveTimer.unschedule();
      void this.onMouseRemain(editor, event, targetKind, revision);
    } else {
      this.mouseMoveTimer.schedule(editor, event, targetKind, revision);
    }
  }

  // The pointer leaving an editor takes its tooltip with it: no further move
  // arrives on that editor to notice it left.
  handleMouseLeave(editor) {
    if (this.pointerEditor !== editor) return;
    this.clearPointerEditor();
    if (this.currentOverlayType === "hover") this.hideTimer.scheduleUnlessPending();
  }

  clearPointerEditor() {
    this.pointerEditor = null;
    this.pointerEditorView = null;
    this.pointerContent = null;
    this.pointerTargetKind = null;
    this.pointerRevision++;
    this.cancelPointerLookup();
  }

  // Only a pointer lookup depends on the text currently under the mouse.
  // Explicit commands and signature help remain anchored to the cursor.
  cancelPointerLookup() {
    this.pointerOrigin = null;
    this.pointerFrame.cancel();
    this.mouseMoveTimer.unschedule();
    if (this.request?.pointer) this.cancelRequest();
  }

  // A drag can start inside the tooltip and cross into the editor while
  // selecting its text. Stop further lookups without dismissing that content.
  cancelPendingHover(editor) {
    if (this.pointerEditor && (!editor || this.pointerEditor === editor)) this.clearPointerEditor();
    if (!editor || this.editor === editor) this.cursorMoveTimer.unschedule();
    if (this.request?.type === "hover" && (!editor || this.request.editor === editor))
      this.cancelRequest();
  }

  // A wheel gesture reaching the source editor ends hover reading, even when
  // its viewport cannot move. Scrollable overlays stop it before it gets here.
  handleWheel(editor) {
    this.suppressStationaryPointer();
    this.cancelPendingHover(editor);
    if (this.request?.editor === editor) this.cancelRequest();
    if (this.overlayEditor === editor && this.currentOverlayType === "hover") {
      this.unmountOverlay({ cancelRequest: false });
    }
  }

  // Repainting under a stationary mouse can generate another mousemove.
  // Only actual movement should restart tracing after a key or wheel gesture.
  suppressStationaryPointer() {
    if (this.pointerPosition) this.pointerPosition.suppressed = true;
  }

  // Scrolling moves the text out from under a pointer that never moved. The
  // content-coordinate delta tells whether it has left the current range.
  handleScroll(editor) {
    if (this.pointerOverOverlay || this.pointerEditor !== editor || !this.pointerTargetKind) {
      return;
    }
    this.cancelPointerLookup();
    if (
      this.currentOverlayType !== "hover" ||
      this.overlayEditor !== editor ||
      !this.pointerContent
    )
      return;
    const component = this.pointerEditorView?.getComponent();
    if (!component) return;
    this.trackPointer({
      left: this.pointerContent.left + (component.getScrollLeft() - this.pointerScroll.left),
      top: this.pointerContent.top + (component.getScrollTop() - this.pointerScroll.top),
    });
  }

  // Within a burst on one text node only the client coordinates change.
  // Share the viewport origin until the next frame, layout or scroll. A
  // gutter hit is clamped by the editor and cannot use a linear projection.
  trackMousePosition(view, event, kind) {
    const origin = this.pointerOrigin;
    if (origin && origin.target === event.target && kind === "text") {
      this.pointerContent = {
        left: event.clientX - origin.left,
        top: event.clientY - origin.top,
      };
      return;
    }
    this.recordPointer(view.getComponent(), event);
    if (kind !== "text") return;
    this.pointerOrigin = {
      target: event.target,
      left: event.clientX - this.pointerContent.left,
      top: event.clientY - this.pointerContent.top,
    };
    if (!this.pointerFrame.pending) {
      this.pointerFrame.schedule(this.domWindow, () => {
        this.pointerOrigin = null;
      });
    }
  }

  // Where a pointer event falls in the text, and the scroll position that
  // answer was true at.
  recordPointer(component, event) {
    this.pointerOrigin = null;
    this.pointerContent = component.pixelPositionForMouseEvent(event);
    this.pointerScroll = { top: component.getScrollTop(), left: component.getScrollLeft() };
  }

  // Asked on every pointer move, ahead of the delay that requests a tooltip,
  // and again whenever the text scrolls. A tooltip belongs to the range it was
  // asked about, and the pointer leaving that range retires it after
  // `hideDelay` whether or not the pointer ever comes to rest — waiting for it
  // to stop is what left the tooltip standing over text it no longer
  // describes.
  trackPointer({ left, top }) {
    const rect = this.currentAnchorRect;
    // At column zero a gutter hit and a text hit can map to the same point,
    // but their providers answer different questions.
    const within =
      rect &&
      Boolean(this.currentResult?.gutter) === (this.pointerTargetKind === "gutter") &&
      left >= rect.left &&
      left <= rect.right &&
      top >= rect.top &&
      top < rect.bottom;
    if (within) this.hideTimer.unschedule();
    else this.hideTimer.scheduleUnlessPending();
    return within;
  }

  // The box the hovered range occupies, in the editor's own content
  // coordinates — the space `pixelPositionForMouseEvent` answers in, and one
  // that survives scrolling, which client coordinates would not. A range the
  // provider left empty stands for the character under the pointer.
  anchorRectFor(editor, range) {
    const component = lumine.views.getView(editor).getComponent();
    const start = component.pixelPositionForScreenPosition(
      editor.screenPositionForBufferPosition(range.start),
    );
    const end = component.pixelPositionForScreenPosition(
      editor.screenPositionForBufferPosition(range.end),
    );
    const oneRow = start.top === end.top;
    return {
      top: start.top,
      bottom: end.top + component.getLineHeight(),
      left: oneRow ? start.left : 0,
      right: oneRow ? Math.max(end.left, start.left + editor.getDefaultCharWidth()) : Infinity,
    };
  }

  // Runs after the pointer rests for `showDelay`, or immediately when trace
  // becomes enabled over the current pointer position.
  async onMouseRemain(editor, event, targetKind, revision) {
    if (this.pointerEditor !== editor || this.pointerRevision !== revision) return;
    // Let the reader finish selecting or copying the open documentation.
    if (this.pointerOverOverlay || this.overlaySelection()) return;
    const editorView = lumine.views.getView(editor);
    if (this.hoverTargetKind(editorView, event) !== targetKind) return;
    const component = editorView.getComponent();
    this.recordPointer(component, event);
    const mouse = this.pointerContent;
    const screenPosition = component.screenPositionForPixelPosition(mouse);
    const point = editor.bufferPositionForScreenPosition(screenPosition);

    // The gutter marks a whole row — a diagnostic's dot, a fold, a git status —
    // and resting on one asks about that row rather than about a position in
    // the text. The mouse event's own coordinates are clamped into the text
    // area, so the row is all that survives of it, and the row is the question.
    const gutter = targetKind === "gutter";
    if (!gutter) {
      // Ignore empty space beyond the end of the line.
      const screen = component.pixelPositionForScreenPosition(screenPosition);
      if (Math.abs(mouse.left - screen.left) >= editor.getDefaultCharWidth()) return;
    }
    if (Boolean(this.currentResult?.gutter) === gutter && this.overlayContains(editor, point))
      return;
    await this.showHoverOverlay(editor, point, { gutter, pointerRevision: revision });
  }

  overlayContains(editor, position) {
    return this.overlayEditor === editor && this.currentMarkerRange?.containsPoint(position);
  }

  // Runs once the cursor has rested in one place for `showDelay`.
  async onCursorRemain(event) {
    if (event.textChanged) return;
    if (this.currentOverlayType === "signature-help" || this.request?.type === "signature-help")
      return;
    const position = event.cursor.getBufferPosition();
    if (this.overlayContains(event.cursor.editor, position)) {
      this.hideTimer.unschedule();
      return;
    }
    if (this.showOnCursorMove) {
      await this.showHoverOverlay(event.cursor.editor, position);
    } else if (this.currentOverlayType === "hover") {
      // The cursor left the hovered symbol; retire the tooltip on the hide
      // delay, the one deadline every way of losing a tooltip goes through.
      this.hideTimer.scheduleUnlessPending();
    }
  }

  // A command or typed trigger supersedes automatic lookups armed before it.
  // A fresh movement can still start a new delay.
  cancelRestTimers() {
    this.mouseMoveTimer.unschedule();
    this.cursorMoveTimer.unschedule();
    this.suppressStationaryPointer();
  }

  async toggleHover(editor) {
    if (!lumine.workspace.isTextEditor(editor) || editor.isDestroyed()) return;
    this.cancelRestTimers();
    const position = editor.getCursorBufferPosition();
    if (this.currentOverlayType === "hover" && this.overlayContains(editor, position))
      return this.unmountOverlay();
    await this.showHoverOverlay(editor, position);
  }

  async toggleSignatureHelp(editor) {
    if (!lumine.workspace.isTextEditor(editor) || editor.isDestroyed()) return;
    this.cancelRestTimers();
    if (this.currentOverlayType === "signature-help" && this.overlayEditor === editor)
      return this.unmountOverlay();
    const provider = this.signatureRegistry.getProviderForEditor(editor);
    if (!provider) return;
    await this.showSignatureHelp(provider, editor, editor.getCursorBufferPosition(), {
      triggerKind: TRIGGER_KIND_INVOKED,
      isRetrigger: false,
    });
  }

  // Asks every hover provider about the position and mounts all of their
  // answers, in the order they were asked. Over the gutter the question is
  // about the whole row rather than a position on it, and only providers with
  // something to say about a row answer it at all.
  async showHoverOverlay(editor, position, { gutter = false, pointerRevision = null } = {}) {
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const registry = this.contextHelp;
    if (!registry || this.disposed || editor.isDestroyed()) return;
    const request = this.beginRequest(editor, "hover", { pointerRevision });
    const current = request.isCurrent;
    try {
      if (!current()) return;
      const result = await registry.request(editor, position, { gutter, signal: request.signal });
      if (!current()) return;
      if (!result) {
        // Nothing to say about this position, which says nothing about the
        // tooltip already open: that one goes on the hide delay, once the
        // pointer has been away from its range for long enough.
        if (this.currentOverlayType === "hover") this.hideTimer.scheduleUnlessPending();
        return;
      }

      const range = result.range;
      // Adjacent symbols can share an endpoint. Only an identical range
      // describes the same target.
      if (
        this.overlayEditor === editor &&
        this.currentOverlayType === "hover" &&
        this.currentMarkerRange &&
        range?.isEqual(this.currentMarkerRange) &&
        Boolean(this.currentResult?.gutter) === gutter
      ) {
        this.hideTimer.unschedule();
        return;
      }

      const rendered = await registry.render(result, { autoWidth: true, signal: request.signal });
      if (!current()) {
        rendered?.dispose();
        return;
      }
      if (!rendered) return;
      rendered.element.classList.add("hover-overlay-view");
      const element = wrapInPanel(rendered.element);

      this.unmountOverlay({ cancelRequest: false });
      if (!current()) {
        rendered.dispose();
        return;
      }
      this.currentMarkerRange = range ?? new Range(position, position);
      this.mountOverlay(editor, this.currentMarkerRange, position, element, {
        type: "hover",
        highlight: true,
        disposeContent: () => rendered.dispose(),
      });
      this.currentResult = result;
      this.updatePanelButton();
    } catch (error) {
      if (current()) {
        this.unmountOverlay();
        console.error(error);
      }
    } finally {
      this.finishRequest(request);
    }
  }

  // Asks the signature provider for help and mounts the rendered signature.
  async showSignatureHelp(provider, editor, position, context) {
    if (this.disposed || editor.isDestroyed()) return;
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const request = this.beginRequest(editor, "signature-help", { provider });
    try {
      if (!request.isCurrent()) return;
      const signatureHelp = await waitWithSignal(
        provider.getSignature(editor, position, context),
        request.signal,
      );
      if (!request.isCurrent()) return;
      const content =
        signatureHelp?.signatures?.length &&
        signatureContent(signatureHelp, lumine.config.get("hover.includeSignatureDocumentation"));
      if (!content) {
        if (this.currentOverlayType === "signature-help") this.unmountOverlay();
        return;
      }
      const anchor = new Range(position, position);
      const reusable = () =>
        this.overlayEditor === editor &&
        this.signatureProvider === provider &&
        this.overlayMarker.isValid();
      const updateAnchor = () => {
        this.currentSignature = content;
        this.currentMarkerRange = anchor;
        this.overlayMarker.setBufferRange(anchor);
      };
      if (reusable() && updateSignatureLabel(this.overlayElement, this.currentSignature, content))
        return updateAnchor();

      const cache = reusable() ? this.signatureMarkdown : new Map();
      const fragment = await renderSignatureContent(content, {
        document: this.document,
        signal: request.signal,
        cache,
      });
      if (!fragment) return;
      if (!request.isCurrent()) {
        destroyEmbeddedEditors(fragment);
        return;
      }
      if (reusable()) {
        // Commit the label and prose together, retaining the decoration and
        // its chosen side even when two parameters have different docs.
        replaceSignatureContent(this.overlayElement, fragment);
        if (request.isCurrent() && reusable()) updateAnchor();
        return;
      }

      this.unmountOverlay({ cancelRequest: false });
      if (!request.isCurrent()) {
        destroyEmbeddedEditors(fragment);
        return;
      }
      this.currentMarkerRange = anchor;
      this.currentSignature = content;
      this.signatureProvider = provider;
      this.signatureMarkdown = cache;
      this.mountOverlay(editor, null, position, createSignaturePanel(fragment), {
        type: "signature-help",
        highlight: false,
        markerInvalidate: "overlap",
      });
    } catch (error) {
      if (request.isCurrent()) console.error(error);
    } finally {
      this.finishRequest(request);
    }
  }

  mountOverlay(
    editor,
    range,
    position,
    element,
    { type, highlight, markerInvalidate = "never", disposeContent = null },
  ) {
    const disposables = new CompositeDisposable();
    const view = lumine.views.getView(editor);
    if (editor !== this.editor) {
      disposables.add(
        this.observeInactiveSource(editor, () => {
          if (this.overlayElement === element) this.unmountOverlay({ cancelRequest: false });
        }),
      );
    }
    element.style.setProperty("--text-editor-width", `${view.getWidth()}px`);
    if (type === "hover") {
      // The wrapper has the panel's intrinsic width. Core reads the resolved
      // margin during placement and refits the panel when its content changes.
      const halfCharacter = editor.getDefaultCharWidth() / 2;
      element.style.marginLeft = `round(nearest, ${halfCharacter}px - 25%, 1px)`;
      // Intrinsic sizing resolves the percentage as zero. Cancel the remaining
      // constant so the wrapper measures exactly the panel's border box.
      element.style.marginRight = `-${Math.round(halfCharacter)}px`;

      // Core briefly disconnects its observer after a resize. A second resize
      // can land in that gap. Refit just the overlays if the arrow still uses
      // the previous margin, without scheduling another editor render.
      let measured = false;
      const placement = new this.domWindow.ResizeObserver(([entry]) => {
        if (this.overlayElement !== element || !element.isConnected) return;
        if (!measured) {
          // Both observers see the initial box, in either registration order.
          measured = true;
          return;
        }
        const width = entry.borderBoxSize[0].inlineSize;
        const margin = element.parentElement.style.getPropertyValue("--overlay-margin-left");
        if (width && parseFloat(margin) !== Math.round(halfCharacter - width / 4))
          view.getComponent().updateOverlayPositions();
      });
      placement.observe(element);
      disposables.add(new Disposable(() => placement.disconnect()));
      disposables.add(
        view.onDidLayoutVisibleLines(() => {
          this.pointerOrigin = null;
        }),
      );
    }

    // Only a hover tooltip answers for a range, and so only it is retired by
    // the pointer leaving one. Signature help follows the caret.
    this.currentAnchorRect =
      type === "hover" ? this.anchorRectFor(editor, range ?? new Range(position, position)) : null;
    this.overlayElement = element;
    this.overlayEditor = editor;
    this.overlayEditorView = view;

    if (highlight) {
      const highlightMarker = editor.markBufferRange(range ?? new Range(position, position), {
        invalidate: "never",
      });
      const highlightDecoration = editor.decorateMarker(highlightMarker, {
        type: "highlight",
        class: "hover-highlight-region",
      });
      disposables.add(
        new Disposable(() => {
          highlightMarker.destroy();
          highlightDecoration.destroy();
        }),
      );
    }

    const overlayMarker = editor.markBufferRange(new Range(position, position), {
      invalidate: markerInvalidate,
    });
    this.overlayMarker = overlayMarker;
    const overlayDecoration = editor.decorateMarker(overlayMarker, {
      type: "overlay",
      class: "hover-overlay",
      position: "tail",
      item: element,
      // Choose a side above the source line when opening, falling back when
      // space is taken. Keep that choice until this overlay is dismissed.
      side: "above",
      lockSide: true,
      priority: 0,
    });
    disposables.add(
      new Disposable(() => {
        overlayMarker.destroy();
        overlayDecoration.destroy();
      }),
    );

    // The overlay takes the focus while the reader drags a selection through
    // it (see `wrapInPanel`), and has to keep it: the editor's hidden input
    // collapses a native selection the moment it is focused, so handing the
    // focus back would take the selection with it. A click that selected
    // nothing has nothing to protect, so that one goes straight back.
    element.addEventListener("mouseup", (event) => {
      if (
        interactiveControl(element, event.target) ||
        interactiveControl(element, this.document.activeElement)
      )
        return;
      if (element.contains(this.document.activeElement) && !this.overlaySelection()) view.focus();
    });

    // A keystroke says the reader is done reading. The focus goes back before
    // the character is delivered, so it lands in the editor rather than in a
    // tooltip that cannot take it — except for the keys that act on the
    // tooltip itself, which is what escape and the copy chord are.
    element.addEventListener(
      "keydown",
      (event) => {
        if (event.target.closest?.(".hover-toolbar")) return;
        if (event.key === "Escape" || event.ctrlKey || event.metaKey) return;
        if (INTERACTIVE_KEYS.has(event.key) && interactiveControl(element, event.target)) return;
        view.focus();
      },
      true,
    );
    // These controls live inside the editor's DOM, so its keymap would also
    // interpret Enter and Tab as editing commands. Stop it at this ancestor,
    // after the control receives it, without preventing Chromium's default
    // action. Modified command chords still reach the keymap as usual.
    element.addEventListener("keydown", (event) => {
      if (event.target.closest?.(".hover-toolbar")) return;
      if (
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        INTERACTIVE_KEYS.has(event.key) &&
        interactiveControl(element, event.target)
      )
        event.stopPropagation();
    });

    // A click that lands anywhere else is done with the tooltip, and says so
    // plainly enough not to wait out the hide delay. In capture, so that
    // whoever handles the click cannot stop this from hearing about it.
    if (type === "hover") {
      const dismissOnOutsideClick = (event) => {
        if (!element.contains(event.target)) this.unmountOverlay();
      };
      this.domWindow.addEventListener("mousedown", dismissOnOutsideClick, true);
      disposables.add(
        new Disposable(() =>
          this.domWindow.removeEventListener("mousedown", dismissOnOutsideClick, true),
        ),
      );
    }

    // The keymap dismisses the overlay with escape through this class.
    view.classList.add("hover-active");
    disposables.add(new Disposable(() => view.classList.remove("hover-active")));

    // Mouse movement within the overlay must not drive the editor hover logic,
    // and reading the tooltip is a reason to keep it rather than to retire it.
    element.addEventListener("mouseenter", () => {
      this.pointerOverOverlay = true;
      this.hideTimer.unschedule();
      // The pointer is on the tooltip now, not on the text. A request still
      // pending for the position it came from would answer for a place the
      // pointer has left, and retire the tooltip being read to do it.
      this.cancelPointerLookup();
    });
    element.addEventListener("mouseleave", () => {
      this.pointerOverOverlay = false;
      if (this.trace && this.currentOverlayType === "hover") this.hideTimer.scheduleUnlessPending();
    });

    // Scrolling outside the panel or over one without scrollable content ends
    // reading. Capture also hears gestures consumed by another dock or editor.
    const reading = new WeakSet();
    let scrollport = null;
    const dismissOnWheel = (event) => {
      if (element.contains(event.target)) {
        scrollport = findScrollport(element, scrollport);
        if (scrollport) {
          reading.add(event);
          return;
        }
      }
      this.suppressStationaryPointer();
      this.clearPointerEditor();
      this.cursorMoveTimer.unschedule();
      this.unmountOverlay();
    };
    this.domWindow.addEventListener("wheel", dismissOnWheel, { capture: true, passive: true });
    disposables.add(
      new Disposable(() => this.domWindow.removeEventListener("wheel", dismissOnWheel, true)),
    );

    // Native scrolling moves the content. A scrollable panel owns the wheel
    // even at its edges and over its padding. Its root draws the arrow outside
    // the box, so the scrollable content may live in a descendant.
    element.addEventListener(
      "wheel",
      (event) => {
        if (reading.has(event)) event.stopPropagation();
      },
      { passive: true },
    );

    // The shared renderer owns its node and embedded editors. Signature help
    // still uses its local renderer and tears down its editors here.
    disposables.add(new Disposable(disposeContent ?? (() => destroyEmbeddedEditors(element))));

    this.currentOverlayType = type;
    this.overlayDisposables = disposables;
  }

  unmountOverlay({ cancelRequest = true } = {}) {
    if (cancelRequest) this.cancelRequest();
    this.pointerOrigin = null;
    this.pointerFrame.cancel();
    // Never leave the focus on an element about to be removed.
    if (this.overlayElement?.contains(this.document.activeElement)) this.overlayEditorView?.focus();
    this.panelActionDisposable?.dispose();
    this.panelActionDisposable = null;
    this.hideTimer?.unschedule();
    this.currentMarkerRange = null;
    this.currentOverlayType = null;
    this.currentResult = null;
    this.currentSignature = null;
    this.signatureProvider = null;
    this.signatureMarkdown = null;
    this.overlayMarker = null;
    this.currentAnchorRect = null;
    this.overlayElement = null;
    this.overlayEditor = null;
    this.overlayEditorView = null;
    // An element removed from under the pointer sends no mouseleave.
    this.pointerOverOverlay = false;
    this.overlayDisposables?.dispose();
    this.overlayDisposables = null;
  }
};
