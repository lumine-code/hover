const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");
const {
  overlayDecorations,
  overlayItem,
  SIGNATURE_HELP,
  frames,
  microtasks,
  openHover,
} = require("./hover-fixture");

let editor, editorView, disposables, addHoverProvider, addSignatureProvider, dispose;
beforeEach(async (t) => {
  ({ editor, editorView, disposables, addHoverProvider, addSignatureProvider, dispose } =
    await openHover(t));
});
afterEach(() => dispose?.());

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

    it("keeps its initial side while open and chooses again after reopening", async () => {
      lumine.commands.dispatch(editorView, "hover:dismiss");
      const component = editorView.getComponent();
      const workspace = lumine.workspace.getElement();
      const previousHeight = workspace.style.height;
      workspace.style.height = "100vh";
      disposables.add(new Disposable(() => (workspace.style.height = previousHeight)));
      const row = () => editorView.querySelector('.line[data-screen-row="0"]');
      const sourceTop = row().getBoundingClientRect().top;
      editorView.style.translate = `0 ${-sourceTop}px`;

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
      editorView.style.translate = `0 ${firstItem.offsetHeight + 32 - sourceTop}px`;
      assert.ok(firstItem.offsetHeight < row().getBoundingClientRect().top);
      component.updateSync();
      await frames(3);
      assert.equal(overlayItem(editor), firstItem);
      assert.equal(firstWrapper.dataset.overlayPosition, "below");

      lumine.commands.dispatch(editorView, "hover:dismiss");
      const reopenedItem = await openOverlay();
      assert.notEqual(reopenedItem, firstItem);
      assert.equal(reopenedItem.closest("lumine-overlay").dataset.overlayPosition, "above");
    });

    it("follows the scroll range when documentation moves into a smaller nested viewport", async () => {
      assert.equal(getComputedStyle(content).overscrollBehaviorY, "contain");
      const scroller = document.createElement("div");
      scroller.style.cssText = "height:24px;width:160px;overflow:auto";
      const child = document.createElement("div");
      child.style.height = "160px";
      scroller.appendChild(child);
      content.style.maxHeight = "none";
      content.replaceChildren(scroller);
      await frames(5);
      assert.equal(getComputedStyle(content).overscrollBehaviorY, "auto");
      assert.equal(getComputedStyle(scroller).overscrollBehaviorY, "contain");
      child.style.height = "12px";
      await frames(5);
      assert.equal(getComputedStyle(scroller).overscrollBehaviorY, "auto");
      wheel(60, 0, child);
      assert.equal(editorWheel.mock.callCount(), 1);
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
      assert.equal(editorView.getScrollTop(), 0);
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

    it("blocks wheel events over padding and siblings when a descendant can scroll", (t) => {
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

      const walk = t.mock.method(document, "createTreeWalker");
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
      assert.equal(walk.mock.calls.filter(({ arguments: [root] }) => root === item).length, 1);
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
