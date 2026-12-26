const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

test("uses the hover: command prefix and escape dismissal in the keymap", () => {
  const keymap = lumine.keymaps.readKeymap(path.resolve(__dirname, "../../keymaps/main.json"));
  assert.equal(keymap["lumine-workspace"]["cmdorctrl-k shift-h"], "hover:toggle-trace");
  assert.equal(keymap["lumine-text-editor"]["cmdorctrl-k h"], "hover:toggle");
  assert.equal(keymap["lumine-text-editor"]["cmdorctrl-k j"], "hover:toggle-signature-help");
  assert.equal(keymap["lumine-text-editor.hover-active"]["escape"], "hover:dismiss");
});
