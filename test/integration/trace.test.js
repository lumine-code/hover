const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");
const windowService = require("../../spec/helpers/window-service");
const {
  packageRoot,
  overlayItem,
  SIGNATURE_HELP,
  frames,
  microtasks,
  openHover,
} = require("./hover-fixture");

let editor,
  editorView,
  disposables,
  showDelay,
  mainModule,
  timers,
  addHoverProvider,
  addSignatureProvider,
  addRegisteredEditor,
  pixelFor,
  movePointerTo,
  selectTooltipContents,
  pointerHitTesting,
  dispose;
beforeEach(async (t) => {
  ({
    editor,
    editorView,
    disposables,
    showDelay,
    mainModule,
    timers,
    addHoverProvider,
    addSignatureProvider,
    addRegisteredEditor,
    pixelFor,
    movePointerTo,
    selectTooltipContents,
    pointerHitTesting,
    dispose,
  } = await openHover(t));
});
afterEach(() => dispose?.());

describe("trace mode", () => {
  function pointerEvent(origin, type, buttons, dx = 0) {
    origin.target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        detail: 1,
        button: 0,
        buttons,
        clientX: origin.clientX + dx,
        clientY: origin.clientY,
      }),
    );
  }

  it("does not schedule unused cursor timers on every edit and movement", (t) => {
    const timer = t.mock.method(mainModule.overlayManager.cursorMoveTimer, "schedule");
    editor.setCursorBufferPosition([0, 1]);
    editor.insertText("a");
    assert.equal(timer.mock.callCount(), 0);
    lumine.config.set("hover.showOnCursorMove", true);
    editor.setCursorBufferPosition([0, 0]);
    assert.equal(timer.mock.callCount(), 1);
  });

  it("only refreshes tracing over a held pointer after the button is released", async (t) => {
    const pointer = pointerHitTesting();
    const hover = t.mock.fn(async () => null);
    addHoverProvider(hover);
    const point = pixelFor([0, 1]);
    const at = movePointerTo(point);
    pointer.moveTo(point);
    const manager = mainModule.overlayManager;
    manager.setTrace(false);
    pointerEvent(at, "mousedown", 1);
    try {
      manager.setTrace(true);
      await microtasks();
      assert.equal(hover.mock.callCount(), 0);
    } finally {
      pointerEvent(at, "mouseup", 0);
    }
    manager.setTrace(false);
    manager.setTrace(true);
    await microtasks();
    assert.equal(hover.mock.callCount(), 1);
  });

  it("does not ask for documentation or measure the pointer during a selection drag", async (t) => {
    timers.enable({ apis: ["setTimeout"] });
    const hover = t.mock.fn(async () => ({ contents: { kind: "markdown", value: "symbol" } }));
    addHoverProvider(hover);
    const at = movePointerTo(pixelFor([0, 0]));
    const manager = mainModule.overlayManager;
    const record = t.mock.method(manager.pointer, "record");
    const distance = Math.round(editor.getDefaultCharWidth() * 2);
    pointerEvent(at, "mousedown", 1);
    try {
      for (let n = 1; n <= 24; n++) pointerEvent(at, "mousemove", 1, (distance * n) / 24);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(hover.mock.callCount(), 0);
      assert.equal(record.mock.callCount(), 0);
    } finally {
      pointerEvent(at, "mouseup", 0, distance);
    }
    // Chromium can send an extra zero-motion move at the release point.
    pointerEvent(at, "mousemove", 0, distance);
    pointerEvent(at, "mousemove", 0, distance);
    timers.tick(showDelay);
    await microtasks();
    assert.equal(hover.mock.callCount(), 0);
    assert.equal(record.mock.callCount(), 0);
    assert.equal(overlayItem(editor), null);
    movePointerTo(pixelFor([0, 1]));
    timers.tick(showDelay);
    await microtasks();
    assert.equal(hover.mock.callCount(), 1);
    assert.ok(overlayItem(editor).textContent.includes("symbol"));
  });

  it("cancels the delay on press before a stationary wheel selection", async (t) => {
    timers.enable({ apis: ["setTimeout"] });
    const hover = t.mock.fn(async () => null);
    addHoverProvider(hover);
    const at = movePointerTo(pixelFor([0, 1]));
    pointerEvent(at, "mousedown", 1);
    try {
      timers.tick(showDelay);
      await microtasks();
      assert.equal(hover.mock.callCount(), 0);
    } finally {
      pointerEvent(at, "mouseup", 0);
    }
  });

  it("aborts pending pointer documentation when a press takes over", async () => {
    timers.enable({ apis: ["setTimeout"] });
    const reply = Promise.withResolvers();
    let signal;
    addHoverProvider((_editor, _position, context) => {
      signal = context.signal;
      return reply.promise;
    });
    const at = movePointerTo(pixelFor([0, 1]));
    timers.tick(showDelay);
    await microtasks();
    assert.equal(signal.aborted, false);
    pointerEvent(at, "mousedown", 1);
    pointerEvent(at, "mouseup", 0);
    reply.resolve({ contents: { kind: "markdown", value: "old symbol" } });
    await microtasks();
    assert.equal(signal.aborted, true);
    assert.equal(overlayItem(editor), null);
  });

  describe("pending requests under a stationary pointer", () => {
    let inside;
    beforeEach(() => {
      editor.setSoftWrapped(false);
      editor.setText("add " + "word ".repeat(120) + "\n" + "another line\n".repeat(40));
      editorView.style.height = "100px";
      editorView.getComponent().measureDimensions();
      inside = pixelFor([0, 1]);
      timers.enable({ apis: ["setTimeout"] });
    });

    function scrollDown() {
      editorView.setScrollTop(editorView.getComponent().getLineHeight());
      assert.ok(editorView.getScrollTop() > 0);
    }

    function scrollRight() {
      editorView.setScrollLeft(editor.getDefaultCharWidth() * 8);
      assert.ok(editorView.getScrollLeft() > 0);
    }

    it("projects only the resting pointer and skips repeat work inside the open symbol", async (t) => {
      const help = t.mock.fn(() => ({
        range: [
          [0, 0],
          [0, 3],
        ],
        contents: { kind: "plaintext", value: "first" },
      }));
      addHoverProvider(help);
      const read = t.mock.method(editorView.getComponent(), "pixelPositionForMouseEvent");
      const at = movePointerTo(inside);
      for (let i = 0; i < 80; i++) pointerEvent(at, "mousemove", 0, i % 4);
      assert.equal(read.mock.callCount(), 0);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(read.mock.callCount(), 1);
      const item = overlayItem(editor);
      assert.ok(item);
      const timer = t.mock.method(mainModule.overlayManager.pointer.timer, "schedule");
      read.mock.resetCalls();
      for (let i = 0; i < 80; i++) pointerEvent(at, "mousemove", 0, i % 4);
      assert.equal(read.mock.callCount(), 1);
      await frames(1);
      pointerEvent(at, "mousemove", 0, 2);
      assert.equal(read.mock.callCount(), 2);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(timer.mock.callCount(), 0);
      assert.equal(help.mock.callCount(), 1);
      assert.ok(overlayItem(editor) === item, "The same symbol keeps its tooltip");

      // Changing the viewport between events must invalidate the origin
      // even when a frame hasn't run and the source node is still mounted.
      scrollRight();
      assert.ok(at.target.isConnected);
      pointerEvent(at, "mousemove", 0, 3);
      assert.equal(read.mock.callCount(), 3);
      assert.equal(timer.mock.callCount(), 1);
    });

    it("uses the last pointer in a burst for the hide deadline and the next lookup", async () => {
      lumine.config.set("hover.hideDelay", showDelay / 2);
      addHoverProvider((_editor, position) => {
        const first = position.column < 4;
        return {
          range: first
            ? [
                [0, 0],
                [0, 3],
              ]
            : [
                [0, 4],
                [0, 8],
              ],
          contents: { kind: "plaintext", value: first ? "first" : "second" },
        };
      });
      const at = movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      const item = overlayItem(editor);
      assert.ok(item);
      const distance = Math.round(editor.getDefaultCharWidth() * 5);
      for (const dx of [0, distance, 2]) pointerEvent(at, "mousemove", 0, dx);
      timers.tick(showDelay);
      await microtasks();
      assert.ok(overlayItem(editor) === item, "Returning cancels both deadlines");
      pointerEvent(at, "mousemove", 0, distance);
      timers.tick(showDelay / 2);
      assert.equal(overlayItem(editor), null);
      timers.tick(showDelay / 2);
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("second"));
    });

    it("switches between a gutter diagnostic and source help at the same range", async () => {
      lumine.config.set("hover.hideDelay", showDelay * 2);
      const range = [
        [0, 0],
        [0, 3],
      ];
      const provider = addHoverProvider(() => ({
        range,
        contents: { kind: "plaintext", value: "symbol" },
      }));
      provider.getGutterHelp = () => ({ range, contents: { kind: "plaintext", value: "problem" } });
      const gutter = editorView.querySelector(".gutter-container");
      const rect = gutter.getBoundingClientRect();
      const at = movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("symbol"));
      gutter.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: rect.left + rect.width / 2,
          clientY: at.clientY,
        }),
      );
      timers.tick(showDelay);
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("problem"));
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("symbol"));
    });

    it("aborts the old lookup on movement and ignores a late reply", async () => {
      const old = Promise.withResolvers();
      let signal;
      addHoverProvider((_editor, position, context) => {
        if (position.column > 3) return { contents: { kind: "plaintext", value: "new" } };
        signal = context.signal;
        return old.promise;
      });
      const at = movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      pointerEvent(at, "mousemove", 0);
      assert.equal(signal.aborted, false);
      movePointerTo(pixelFor([0, 6]));
      assert.ok(signal.aborted);
      timers.tick(showDelay);
      await microtasks();
      old.resolve({ contents: { kind: "plaintext", value: "old" } });
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("new"));
    });

    it("resolves the next character when the provider supplied only a point", async () => {
      lumine.config.set("hover.hideDelay", showDelay * 2);
      addHoverProvider((_editor, point) => ({
        contents: { kind: "plaintext", value: "column " + point.column },
      }));
      for (const column of [1, 2]) {
        movePointerTo(pixelFor([0, column]));
        timers.tick(showDelay);
        await microtasks();
        assert.ok(overlayItem(editor).textContent.includes("column " + column));
      }
    });

    it("keeps selected documentation when resting on a different symbol", async (t) => {
      const help = t.mock.fn(() => ({ contents: { kind: "plaintext", value: "read me" } }));
      addHoverProvider(help);
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      editorView.getComponent().updateSync();
      const item = overlayItem(editor);
      const selection = selectTooltipContents();
      try {
        assert.ok(!selection.isCollapsed);
        movePointerTo(pixelFor([0, 6]));
        timers.tick(showDelay * 2);
        await microtasks();
        assert.equal(help.mock.callCount(), 1);
        assert.ok(overlayItem(editor) === item, "Keep the selected tooltip");
      } finally {
        selection.removeAllRanges();
      }
    });

    it("replaces a tooltip without an empty frame when both deadlines match", async (t) => {
      lumine.config.set("hover.hideDelay", showDelay);
      const reply = Promise.withResolvers();
      const help = t.mock.fn((_editor, position) =>
        position.column < 4 ? { contents: { kind: "plaintext", value: "old" } } : reply.promise,
      );
      addHoverProvider(help);
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      await frames();
      const old = overlayItem(editor);
      const at = movePointerTo(pixelFor([0, 6]));
      timers.tick(showDelay / 2);
      // Repainting at the same coordinates must not restart the delay.
      pointerEvent(at, "mousemove", 0);
      timers.tick(showDelay / 2);
      await microtasks();
      assert.equal(help.mock.callCount(), 2);
      assert.ok(
        old.isConnected && overlayItem(editor) === old,
        "Keep the old answer while waiting",
      );
      await frames(1);
      assert.ok(old.isConnected && old.textContent.includes("old"));
      reply.resolve({ contents: { kind: "plaintext", value: "replacement" } });
      await microtasks();
      await frames(1);
      const next = overlayItem(editor);
      assert.ok(next.isConnected && next.textContent.includes("replacement"));
      assert.ok(!old.isConnected);
      timers.tick(showDelay);
      assert.ok(overlayItem(editor) === next, "The first deadline cannot remove its replacement");
    });

    it("bounds the wait for a slow replacement without cancelling its lookup", async () => {
      lumine.config.set("hover.hideDelay", showDelay);
      const reply = Promise.withResolvers();
      let signal;
      addHoverProvider((_editor, position, options) => {
        if (position.column < 4) return { contents: { kind: "plaintext", value: "first" } };
        signal = options.signal;
        return reply.promise;
      });
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      movePointerTo(pixelFor([0, 6]));
      timers.tick(showDelay);
      await microtasks();
      timers.tick(32);
      assert.equal(overlayItem(editor), null);
      assert.equal(signal.aborted, false);
      reply.resolve({ contents: { kind: "plaintext", value: "second" } });
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("second"));
    });

    it("does not extend the original hide deadline during continuous motion", async () => {
      lumine.config.set("hover.hideDelay", showDelay);
      addHoverProvider(() => ({ contents: { kind: "plaintext", value: "first" } }));
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      movePointerTo(pixelFor([0, 6]));
      timers.tick(showDelay - 1);
      movePointerTo(pixelFor([0, 7]));
      timers.tick(1);
      assert.equal(overlayItem(editor), null);
    });

    it("rechecks a replaced token at rest but never looks through another surface", async (t) => {
      const help = t.mock.fn(() => null);
      addHoverProvider(help);
      const line = editorView.querySelector('.line[data-screen-row="0"]');
      const box = editorView.querySelector(".lines").getBoundingClientRect();
      const options = {
        bubbles: true,
        clientX: box.left + inside.left,
        clientY: box.top + inside.top,
      };
      let hit = line;
      const lookup = t.mock.method(document, "elementFromPoint", () => hit);
      for (const next of [
        line,
        editorView.querySelector(".gutter-container"),
        document.body,
        null,
      ]) {
        hit = next;
        const token = document.createElement("span");
        line.appendChild(token);
        token.dispatchEvent(new MouseEvent("mousemove", options));
        token.remove();
        timers.tick(showDelay);
        await microtasks();
      }
      assert.equal(lookup.mock.callCount(), 4);
      assert.equal(help.mock.callCount(), 1);
      assert.ok(help.mock.calls[0].arguments[1].isEqual([0, 1]));
    });

    it("lets a new lookup finish after the old tooltip reaches its hide deadline", async () => {
      lumine.config.set("hover.hideDelay", showDelay + 10);
      const next = Promise.withResolvers();
      let signal;
      addHoverProvider((_editor, position, context) => {
        if (position.column <= 3) return { contents: { kind: "plaintext", value: "first" } };
        signal = context.signal;
        return next.promise;
      });
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("first"));
      movePointerTo(pixelFor([0, 6]));
      timers.tick(showDelay);
      await microtasks();
      timers.tick(10);
      assert.equal(overlayItem(editor), null);
      assert.equal(signal.aborted, false);
      next.resolve({ contents: { kind: "plaintext", value: "second" } });
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("second"));
    });

    it("replaces adjacent ranges that share one endpoint", async () => {
      lumine.config.set("hover.hideDelay", showDelay * 2);
      addHoverProvider((_editor, position) => {
        const first = position.column < 3;
        return {
          range: first
            ? [
                [0, 0],
                [0, 3],
              ]
            : [
                [0, 3],
                [0, 8],
              ],
          contents: { kind: "plaintext", value: first ? "first" : "second" },
        };
      });
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("first"));
      movePointerTo(pixelFor([0, 6]));
      timers.tick(showDelay);
      await microtasks();
      timers.tick(showDelay);
      assert.ok(overlayItem(editor)?.textContent.includes("second"));
    });

    for (const action of ["key", "wheel"]) {
      it(`ignores stationary moves after a ${action} interrupts a delay or lookup`, async (t) => {
        const reply = Promise.withResolvers();
        const help = t.mock.fn(() => reply.promise);
        addHoverProvider(help);
        const interrupt = () =>
          editorView.dispatchEvent(
            action === "key"
              ? new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
              : new WheelEvent("wheel", { bubbles: true, deltaY: 1 }),
          );
        const at = movePointerTo(inside);
        interrupt();
        pointerEvent(at, "mousemove", 0);
        timers.tick(showDelay);
        await microtasks();
        assert.equal(help.mock.callCount(), 0);
        pointerEvent(at, "mousemove", 0, 2);
        timers.tick(showDelay);
        await microtasks();
        assert.equal(help.mock.callCount(), 1);
        interrupt();
        assert.ok(help.mock.calls[0].arguments[2].signal.aborted);
        reply.resolve({ contents: { kind: "plaintext", value: "docs" } });
        pointerEvent(at, "mousemove", 0, 2);
        timers.tick(showDelay);
        await microtasks();
        assert.equal(overlayItem(editor), null);
        pointerEvent(at, "mousemove", 0, 3);
        timers.tick(showDelay);
        await microtasks();
        assert.ok(overlayItem(editor)?.textContent.includes("docs"));
      });
    }

    it("keeps the tooltip being read when a different row's answer arrives late", async () => {
      const reply = Promise.withResolvers();
      let signal;
      addHoverProvider((_editor, position, context) => {
        signal = context.signal;
        if (position.row === 0) return { contents: { kind: "plaintext", value: "first row" } };
        return reply.promise;
      });
      lumine.config.set("hover.hideDelay", showDelay * 2);
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      const item = overlayItem(editor);
      assert.ok(item.textContent.includes("first row"));
      movePointerTo(pixelFor([1, 2]));
      timers.tick(showDelay);
      await microtasks();
      assert.equal(signal.aborted, false);
      item.dispatchEvent(new MouseEvent("mouseenter"));
      reply.resolve({ contents: { kind: "plaintext", value: "next row" } });
      await microtasks();
      assert.equal(overlayItem(editor), item);
      assert.equal(signal.aborted, true);
    });

    it("cancels the delay for the row that moved away", async (t) => {
      const help = t.mock.fn(async () => null);
      addHoverProvider(help);
      movePointerTo(inside);
      scrollDown();
      timers.tick(showDelay);
      await microtasks();
      assert.equal(help.mock.callCount(), 0);
    });

    it("retires a pending answer when an editor hides without detaching", async () => {
      const reply = Promise.withResolvers();
      let signal;
      addHoverProvider((_editor, _position, context) => {
        signal = context.signal;
        return reply.promise;
      });
      const component = editorView.getComponent();
      component.didShow();
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(signal.aborted, false);
      component.didHide();
      assert.ok(editorView.isConnected);
      assert.ok(signal.aborted);
      component.didShow();
      reply.resolve({ contents: { kind: "plaintext", value: "hidden" } });
      await microtasks();
      assert.equal(overlayItem(editor), null);
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      assert.ok(overlayItem(editor));
      component.didHide();
      assert.equal(overlayItem(editor), null);
    });

    it("abandons a provider answer for the previous row and accepts a fresh move", async () => {
      const reply = Promise.withResolvers();
      let signal;
      addHoverProvider((_editor, position, context) => {
        signal = context.signal;
        if (position.row === 0) return reply.promise;
        return { contents: { kind: "plaintext", value: "new row" } };
      });
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(signal.aborted, false);
      scrollDown();
      reply.resolve({ contents: { kind: "plaintext", value: "old row" } });
      await microtasks();
      assert.equal(overlayItem(editor), null);
      assert.equal(signal.aborted, true);

      movePointerTo(pixelFor([1, 2]));
      timers.tick(showDelay);
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("new row"));
    });

    it("disposes documentation rendered after a horizontal scroll", async (t) => {
      const reply = Promise.withResolvers();
      const release = t.mock.fn();
      let signal;
      disposables.add(
        mainModule.consumeContextHelp({
          request: async () => ({ range: null }),
          render: (_result, options) => {
            signal = options.signal;
            return reply.promise;
          },
        }),
      );
      movePointerTo(inside);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(signal.aborted, false);
      scrollRight();
      reply.resolve({ element: document.createElement("div"), dispose: release });
      await microtasks();
      assert.equal(release.mock.callCount(), 1);
      assert.equal(signal.aborted, true);
      assert.equal(overlayItem(editor), null);
    });

    it("keeps a pending row diagnostic when the gutter stays stationary", async () => {
      const reply = Promise.withResolvers();
      const provider = addHoverProvider(async () => null);
      provider.getGutterHelp = () => reply.promise;
      const gutter = editorView.querySelector(".gutter-container");
      const rect = gutter.getBoundingClientRect();
      gutter.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + inside.top,
        }),
      );
      timers.tick(showDelay);
      await microtasks();
      scrollRight();
      reply.resolve({ contents: { kind: "plaintext", value: "row issue" } });
      await microtasks();
      assert.ok(overlayItem(editor)?.textContent.includes("row issue"));
    });

    it("keeps a pending explicit hover at the cursor", async () => {
      const reply = Promise.withResolvers();
      addHoverProvider(() => reply.promise);
      movePointerTo(inside);
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();
      scrollDown();
      reply.resolve({ contents: { kind: "plaintext", value: "explicit docs" } });
      await microtasks();
      assert.ok(overlayItem(editor).textContent.includes("explicit docs"));
    });

    it("keeps pending signature help at the cursor", async () => {
      const reply = Promise.withResolvers();
      addSignatureProvider({ getSignature: () => reply.promise });
      movePointerTo(inside);
      lumine.commands.dispatch(editorView, "hover:toggle-signature-help");
      await microtasks();
      scrollDown();
      reply.resolve(structuredClone(SIGNATURE_HELP));
      await microtasks();
      assert.ok(overlayItem(editor).querySelector(".hover-signature"));
    });

    it("does not let earlier pointer and cursor timers interrupt an explicit signature", async (t) => {
      lumine.config.set("hover.showOnCursorMove", true);
      const help = t.mock.fn(() => ({ contents: { kind: "plaintext", value: "automatic" } }));
      addHoverProvider(help);
      const reply = Promise.withResolvers();
      addSignatureProvider({ getSignature: () => reply.promise });
      editor.setCursorBufferPosition([0, 2]);
      const at = movePointerTo(inside);
      const pending = mainModule.provideHover().toggleSignatureHelp(editor);
      pointerEvent(at, "mousemove", 0);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(help.mock.callCount(), 0);
      reply.resolve(structuredClone(SIGNATURE_HELP));
      await pending;
      assert.ok(overlayItem(editor).querySelector(".hover-signature"));
      movePointerTo(pixelFor([0, 6]));
      timers.tick(showDelay);
      await microtasks();
      assert.equal(help.mock.callCount(), 1);
      assert.ok(overlayItem(editor).textContent.includes("automatic"));
    });

    it("does not reopen an explicit hover from an earlier rest timer", async (t) => {
      const help = t.mock.fn(() => ({ contents: { kind: "plaintext", value: "manual" } }));
      addHoverProvider(help);
      movePointerTo(inside);
      const service = mainModule.provideHover();
      await service.toggle(editor);
      assert.ok(overlayItem(editor));
      await service.toggle(editor);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(help.mock.callCount(), 1);
      assert.equal(overlayItem(editor), null);
    });
  });

  it("keeps cursor tracing quiet while the pointer is held and resumes on keyboard motion", async (t) => {
    timers.enable({ apis: ["setTimeout"] });
    lumine.config.set("hover.trace", false);
    lumine.config.set("hover.showOnCursorMove", true);
    const hover = t.mock.fn(async () => null);
    addHoverProvider(hover);
    const at = movePointerTo(pixelFor([0, 1]));
    pointerEvent(at, "mousedown", 1);
    try {
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 2],
      ]);
      timers.tick(showDelay);
      await microtasks();
      assert.equal(hover.mock.callCount(), 0);
    } finally {
      pointerEvent(at, "mouseup", 0);
    }
    editor.setCursorBufferPosition([0, 1]);
    timers.tick(showDelay);
    await microtasks();
    assert.equal(hover.mock.callCount(), 1);
  });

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
    const checked = () =>
      lumine.commands.getCommandState("hover:toggle-trace", { target: editorView }).checked;
    lumine.commands.dispatch(editorView, "hover:toggle-trace");
    assert.equal(mainModule.overlayManager.trace, false);
    assert.equal(checked(), false);
    assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);
    assert.equal(lumine.config.get("hover.trace"), true);

    lumine.commands.dispatch(lumine.views.getView(lumine.workspace), "hover:toggle-trace");
    assert.equal(mainModule.overlayManager.trace, true);
    assert.equal(checked(), true);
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
