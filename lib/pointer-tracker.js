const { AnimationFrame, Disposable } = require("lumine");
const Timer = require("./timer");

// One pointer per document. Keep input history even when tracing is off
// so enabling it can immediately inspect the current target.
module.exports = class PointerTracker {
  constructor(owner) {
    this.owner = owner;
    const { document, domWindow } = owner;

    this.editor = null;
    this.view = null;
    this.revision = 0;
    this.targetKind = null;
    this.position = null;

    this.content = null;
    this.origin = null;
    this.frame = new AnimationFrame();
    this.scroll = { top: 0, left: 0 };
    this.overOverlay = false;
    this.pendingTarget = null;

    this.timer = new Timer((...args) => {
      this.pendingTarget = null;
      return this.onRest(...args);
    }, domWindow);
    const recordPointerPosition = ({ type, clientX, clientY, buttons }) => {
      const last = this.position;
      // Chromium can follow a release with a mousemove at the exact same
      // coordinates. Keep the selection readable until the pointer moves.
      const stationary = clientX === last?.clientX && clientY === last?.clientY;
      const suppressed = type === "mouseup" || (stationary && last.suppressed);
      this.position = { clientX, clientY, buttons, suppressed, stationary };
    };
    const beginGesture = (event) => {
      recordPointerPosition(event);
      if (this.owner.overlayElement?.contains(event.target)) return;
      // The press can be followed by wheel input without another mousemove.
      // Retire both the pending delay and any request already sent.
      this.cancelPendingHover();
    };
    const clearPointerPosition = () => {
      this.position = null;
      if (this.editor) this.leave(this.editor);
    };
    document.addEventListener("mousemove", recordPointerPosition, true);
    document.addEventListener("mousedown", beginGesture, true);
    document.addEventListener("mouseup", recordPointerPosition, true);
    document.addEventListener("mouseleave", clearPointerPosition);
    domWindow.addEventListener("blur", clearPointerPosition);
    this.listeners = new Disposable(() => {
      document.removeEventListener("mousemove", recordPointerPosition, true);
      document.removeEventListener("mousedown", beginGesture, true);
      document.removeEventListener("mouseup", recordPointerPosition, true);
      document.removeEventListener("mouseleave", clearPointerPosition);
      domWindow.removeEventListener("blur", clearPointerPosition);
    });
  }

  dispose() {
    this.clear();
    this.listeners.dispose();
    this.frame.dispose();
  }

  resetOverlay() {
    this.origin = null;
    this.frame.cancel();
    this.overOverlay = false;
  }

  enterOverlay() {
    this.overOverlay = true;
    this.owner.hideTimer.unschedule();
    this.cancelLookup();
  }

  leaveOverlay() {
    this.overOverlay = false;
    if (this.owner.trace && this.owner.currentOverlayType === "hover")
      this.owner.hideTimer.scheduleUnlessPending();
  }

  refresh() {
    if (this.owner.disposed || !this.position || this.position.buttons) return;
    const { clientX, clientY } = this.position;
    const target = this.owner.document.elementFromPoint(clientX, clientY);
    const editorView = target?.closest?.("lumine-text-editor");
    const editor = editorView?.getModel?.();
    if (!editorView?.isConnected || !this.owner.editorWatches.has(editor) || editor.isDestroyed())
      return;
    this.move(editor, { clientX, clientY, target }, { immediate: true });
  }

  // Only rendered source lines and gutters own editor hover. Decorations are
  // siblings of `.line` within `.lines`; accepting their bubbled events makes
  // their coordinates look like source above or below them.
  targetKindFor(editorView, event) {
    const target = event.target?.nodeType === 1 ? event.target : null;
    if (!target || !editorView.contains(target)) return null;
    if (target.closest("lumine-text-editor") !== editorView) return null;
    if (target.closest(".gutter-container")) return "gutter";
    const line = target.closest(".line:not(.dummy)");
    const lines = line?.parentElement?.parentElement;
    return lines?.classList.contains("lines") && editorView.contains(lines) ? "text" : null;
  }

  move(editor, event, { immediate = false } = {}) {
    if (
      !this.owner.trace ||
      !this.owner.contextHelp ||
      editor.getGrammar() === lumine.grammars.nullGrammar
    )
      return;
    if (this.owner.overlayElement?.contains(event.target)) return;
    // A drag can enter from another window. Do not hit-test, read layout
    // or start a new hover timeout on the way through the editor.
    if (event.buttons) return this.cancelPendingHover(editor);
    if (!immediate && this.position?.suppressed) return;

    const editorView = event.currentTarget ?? lumine.views.getView(editor);
    const targetKind = this.targetKindFor(editorView, event);
    if (
      !immediate &&
      (this.owner.request?.pointer || this.pendingTarget === event.target) &&
      this.position?.stationary &&
      this.editor === editor &&
      this.targetKind === targetKind
    )
      return;
    if (this.owner.request?.pointer) this.owner.requests.cancel();
    this.editor = editor;
    this.view = editorView;
    this.targetKind = targetKind;
    const revision = ++this.revision;
    // Projecting client coordinates reads layout. Only a visible tooltip
    // needs to know immediately when the pointer leaves its range.
    this.content = null;
    if (this.owner.currentOverlayType === "hover") {
      if (targetKind && this.owner.overlayEditor === editor) {
        this.trackMousePosition(editorView, event, targetKind);
        // Multi-row boxes and the one-character fallback for a point can
        // include other positions. Confirm those after the delay.
        if (
          this.track(this.content, revision) &&
          Number.isFinite(this.owner.currentAnchorRect.right) &&
          this.owner.currentMarkerRange &&
          !this.owner.currentMarkerRange.isEmpty()
        ) {
          this.cancelRest();
          return;
        }
      } else {
        this.owner.hideTimer.scheduleUnlessPending();
      }
    }

    if (!targetKind) {
      this.cancelRest();
      return;
    }
    if (immediate) {
      this.cancelRest();
      void this.onRest(editor, event, targetKind, revision);
    } else {
      this.pendingTarget = event.target;
      this.timer.schedule(editor, event, targetKind, revision);
    }
  }

  cancelRest() {
    this.pendingTarget = null;
    this.timer.unschedule();
  }

  // Only delay retirement when this very move started both deadlines.
  // Continued motion and a shorter configured hide delay still win.
  awaitingReplacement(revision) {
    return (
      revision === this.revision &&
      this.timer.duration > 0 &&
      this.timer.duration === this.owner.hideTimer.duration &&
      (this.pendingTarget !== null || this.owner.request?.pointer)
    );
  }

  // The pointer leaving an editor takes its tooltip with it: no further move
  // arrives on that editor to notice it left.
  leave(editor) {
    if (this.editor !== editor) return;
    this.clear();
    if (this.owner.currentOverlayType === "hover") this.owner.hideTimer.scheduleUnlessPending();
  }

  clear() {
    this.editor = null;
    this.view = null;
    this.content = null;
    this.targetKind = null;
    this.revision++;
    this.cancelLookup();
  }

  // Only a pointer lookup depends on the text currently under the mouse.
  // Explicit commands and signature help remain anchored to the cursor.
  cancelLookup() {
    this.origin = null;
    this.frame.cancel();
    this.cancelRest();
    if (this.owner.request?.pointer) this.owner.requests.cancel();
  }

  // A drag can start inside the tooltip and cross into the editor while
  // selecting its text. Stop further lookups without dismissing that content.
  cancelPendingHover(editor) {
    if (this.editor && (!editor || this.editor === editor)) this.clear();
    if (!editor || this.owner.editor === editor) this.owner.cursorMoveTimer.unschedule();
    if (this.owner.request?.type === "hover" && (!editor || this.owner.request.editor === editor))
      this.owner.requests.cancel();
  }

  // A wheel gesture reaching the source editor ends hover reading, even when
  // its viewport cannot move. Scrollable overlays stop it before it gets here.
  wheel(editor) {
    this.suppressStationary();
    this.cancelPendingHover(editor);
    if (this.owner.request?.editor === editor) this.owner.requests.cancel();
    if (this.owner.overlayEditor === editor && this.owner.currentOverlayType === "hover") {
      this.owner.unmountOverlay({ cancelRequest: false });
    }
  }

  // Repainting under a stationary mouse can generate another mousemove.
  // Only actual movement should restart tracing after a key or wheel gesture.
  suppressStationary() {
    if (this.position) this.position.suppressed = true;
  }

  // Scrolling moves the text out from under a pointer that never moved. The
  // content-coordinate delta tells whether it has left the current range.
  scrolled(editor) {
    if (this.overOverlay || this.editor !== editor || !this.targetKind) {
      return;
    }
    this.cancelLookup();
    if (
      this.owner.currentOverlayType !== "hover" ||
      this.owner.overlayEditor !== editor ||
      !this.content
    )
      return;
    const component = this.view?.getComponent();
    if (!component) return;
    this.track({
      left: this.content.left + (component.getScrollLeft() - this.scroll.left),
      top: this.content.top + (component.getScrollTop() - this.scroll.top),
    });
  }

  // Within a burst on one text node only the client coordinates change.
  // Share the viewport origin until the next frame, layout or scroll. A
  // gutter hit is clamped by the editor and cannot use a linear projection.
  trackMousePosition(view, event, kind) {
    const origin = this.origin;
    if (origin && origin.target === event.target && kind === "text") {
      this.content = {
        left: event.clientX - origin.left,
        top: event.clientY - origin.top,
      };
      return;
    }
    this.record(view.getComponent(), event);
    if (kind !== "text") return;
    this.origin = {
      target: event.target,
      left: event.clientX - this.content.left,
      top: event.clientY - this.content.top,
    };
    if (!this.frame.pending) {
      this.frame.schedule(this.owner.domWindow, () => {
        this.origin = null;
      });
    }
  }

  // Where a pointer event falls in the text, and the scroll position that
  // answer was true at.
  record(component, event) {
    this.origin = null;
    this.content = component.pixelPositionForMouseEvent(event);
    this.scroll = { top: component.getScrollTop(), left: component.getScrollLeft() };
  }

  // Asked on every pointer move, ahead of the delay that requests a tooltip,
  // and again whenever the text scrolls. A tooltip belongs to the range it was
  // asked about, and the pointer leaving that range retires it after
  // `hideDelay` whether or not the pointer ever comes to rest — waiting for it
  // to stop is what left the tooltip standing over text it no longer
  // describes.
  track({ left, top }, revision) {
    const rect = this.owner.currentAnchorRect;
    // At column zero a gutter hit and a text hit can map to the same point,
    // but their providers answer different questions.
    const within =
      rect &&
      Boolean(this.owner.currentResult?.gutter) === (this.targetKind === "gutter") &&
      left >= rect.left &&
      left <= rect.right &&
      top >= rect.top &&
      top < rect.bottom;
    if (within) this.owner.hideTimer.unschedule();
    else this.owner.hideTimer.scheduleUnlessPending(revision);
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
  async onRest(editor, event, targetKind, revision) {
    if (this.editor !== editor || this.revision !== revision) return;
    // Let the reader finish selecting or copying the open documentation.
    if (this.overOverlay || this.owner.overlaySelection()) return;
    const editorView = lumine.views.getView(editor);
    // Syntax and semantic highlighting can replace a token or a whole line
    // during the delay. Recheck the live hit only if the previous node left.
    const hit = event.target.isConnected
      ? event
      : { target: this.owner.document.elementFromPoint(event.clientX, event.clientY) };
    if (this.targetKindFor(editorView, hit) !== targetKind) return;
    const component = editorView.getComponent();
    this.record(component, event);
    const mouse = this.content;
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
    if (
      Boolean(this.owner.currentResult?.gutter) === gutter &&
      this.owner.overlayContains(editor, point)
    )
      return;
    await this.owner.showHoverOverlay(editor, point, { gutter, pointerRevision: revision });
  }
};
