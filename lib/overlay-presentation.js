const { Disposable, Range } = require("lumine");
const INTERACTIVE_KEYS = new Set(["Enter", " ", "Spacebar", "Tab"]);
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

function bindPanelAction(element, panel, result, onOpened) {
  const document = element.ownerDocument;
  const domWindow = document.defaultView;
  const lifetime = new domWindow.AbortController();
  const toolbar = document.createElement("div");
  toolbar.classList.add("hover-toolbar");
  const button = document.createElement("button");
  button.type = "button";
  button.classList.add("icon", "icon-book", "native-key-bindings", "hover-open-documentation");
  button.title = "Open in Documentation View";
  button.setAttribute("aria-label", button.title);
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener(
    "click",
    async () => {
      if (lifetime.signal.aborted) return;
      button.disabled = true;
      try {
        const view = await panel.show(result, { focus: false });
        if (view && !view.destroyed && !lifetime.signal.aborted) onOpened();
      } catch (error) {
        console.error(error);
      } finally {
        button.disabled = false;
      }
    },
    { signal: lifetime.signal },
  );
  toolbar.appendChild(button);
  element.prepend(toolbar);
  // Result controls sit inside their surface, clear of its scrollbar. Keep
  // this corner over the content as its height and scroll gutter settle.
  const content = element.querySelector(".hover-overlay-view");
  const placeAction = () => {
    toolbar.style.right = `${Math.max(0, content.offsetWidth - content.clientWidth)}px`;
  };
  const observer = new domWindow.ResizeObserver(placeAction);
  observer.observe(content);

  return new Disposable(() => {
    lifetime.abort();
    observer.disconnect();
    toolbar.remove();
  });
}

function mountPresentation({
  view,
  editor,
  range,
  position,
  element,
  type,
  highlight,
  markerInvalidate,
  disposables,
  onLayout,
  hasSelection,
  onEnter,
  onLeave,
  onWheel,
  dismiss,
}) {
  const document = view.ownerDocument;
  const domWindow = document.defaultView;
  const lifetime = new domWindow.AbortController();
  const { signal } = lifetime;
  disposables.add(new Disposable(() => lifetime.abort()));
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
    const placement = new domWindow.ResizeObserver(([entry]) => {
      if (signal.aborted || !element.isConnected) return;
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
    disposables.add(view.onDidLayoutVisibleLines(onLayout));
  }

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
  element.addEventListener(
    "mouseup",
    (event) => {
      if (
        interactiveControl(element, event.target) ||
        interactiveControl(element, document.activeElement)
      )
        return;
      if (element.contains(document.activeElement) && !hasSelection()) view.focus();
    },
    { signal },
  );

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
    { capture: true, signal },
  );
  // These controls live inside the editor's DOM, so its keymap would also
  // interpret Enter and Tab as editing commands. Stop it at this ancestor,
  // after the control receives it, without preventing Chromium's default
  // action. Modified command chords still reach the keymap as usual.
  element.addEventListener(
    "keydown",
    (event) => {
      if (event.target.closest?.(".hover-toolbar")) return;
      if (
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        INTERACTIVE_KEYS.has(event.key) &&
        interactiveControl(element, event.target)
      )
        event.stopPropagation();
    },
    { signal },
  );

  // A click that lands anywhere else is done with the tooltip, and says so
  // plainly enough not to wait out the hide delay. In capture, so that
  // whoever handles the click cannot stop this from hearing about it.
  if (type === "hover") {
    const dismissOnOutsideClick = (event) => {
      if (!element.contains(event.target)) dismiss();
    };
    domWindow.addEventListener("mousedown", dismissOnOutsideClick, { capture: true, signal });
  }

  // The keymap dismisses the overlay with escape through this class.
  view.classList.add("hover-active");
  disposables.add(new Disposable(() => view.classList.remove("hover-active")));

  element.addEventListener("mouseenter", onEnter, { signal });
  element.addEventListener("mouseleave", onLeave, { signal });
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
    onWheel();
  };
  domWindow.addEventListener("wheel", dismissOnWheel, { capture: true, passive: true, signal });
  // Native scrolling moves the content. A scrollable panel owns the wheel
  // even at its edges and over its padding. Its root draws the arrow outside
  // the box, so the scrollable content may live in a descendant.
  element.addEventListener(
    "wheel",
    (event) => {
      if (reading.has(event)) event.stopPropagation();
    },
    { passive: true, signal },
  );

  return overlayMarker;
}
module.exports = { bindPanelAction, mountPresentation, interactiveControl, INTERACTIVE_KEYS };
