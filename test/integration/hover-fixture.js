const path = require("node:path");
const { CompositeDisposable, Disposable } = require("lumine");

function isCloseTo(actual, expected, precision = 2) {
  if (actual === null || expected === null) throw new TypeError("Expected numbers");
  if (Math.abs(expected) === Infinity) return actual === expected;
  const scale = 10 ** (precision + 1);
  return Math.round(Math.abs(expected - actual) * scale) <= (10 ** -precision / 2) * scale;
}

const packageRoot = path.join(__dirname, "../..");

// Flushes pending microtasks so async provider/render chains settle without
// advancing the fake clock.
async function microtasks(count = 40) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

// The overlay reaches the DOM on the editor's next render, and is shown once
// it has been measured and placed. Both take a frame, and the spec clock does
// not drive frames.
async function frames(count = 2) {
  for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame);
}

function overlayDecorations(editor) {
  return editor.getOverlayDecorations().filter((d) => d.getProperties().class === "hover-overlay");
}

function overlayItem(editor) {
  return overlayDecorations(editor)[0]?.getProperties().item ?? null;
}

const SIGNATURE_HELP = {
  signatures: [
    {
      label: "add(a: number, b: number): number",
      documentation: "Adds two numbers.",
      parameters: [
        { label: "a: number", documentation: { kind: "markdown", value: "The **first** addend." } },
        { label: "b: number" },
      ],
    },
  ],
  activeSignature: 0,
  activeParameter: 0,
};

async function openHover(t, { contextHelp = true } = {}) {
  const { mock: testMocks } = t;
  const { timers } = testMocks;
  const text = await lumine.packages.activatePackage("language-text");
  await text.resourceLoadPromise;
  globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
  const disposables = new CompositeDisposable();
  const contextHelpModule = contextHelp
    ? (await lumine.packages.activatePackage("documentation-view")).mainModule
    : null;
  const mainModule = (await lumine.packages.activatePackage(packageRoot)).mainModule;
  const showDelay = lumine.config.get("hover.showDelay");
  const hideDelay = lumine.config.get("hover.hideDelay");
  const editor = await lumine.workspace.open();
  editor.setText("add\nsecond line\n");
  editor.setCursorBufferPosition([0, 0]);
  const editorView = lumine.views.getView(editor);
  editorView.focus();
  await microtasks();

  async function dispose() {
    timers.reset();
    disposables.dispose();
    await lumine.packages.deactivatePackage("hover");
    if (contextHelp) await lumine.packages.deactivatePackage("documentation-view");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  }
  function addHoverProvider(hover, targetEditor = editor) {
    const provider = {
      name: "Hover Stub",
      packageName: "hover-spec",
      priority: 1,
      get grammarScopes() {
        return [targetEditor.getGrammar().scopeName];
      },
      getHelp: hover,
    };
    disposables.add(contextHelpModule.consumeContextHelp(provider));
    return provider;
  }

  function addSignatureProvider({
    getSignature = testMocks.fn(async () => structuredClone(SIGNATURE_HELP)),
    triggerCharacters = () => new Set(["("]),
    retriggerCharacters = () => new Set([","]),
    targetEditor = editor,
  } = {}) {
    const provider = {
      name: "Signature Stub",
      packageName: "hover-spec",
      priority: 1,
      get grammarScopes() {
        return [targetEditor.getGrammar().scopeName];
      },
      get triggerCharacters() {
        return triggerCharacters();
      },
      get retriggerCharacters() {
        return retriggerCharacters();
      },
      getSignature,
    };
    disposables.add(mainModule.consumeHoverSignature(provider));
    return provider;
  }
  function addRegisteredEditor(role = "fragment", text = "add\n") {
    const targetEditor = lumine.workspace.buildTextEditor({ mini: false });
    targetEditor.setGrammar(editor.getGrammar());
    targetEditor.setText(text);
    const targetView = lumine.views.getView(targetEditor);
    targetView.style.height = "100px";
    globalThis.attachToDOM(targetView);
    const registration = lumine.textEditors.add(targetEditor, { role });
    disposables.add(
      new Disposable(() => {
        registration.dispose();
        if (!targetEditor.isDestroyed()) targetEditor.destroy();
        targetView.remove();
      }),
    );
    return { editor: targetEditor, view: targetView, registration };
  }

  // Where a buffer position sits in the editor's content coordinates. The
  // pointer moves below stay on the first row: the component clamps a mouse
  // event to its scroll container, and a spec editor is short.
  function pixelFor(bufferPosition, targetEditor = editor) {
    const targetView = lumine.views.getView(targetEditor);
    const component = targetView.getComponent();
    component.updateSync();
    const { left, top } = component.pixelPositionForScreenPosition(
      targetEditor.screenPositionForBufferPosition(bufferPosition),
    );
    return { left, top: top + component.getLineHeight() / 2 };
  }

  // Selects everything in the mounted overlay, the way a drag across it would.
  // It only takes if the package's stylesheet has turned native selection back
  // on for the overlay, which the editor around it turns off.
  function selectTooltipContents() {
    const range = document.createRange();
    range.selectNodeContents(overlayItem(editor).querySelector(".hover-overlay-view"));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return selection;
  }

  // A pointer event at a content coordinate, carrying the client coordinates
  // the component reads back out of it.
  function movePointerTo({ left, top }, targetEditor = editor) {
    const targetView = lumine.views.getView(targetEditor);
    const component = targetView.getComponent();
    component.updateSync();
    const screenRow = component.screenPositionForPixelPosition({ left, top }).row;
    const line = targetView.querySelector(`.line[data-screen-row="${screenRow}"]`);
    const lines = targetView.querySelector(".lines").getBoundingClientRect();
    const event = new MouseEvent("mousemove", {
      bubbles: true,
      clientX: lines.left + left,
      clientY: lines.top + top,
    });
    line.dispatchEvent(event);
    return event;
  }

  // Synthetic mouse events do not move the native pointer. Supply only the
  // corresponding hit-test result, leaving the editor's coordinate conversion
  // and all mouse/command dispatch on their normal paths.
  function pointerHitTesting() {
    let pointer;
    testMocks.method(document, "elementFromPoint", (clientX, clientY) => {
      if (clientX !== pointer?.clientX || clientY !== pointer?.clientY) return null;
      return pointer.target;
    });
    return {
      moveTo(point, targetEditor = editor) {
        pointer = movePointerTo(point, targetEditor);
      },
      moveToElement(target) {
        const rect = target.getBoundingClientRect();
        pointer = new MouseEvent("mousemove", {
          bubbles: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        });
        target.dispatchEvent(pointer);
      },
    };
  }
  return {
    editor,
    editorView,
    disposables,
    showDelay,
    hideDelay,
    mainModule,
    timers,
    addHoverProvider,
    addSignatureProvider,
    addRegisteredEditor,
    pixelFor,
    selectTooltipContents,
    movePointerTo,
    pointerHitTesting,
    dispose,
  };
}
module.exports = {
  packageRoot,
  isCloseTo,
  overlayDecorations,
  overlayItem,
  SIGNATURE_HELP,
  frames,
  microtasks,
  openHover,
};
