const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Point, Disposable } = require("lumine");
const {
  isCloseTo,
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
  mainModule,
  timers,
  addHoverProvider,
  pixelFor,
  movePointerTo,
  selectTooltipContents,
  dispose;
beforeEach(async (t) => {
  ({
    editor,
    editorView,
    disposables,
    showDelay,
    hideDelay,
    mainModule,
    timers,
    addHoverProvider,
    pixelFor,
    movePointerTo,
    selectTooltipContents,
    dispose,
  } = await openHover(t));
});
afterEach(() => dispose?.());

describe("hover tooltips", () => {
  it("keeps anchor movement on the arrow outside the documentation", async () => {
    addHoverProvider(() => ({ contents: { kind: "markdown", value: "**Example**" } }));
    await mainModule.overlayManager.showHoverOverlay(editor, editor.getCursorBufferPosition());
    await frames();
    const item = overlayItem(editor);
    const wrapper = item.closest("lumine-overlay");
    item.style.width = "240px";
    item.style.maxWidth = "none";
    wrapper.style.setProperty("--overlay-margin-left", "10px");
    const content = item.querySelector("strong");
    for (const offset of [60, 110]) {
      wrapper.style.setProperty("--overlay-anchor-offset", offset + "px");
      for (const arrow of ["::before", "::after"])
        assert.equal(getComputedStyle(item, arrow).left, offset - 6 + "px");
      for (const name of ["--overlay-anchor-offset", "--overlay-margin-left"])
        assert.equal(getComputedStyle(content).getPropertyValue(name), "");
    }
  });

  it("displays and copies a formula-only context help answer", async (t) => {
    addHoverProvider(() => ({ contents: { kind: "markdown", value: "$$x^2$$" } }));
    await mainModule.overlayManager.showHoverOverlay(editor, editor.getCursorBufferPosition());
    await frames();
    const item = overlayItem(editor);
    assert.ok(item.querySelector(".lumine-math-display svg path"));
    assert.ok(item.getBoundingClientRect().width > 0);
    const selection = selectTooltipContents();
    try {
      const copy = t.mock.method(lumine.clipboard, "write", () => {});
      await lumine.commands.dispatch(editorView, "core:copy");
      assert.equal(copy.mock.callCount(), 1);
      assert.equal(copy.mock.calls[0].arguments[0].trim(), "$$x^2$$");
    } finally {
      selection.removeAllRanges();
    }
  });

  it("shows rendered markdown from the provider for hover:toggle, and toggles it away", async (t) => {
    const hover = t.mock.fn(async () => ({
      range: [
        [0, 0],
        [0, 3],
      ],
      contents: { kind: "markdown", value: "**Adds** two `numbers`." },
    }));
    addHoverProvider(hover);
    editor.setCursorBufferPosition([0, 1]);

    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();

    assert.ok(hover.mock.callCount() > 0);
    const [hoveredEditor, point] = hover.mock.calls.at(-1).arguments;
    assert.equal(hoveredEditor, editor);
    assert.equal(point.isEqual([0, 1]), true);

    const decorations = overlayDecorations(editor);
    assert.equal(decorations.length, 1);
    const item = decorations[0].getProperties().item;
    assert.equal(item.classList.contains("hover-overlay-view-container"), true);
    assert.equal(item.querySelector("strong").textContent, "Adds");
    assert.ok(item.textContent.includes("numbers"));

    // The provider range is marked with a highlight decoration.
    const highlights = editor
      .getHighlightDecorations()
      .filter((d) => d.getProperties().class === "hover-highlight-region");
    assert.equal(highlights.length, 1);
    assert.equal(
      highlights[0]
        .getMarker()
        .getBufferRange()
        .isEqual([
          [0, 0],
          [0, 3],
        ]),
      true,
    );

    // Toggling again at the same position dismisses the tooltip.
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 0);
  });

  it("honors the hover delay when showing on cursor rest", async (t) => {
    timers.enable({ apis: ["setTimeout"] });
    lumine.config.set("hover.showOnCursorMove", true);
    const hover = t.mock.fn(async () => ({
      contents: { kind: "markdown", value: "docs" },
    }));
    addHoverProvider(hover);

    editor.setCursorBufferPosition([0, 2]);
    await microtasks();
    assert.equal(hover.mock.callCount(), 0);

    timers.tick(showDelay - 1);
    await microtasks();
    assert.equal(hover.mock.callCount(), 0);
    assert.equal(overlayDecorations(editor).length, 0);

    timers.tick(1);
    await microtasks();
    assert.ok(hover.mock.callCount() > 0);
    assert.equal(overlayDecorations(editor).length, 1);
  });

  it("dismisses the tooltip with the escape-bound dismiss command", async () => {
    addHoverProvider(async () => ({
      range: [
        [0, 0],
        [0, 3],
      ],
      contents: { kind: "markdown", value: "docs" },
    }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);

    // While an overlay is open the editor carries the class that scopes the
    // escape keybinding to it.
    assert.equal(editorView.classList.contains("hover-active"), true);
    const bindings = lumine.keymaps
      .findKeyBindings({ keystrokes: "escape", target: editorView })
      .map((binding) => binding.command);
    assert.ok(bindings.includes("hover:dismiss"));

    lumine.commands.dispatch(editorView, "hover:dismiss");
    assert.equal(overlayDecorations(editor).length, 0);
    assert.equal(editorView.classList.contains("hover-active"), false);
  });

  it("dismisses the tooltip when the cursor leaves the hovered range", async () => {
    timers.enable({ apis: ["setTimeout"] });
    addHoverProvider(async () => ({
      range: [
        [0, 0],
        [0, 3],
      ],
      contents: { kind: "markdown", value: "docs" },
    }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);

    // The cursor leaving is noticed on the show delay and acted on after the
    // hide delay, the one deadline every way of losing a tooltip goes
    // through.
    editor.setCursorBufferPosition([1, 3]);
    timers.tick(showDelay);
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);

    timers.tick(hideDelay);
    assert.equal(overlayDecorations(editor).length, 0);
  });

  it("keeps the tooltip when the next symbol has nothing to say", async () => {
    timers.enable({ apis: ["setTimeout"] });
    // Moving off a symbol onto one no provider answers for — a bracket, a
    // comma — is the pointer leaving, and leaving is the hide delay's to
    // time. An empty answer used to retire the tooltip there and then,
    // which a short show delay turned into an instant disappearance.
    lumine.config.set("hover.showDelay", 1);
    lumine.config.set("hover.hideDelay", 500);
    editor.setText("add and more\n");
    addHoverProvider(async (_editor, point) =>
      point.column <= 3
        ? {
            range: [
              [0, 0],
              [0, 3],
            ],
            contents: { kind: "markdown", value: "docs" },
          }
        : null,
    );

    movePointerTo(pixelFor([0, 1]));
    timers.tick(1);
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);

    movePointerTo(pixelFor([0, 8]));
    timers.tick(1);
    await microtasks();
    assert.equal(overlayDecorations(editor).length, 1);

    timers.tick(499);
    assert.equal(overlayDecorations(editor).length, 0);
  });

  it("stacks what every provider has to say, the highest priority first", async () => {
    // A word can be both wrong and worth explaining. Priority decides the
    // order of the sections, not which of them is heard.
    const documentation = addHoverProvider(async () => ({
      range: [
        [0, 0],
        [0, 3],
      ],
      contents: { kind: "markdown", value: "Adds two numbers." },
    }));
    documentation.priority = 2;
    const diagnostic = addHoverProvider(async () => ({
      range: [
        [0, 0],
        [0, 3],
      ],
      contents: { kind: "markdown", value: "unused variable" },
    }));
    diagnostic.priority = 100;

    editor.setCursorBufferPosition([0, 1]);
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();

    const sections = overlayItem(editor).querySelectorAll(".context-help-section");
    assert.equal(sections.length, 2);
    assert.ok(sections[0].textContent.includes("unused variable"));
    assert.ok(sections[1].textContent.includes("Adds two numbers."));
  });

  it("mounts an element a provider built for itself", async () => {
    // Not every answer is prose: a linter message carries a severity and a
    // rule name that markdown would flatten into text.
    const built = document.createElement("div");
    built.classList.add("provider-built");
    built.textContent = "a message";
    addHoverProvider(async () => ({ contents: { render: () => built } }));

    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();

    const item = overlayItem(editor);
    assert.equal(item.querySelector(".provider-built"), built);
    // The popover drops its prose padding for a section that lays out its own.
    assert.ok(
      item.querySelector(".context-help-section").classList.contains("context-help-provided"),
    );
  });

  it("uses a separate horizontal scrollbar for a wide provider code block", async () => {
    const pre = document.createElement("pre");
    pre.style.cssText = "width: 160px; white-space: pre; overflow: auto";
    pre.textContent = "example".repeat(100);
    addHoverProvider(async () => ({ contents: { render: () => pre } }));
    await mainModule.overlayManager.showHoverOverlay(editor, new Point(0, 0));
    const item = overlayItem(editor);
    editorView.getComponent().updateSync();
    await waitForFrames(() => pre.classList.contains("lumine-scrollport"), { frames: 30 });
    const selector = ".horizontal.is-scrollable > .scrollbar-thumb";
    await waitForFrames(() => item.querySelector(selector)?.getClientRects().length, {
      frames: 30,
    });
    const thumb = item.querySelector(selector);
    assert.equal(getComputedStyle(thumb).cursor, "default");
    thumb.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 50 }));
    assert.ok(pre.scrollLeft > 0);
    assert.equal(item.querySelector(".hover-overlay-view").scrollLeft, 0);
    mainModule.overlayManager.unmountOverlay();
    await frames();
    assert.equal(pre.classList.contains("lumine-scrollport"), false);
  });

  for (const split of ["splitRight", "splitDown"]) {
    it(`takes pointer input above the pane divider after ${split}`, async () => {
      const workspace = lumine.workspace.getElement();
      const previousStyle = workspace.style.cssText;
      workspace.style.cssText = "position:fixed;inset:0;width:560px;height:220px";
      const pane = lumine.workspace.paneForItem(editor);
      const other = pane[split]({ activate: false });
      disposables.add(
        new Disposable(() => {
          other.destroy();
          workspace.style.cssText = previousStyle;
        }),
      );
      const handle = pane.getElement().nextElementSibling;
      editor.setText(" ".repeat(16) + "add");
      editor.setCursorBufferPosition([0, 16]);
      await frames();
      addHoverProvider(async () => ({
        contents: { kind: "plaintext", value: "Documentation for add. ".repeat(100) },
      }));
      await mainModule.overlayManager.showHoverOverlay(editor, editor.getCursorBufferPosition());
      const item = overlayItem(editor);
      // Leave part of each divider exposed beside the popup.
      item.style.width = "240px";
      await frames(4);
      const box = item.getBoundingClientRect();
      const divider = handle.getBoundingClientRect();
      const x = split === "splitRight" ? divider.left : box.left + 30;
      const y = split === "splitDown" ? divider.top : box.top + 40;
      assert.equal(item.contains(document.elementFromPoint(x, y)), true);
      const outside =
        split === "splitRight"
          ? document.elementFromPoint(x, divider.top + 5)
          : document.elementFromPoint(divider.right - 5, y);
      assert.equal(outside, handle);
      mainModule.overlayManager.unmountOverlay();
      editorView.getComponent().updateSync();
      assert.equal(document.elementFromPoint(x, y), handle);
    });
  }

  it("spaces the next element after a provider's pre while preserving separator spacing", async () => {
    const built = document.createElement("div");
    built.innerHTML = `
        <section>
          <pre>Example</pre>
          <!-- Comments are skipped when finding an element's next sibling. -->
          <p>Documentation</p>
          <p>More documentation</p>
          <pre>Another example</pre>
          <hr>
          <pre>Last block</pre>
        </section>
      `;
    addHoverProvider(async () => ({ contents: { render: () => built } }));

    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    editorView.getComponent().updateSync();

    const paragraph = built.querySelector("p");
    const separator = built.querySelector("hr");
    assert.deepEqual(Array.from(built.querySelectorAll(".hover-after-pre")), [
      paragraph,
      separator,
    ]);
    assert.ok(
      isCloseTo(
        Number.parseFloat(getComputedStyle(paragraph).marginTop),
        Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 2,
      ),
    );
    const separatorStyle = getComputedStyle(separator);
    assert.ok(
      isCloseTo(
        Number.parseFloat(separatorStyle.marginTop),
        Number.parseFloat(separatorStyle.fontSize) * 0.6,
      ),
    );

    paragraph.classList.remove("hover-after-pre");
    assert.equal(
      getComputedStyle(paragraph).marginTop,
      getComputedStyle(paragraph.nextElementSibling).marginTop,
    );
  });

  it("preserves tooltip scrolling, prose padding, plain-text breaks and overlay colors", async () => {
    addHoverProvider(async () => ({
      contents: { kind: "markdown", value: "```text\nexample\n```\n\nDocumentation." },
    }));
    addHoverProvider(async () => ({
      contents: { kind: "plaintext", value: "First line\nSecond line" },
    }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    const item = overlayItem(editor);
    item.style.setProperty("--overlay-border-color", "rgb(10, 20, 30)");
    item.style.setProperty("--overlay-background-color", "rgb(240, 250, 255)");
    item.style.setProperty("--overlay-documentation-background-color", "rgb(220, 230, 240)");
    item.style.setProperty("--tool-panel-background-color", "rgb(40, 50, 60)");
    item.style.setProperty("--ui-spacing", "12px");
    editorView.getComponent().updateSync();
    const content = item.querySelector(".context-help-content");
    const toolbar = item.querySelector(".hover-toolbar");
    const sections = item.querySelectorAll(".context-help-section");
    assert.equal(getComputedStyle(item).backgroundColor, "rgb(220, 230, 240)");
    assert.equal(getComputedStyle(toolbar).backgroundColor, "rgb(220, 230, 240)");
    const wrapper = item.closest("lumine-overlay");
    const arrowFill =
      wrapper.dataset.overlayPosition === "above" ? "borderTopColor" : "borderBottomColor";
    assert.equal(getComputedStyle(item, "::after")[arrowFill], "rgb(220, 230, 240)");
    assert.equal(getComputedStyle(toolbar).position, "absolute");
    assert.equal(item.offsetHeight, content.offsetHeight + 2);
    assert.equal(getComputedStyle(content).overflowY, "auto");
    assert.equal(getComputedStyle(content).maxHeight, "300px");
    assert.equal(getComputedStyle(content).userSelect, "text");
    assert.equal(getComputedStyle(sections[0]).paddingTop, "6px");
    assert.equal(getComputedStyle(sections[0]).paddingLeft, "12px");
    assert.equal(getComputedStyle(sections[1]).borderTopColor, "rgb(10, 20, 30)");
    assert.equal(
      getComputedStyle(content.querySelector("lumine-text-editor")).borderTopColor,
      "rgb(10, 20, 30)",
    );
    assert.equal(
      getComputedStyle(content.querySelector(".context-help-plaintext")).whiteSpace,
      "pre-wrap",
    );
  });

  it("renders fenced code blocks as embedded read-only editors and destroys them on dismiss", async () => {
    addHoverProvider(async () => ({
      contents: { kind: "markdown", value: "```js\nlet x = 1;\n```\n\nSome docs." },
    }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();

    const item = overlayItem(editor);
    assert.notEqual(item, null);
    const embedded = item.querySelector("lumine-text-editor");
    assert.notEqual(embedded, null);
    const model = embedded.getModel();
    assert.equal(model.getText(), "let x = 1;");
    assert.ok(item.textContent.includes("Some docs."));

    lumine.commands.dispatch(editorView, "hover:dismiss");
    assert.equal(model.isDestroyed(), true);
  });

  it("sizes the tooltip to a code block when the answer is nothing else", async () => {
    // The overlay is as wide as what it holds, and an answer that is one
    // fenced signature holds a single embedded editor: it has to report its
    // own width or the tooltip collapses to its padding.
    addHoverProvider(async () => ({
      contents: { kind: "markdown", value: "```js\nfunction addTwoNumbers(a, b) {}\n```" },
    }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();

    // The overlay reaches the DOM on the editor's next render, and the code
    // block measures itself the moment it lands there.
    const item = overlayItem(editor);
    editorView.getComponent().updateSync();
    assert.equal(item.isConnected, true);
    assert.ok(item.getBoundingClientRect().width > 100);
  });

  it("passes wheel events from a short code block and tooltip padding to the editor and dismisses", async (t) => {
    addHoverProvider(async () => ({
      contents: { kind: "markdown", value: "```js\nlet x = 1;\n```" },
    }));
    const editorWheel = t.mock.fn();
    editorView.addEventListener("wheel", editorWheel);
    disposables.add(new Disposable(() => editorView.removeEventListener("wheel", editorWheel)));
    for (const targetKind of ["code", "content", "padding"]) {
      lumine.commands.dispatch(editorView, "hover:toggle");
      await microtasks();

      const item = overlayItem(editor);
      const embedded = item.querySelector("lumine-text-editor");
      editorView.getComponent().updateSync();
      embedded.getComponent().updateSync();
      editorView.getComponent().updateSync();
      await frames(3);
      const code = embedded.querySelector(".line");
      assert.notEqual(code, null);
      assert.equal(code.textContent, "let x = 1;");
      assert.equal(getComputedStyle(item).visibility, "visible");

      const targets = { code, content: item.querySelector(".hover-overlay-view"), padding: item };
      editorWheel.mock.resetCalls();
      targets[targetKind].dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 }),
      );
      assert.equal(editorWheel.mock.callCount(), 1);
      assert.equal(overlayItem(editor), null);
    }
  });

  it("sizes an embedded code editor when global soft wrap is enabled", async () => {
    const previousSoftWrap = lumine.config.get("editor.softWrap");
    lumine.config.set("editor.softWrap", true);
    disposables.add(new Disposable(() => lumine.config.set("editor.softWrap", previousSoftWrap)));
    const code = "function wrappedHoverCode(a, b) {}";
    addHoverProvider(async () => ({
      contents: { kind: "markdown", value: `\`\`\`js\n${code}\n\`\`\`` },
    }));

    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();

    const item = overlayItem(editor);
    const embedded = item.querySelector("lumine-text-editor");
    const model = embedded.getModel();
    assert.equal(model.isSoftWrapped(), true);
    assert.equal(model.displayLayer.softWrapColumn, model.unwrappedLineLengthLimit);
    assert.equal(model.getScreenLineCount(), 1);
    assert.equal(model.lineTextForScreenRow(0), code);
    embedded.getComponent().updateSync();
    assert.ok(item.getBoundingClientRect().width > 100);
  });

  it("renders plaintext contents literally and keeps raw HTML in markdown as text", async () => {
    const plainProvider = addHoverProvider(async () => ({
      contents: { kind: "plaintext", value: "a < b & c" },
    }));
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    assert.equal(
      overlayItem(editor).querySelector(".context-help-plaintext").textContent,
      "a < b & c",
    );
    lumine.commands.dispatch(editorView, "hover:dismiss");

    addHoverProvider(async () => ({
      contents: { kind: "markdown", value: "Mentions <pre> tags in prose." },
    }));
    // The first registered provider answers null so the second one is asked.
    plainProvider.getHelp = async () => null;
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    const item = overlayItem(editor);
    assert.equal(item.querySelector("pre"), null);
    assert.ok(item.textContent.includes("<pre>"));
  });

  it("shows nothing when every provider answers null", async (t) => {
    const hover = t.mock.fn(async () => null);
    addHoverProvider(hover);
    lumine.commands.dispatch(editorView, "hover:toggle");
    await microtasks();
    assert.ok(hover.mock.callCount() > 0);
    assert.equal(overlayDecorations(editor).length, 0);
    assert.equal(editorView.classList.contains("hover-active"), false);
  });
});
