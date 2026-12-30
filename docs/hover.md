# hover

Toggle contextual documentation or signature help at a specific text editor's cursor.

|             |                                                  |
| ----------- | ------------------------------------------------ |
| Version     | `1.0.0`                                          |
| Provided by | `provideHover()` returning an overlay service    |
| Consumed by | `consumeHover(service)` returning a `Disposable` |
| Owner       | `hover`                                          |

## Registration

Declare the service in the consumer's `package.json`.

```json
{
  "consumedServices": {
    "hover": {
      "versions": { "^1.0.0": "consumeHover" }
    }
  }
}
```

## Contract

| Required member               | Behavior                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `toggle(editor)`              | Toggle contextual documentation at the editor's current cursor position.                                |
| `toggleSignatureHelp(editor)` | Toggle signature help for the editor. A fresh request uses the cursor position at the time of the call. |

Both operations accept a Lumine `TextEditor` and return a `Promise<void>` or `undefined`. They use the overlay presentation that owns the supplied editor, including editors in detached windows and registered embedded editors. Capture the editor before any asynchronous work that may change focus.

## Minimal example

```js
const { Disposable } = require("lumine");

module.exports = {
  consumeHover(service) {
    const edge = { service };
    this.hover = edge;
    return new Disposable(() => {
      if (this.hover === edge) this.hover = null;
    });
  },

  showDocumentationAtCursor(editor) {
    return this.hover?.service.toggle(editor);
  },
};
```

## Behavior

A destroyed editor, the None grammar, or an editor without an owning presentation is ignored. The available documentation and signature providers determine whether an overlay opens.

Both operations cancel earlier mouse and cursor delays in the target window. Calling `toggle` over a visible signature requests documentation at the caret. Calling it again while that documentation covers the caret dismisses the tooltip.

## Teardown

Release the service reference when its consumer edge is disposed. An instance from an earlier Hover activation ignores further calls.

## Versioning

The provider publishes `1.0.0` and consumers request `^1.0.0`.
