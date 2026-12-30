const { CompositeDisposable, Disposable, Range, waitWithSignal } = require("lumine");
const { OverlayRequests, observeInactiveSource } = require("./overlay-requests");
const PointerTracker = require("./pointer-tracker");
const Timer = require("./timer");
const {
  bindPanelAction,
  mountPresentation,
  interactiveControl,
  INTERACTIVE_KEYS,
} = require("./overlay-presentation");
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
    this.requests = new OverlayRequests(this);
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
    this.overlayContent = null;
    this.retiredContent = null;

    this.overlayEditor = null;
    this.overlayEditorView = null;

    this.currentMarkerRange = null;
    this.currentOverlayType = null;
    this.currentAnchorRect = null;
    this.overlayElement = null;
    this.showOnCursorMove = false;
    this.trace = trace;
    this.onToggleTrace = onToggleTrace;
    this.statusBar = null;
    this.statusBarTile = null;
    this.traceStatusElement = null;
    this.traceTooltip = null;
    this.showStatusBar = false;
    this.showSignatureWhileTyping = true;
    this.pointer = new PointerTracker(this);
    this.cursorMoveTimer = new Timer((event) => this.onCursorRemain(event), this.domWindow);
    this.hideTimer = new Timer((revision) => {
      // This deadline belongs to the old tooltip. Keep selected text readable
      // and let any lookup for the next symbol finish independently.
      if (this.overlaySelection()) return;
      if (this.pointer.awaitingReplacement(revision)) {
        // The default show and hide timers expire together. Give a fast
        // answer time to replace the panel in one paint. Never renew the
        // grace period if the server is slow or the pointer keeps moving.
        this.hideTimer.scheduleAfter(Math.min(32, this.hideTimer.duration));
        return;
      }
      this.unmountOverlay({ cancelRequest: false });
    }, this.domWindow);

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
      this.pointer.suppressStationary();
      this.pointer.cancelPendingHover();
      if (event.key === "Escape" && this.request?.type === "signature-help") this.requests.cancel();
      if (this.currentOverlayType === "hover") this.unmountOverlay({ cancelRequest: false });
    };
    this.domWindow.addEventListener("keydown", keydown, true);
    this.subscriptions.add(
      new Disposable(() => this.domWindow.removeEventListener("keydown", keydown, true)),
    );

    this.subscriptions.add(
      lumine.config.observe("hover.showDelay", (value) => {
        this.pointer.timer.duration = this.cursorMoveTimer.duration = value ?? 250;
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
          if (this.request && !this.ownsElement(this.request.view)) this.requests.cancel();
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
              this.pointer.cancelPendingHover();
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

  get request() {
    return this.requests.current;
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
    this.pointer.dispose();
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
      this.pointer.clear();
      if (this.request?.type === "hover") this.requests.cancel();
      if (this.currentOverlayType === "hover") this.unmountOverlay({ cancelRequest: false });
    } else if (!wasTracing) {
      this.pointer.refresh();
    }
  }

  toggleTrace() {
    if (this.disposed) return;
    if (this.onToggleTrace) return this.onToggleTrace();
    this.setTrace(!this.trace);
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
    this.pointer.clear();
    if (this.request?.type === "hover") this.requests.cancel();
    if (this.currentOverlayType === "hover") this.unmountOverlay({ cancelRequest: false });
    this.contextHelp = registry;
  }

  setContextHelpPanel(panel) {
    this.contextHelpPanel = panel;
    if (!this.disposed && this.currentOverlayType === "hover") this.updatePanelButton();
  }

  retireSignatureProvider(provider) {
    if (this.request?.provider === provider) this.requests.cancel();
    if (this.signatureProvider === provider) this.unmountOverlay({ cancelRequest: false });
  }

  updatePanelButton() {
    this.panelActionDisposable?.dispose();
    this.panelActionDisposable = null;
    if (!this.contextHelpPanel || !this.currentResult || !this.overlayElement) return;
    this.panelActionDisposable = bindPanelAction(
      this.overlayElement,
      this.contextHelpPanel,
      this.currentResult,
      () => this.unmountOverlay(),
    );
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
    const mouseMoveListener = local((event) => this.pointer.move(editor, event));
    const mouseLeaveListener = local(() => this.pointer.leave(editor));
    const wheelListener = local(() => this.pointer.wheel(editor));
    const retire = () => {
      if (this.pointer.editor === editor) this.pointer.clear();
      if (this.editor === editor) this.cursorMoveTimer.unschedule();
      if (this.request?.editor === editor) this.requests.cancel();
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
      editorView.onDidChangeScrollTop(local(() => this.pointer.scrolled(editor))),
      editorView.onDidChangeScrollLeft(
        local(() => {
          // A horizontal pan leaves the pointed gutter row in place.
          if (this.pointer.targetKind === "text") this.pointer.scrolled(editor);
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
    if (this.pointer.editor === editor) this.pointer.clear();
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
    if (this.pointer.editor === editor) this.pointer.clear();
    if (
      this.currentOverlayType === "hover" ||
      (this.request?.editor === editor && this.request.type === "hover")
    ) {
      this.unmountOverlay();
    } else if (this.request?.editor === editor) {
      this.requests.cancel();
    }
    if (this.showSignatureWhileTyping && this.signatureRegistry.hasProviders)
      this.checkSignatureTrigger(event, editor);
  }

  handleCursorMove(event) {
    if (event.cursor.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (!this.ownsElement(this.editorView)) return;
    if (!event.textChanged && this.request?.editor === event.cursor.editor && !this.request.pointer)
      this.requests.cancel();
    if (
      this.showSignatureWhileTyping &&
      (this.signatureRegistry.hasProviders || this.currentOverlayType === "signature-help")
    )
      this.checkSignatureCursorMove(event);
    if (
      event.textChanged ||
      this.pointer.position?.buttons ||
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
      !this.pointer.position?.buttons && event.cursor.editor.getLastSelection().isEmpty()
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
    this.pointer.cancelRest();
    this.cursorMoveTimer.unschedule();
    this.pointer.suppressStationary();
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
    const request = this.requests.begin(editor, "hover", { pointerRevision });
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

      // An unmeasured column may synchronously flush the editor. Measure
      // while the previous decoration still exists, never between panels.
      const markerRange = range ?? new Range(position, position);
      const anchorRect = this.pointer.anchorRectFor(editor, markerRange);
      if (!current()) {
        rendered.dispose();
        return;
      }
      this.unmountOverlay({ cancelRequest: false, replacingEditor: editor });
      if (!current()) {
        rendered.dispose();
        this.releaseRetiredContent();
        return;
      }
      this.currentMarkerRange = markerRange;
      this.mountOverlay(editor, markerRange, position, element, {
        type: "hover",
        highlight: true,
        anchorRect,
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
      this.requests.finish(request);
    }
  }

  // Asks the signature provider for help and mounts the rendered signature.
  async showSignatureHelp(provider, editor, position, context) {
    if (this.disposed || editor.isDestroyed()) return;
    if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const request = this.requests.begin(editor, "signature-help", { provider });
    try {
      if (!request.isCurrent()) return;
      const signatureHelp = await waitWithSignal(
        provider.getSignature(editor, position, context, { signal: request.signal }),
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
      this.requests.finish(request);
    }
  }

  mountOverlay(
    editor,
    range,
    position,
    element,
    { type, highlight, markerInvalidate = "never", disposeContent = null, anchorRect = null },
  ) {
    const disposables = new CompositeDisposable();
    const view = lumine.views.getView(editor);
    if (editor !== this.editor) {
      disposables.add(
        observeInactiveSource(editor, () => {
          if (this.overlayElement === element) this.unmountOverlay({ cancelRequest: false });
        }),
      );
    }
    // Only a hover tooltip answers for a range, and so only it is retired by
    // the pointer leaving one. Signature help follows the caret.
    this.currentAnchorRect = anchorRect;
    this.overlayElement = element;
    this.overlayEditor = editor;
    this.overlayEditorView = view;

    this.overlayMarker = mountPresentation({
      view,
      editor,
      range,
      position,
      element,
      type,
      highlight,
      markerInvalidate,
      disposables,
      onLayout: () => {
        this.pointer.origin = null;
        if (this.retiredContent && !this.retiredContent.element.isConnected)
          this.releaseRetiredContent();
      },
      hasSelection: () => this.overlaySelection(),
      onEnter: () => this.pointer.enterOverlay(),
      onLeave: () => this.pointer.leaveOverlay(),
      onWheel: () => {
        this.pointer.suppressStationary();
        this.pointer.clear();
        this.cursorMoveTimer.unschedule();
        this.unmountOverlay();
      },
      dismiss: () => this.unmountOverlay(),
    });
    // The shared renderer owns its node and embedded editors. Signature help
    // still uses its local renderer and tears down its editors here.
    this.overlayContent = new Disposable(disposeContent ?? (() => destroyEmbeddedEditors(element)));

    this.currentOverlayType = type;
    this.overlayDisposables = disposables;
  }

  releaseRetiredContent() {
    const retired = this.retiredContent;
    this.retiredContent = null;
    retired?.content.dispose();
  }

  unmountOverlay({ cancelRequest = true, replacingEditor = null } = {}) {
    if (cancelRequest) this.requests.cancel();
    this.pointer.resetOverlay();
    // Never leave the focus on an element about to be removed.
    if (this.overlayElement?.contains(this.document.activeElement)) this.overlayEditorView?.focus();
    this.panelActionDisposable?.dispose();
    this.panelActionDisposable = null;
    this.hideTimer?.unschedule();
    // Core reconciles the two decorations in its next render. Disposing the
    // old renderer now would empty the still-mounted panel for a frame. Drop
    // its controls immediately but keep at most one inert answer until then.
    let content = this.overlayContent;
    this.overlayContent = null;
    if (
      replacingEditor &&
      replacingEditor === this.overlayEditor &&
      this.currentOverlayType === "hover" &&
      this.overlayElement.isConnected
    ) {
      this.releaseRetiredContent();
      this.overlayElement.inert = true;
      this.retiredContent = { element: this.overlayElement, content };
      content = null;
    }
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
    const disposables = this.overlayDisposables;
    this.overlayDisposables = null;
    disposables?.dispose();
    content?.dispose();
    if (!replacingEditor) this.releaseRetiredContent();
  }
};
