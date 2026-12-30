const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Disposable } = require("lumine");
const {
  overlayDecorations,
  overlayItem,
  frames,
  microtasks,
  openHover,
} = require("./hover-fixture");

let editor,
  editorView,
  disposables,
  showDelay,
  hideDelay,
  timers,
  addHoverProvider,
  pixelFor,
  selectTooltipContents,
  movePointerTo,
  dispose;
beforeEach(async (t) => {
  ({
    editor,
    editorView,
    disposables,
    showDelay,
    hideDelay,
    timers,
    addHoverProvider,
    pixelFor,
    selectTooltipContents,
    movePointerTo,
    dispose,
  } = await openHover(t));
});
afterEach(() => dispose?.());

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
    // Changing the next lookup's delay must not strand a visible tooltip.
    lumine.config.set("hover.showDelay", showDelay + 1);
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
    editorView.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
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

  it("keeps the tooltip when a drag selecting its text crosses into the editor", () => {
    const overlay = overlayItem(editor);
    overlay.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, buttons: 1 }));
    const selection = selectTooltipContents();
    const line = editorView.querySelector('.line[data-screen-row="0"]');
    try {
      line.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
      timers.tick(Math.max(showDelay, hideDelay) * 2);
      assert.equal(overlayItem(editor), overlay);
      assert.equal(selection.isCollapsed, false);
    } finally {
      line.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      selection.removeAllRanges();
    }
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

  timers.enable({ apis: ["setTimeout"] });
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
