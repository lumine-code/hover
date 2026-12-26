const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("hover status action menu", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.workspace.getElement().focus();
    await lumine.packages.activatePackage("status-bar");
    main = (await lumine.packages.activatePackage("hover")).mainModule;
    lumine.config.set("hover.statusBar", true);
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("hover");
    await lumine.workspace.discardEditorWindows();
  });
  it("shows the shared workspace state and keeps click and keyboard on the same command", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const domWindow = extra.getDOMWindow();
    const local = main.overlayManager;
    const remote = main.getManager(extra);
    const element = remote.traceStatusElement;
    const menu = () => lumine.contextMenu.templateForElement(element);
    assert.deepEqual(
      menu().map((item) => item.command),
      ["hover:toggle-trace"],
    );
    const dispatch = t.mock.method(lumine.commands, "dispatch");
    const [tooltip] = lumine.tooltips.findTooltips(element);
    assert.equal(tooltip.options.keyBindingCommand, "hover:toggle-trace");
    assert.equal(tooltip.options.keyBindingExtra, undefined);
    assert.ok(tooltip.getTitle().includes("Click to toggle."));
    element.dispatchEvent(new domWindow.MouseEvent("click", { button: 2 }));
    assert.equal(remote.trace, true);
    assert.equal(dispatch.mock.callCount(), 0);
    element.click();
    assert.deepEqual(
      dispatch.mock.calls.map((call) => call.arguments),
      [[extra.getElement(), menu()[0].command]],
    );
    assert.equal(remote.trace, false);
    assert.equal(menu()[0].checked, false);
    assert.equal(local.trace, false);
    element.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Enter" }));
    assert.equal(menu()[0].checked, true);
    lumine.commands.dispatch(element, menu()[0].command);
    assert.equal(remote.trace, false);
    lumine.config.set("hover.statusBar", false);
    assert.deepEqual(menu(), []);
    element.click();
    assert.equal(remote.trace, false);
  });
});
