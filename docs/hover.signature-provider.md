# hover.signature-provider

Supplies the call signature shown while the user types arguments.

|             |                                                            |
| ----------- | ---------------------------------------------------------- |
| Version     | `1.0.0`                                                    |
| Provided by | `provideHoverSignature()` returning one provider           |
| Consumed by | `consumeHoverSignature(provider)` returning a `Disposable` |
| Owner       | [`hover`](https://github.com/lumine-code/hover)            |

Signature help is triggered by typing; contextual documentation is supplied separately through `context-help.provider` and shared by hover and Documentation View. A language server reaches signature help through an `ide` adapter rather than by implementing this service directly.

## Registration

In your `package.json`:

```json
{
  "providedServices": {
    "hover.signature-provider": {
      "versions": { "1.0.0": "provideHoverSignature" }
    }
  }
}
```

## Contract

```ts
type SignatureProvider = {
  getSignature(
    editor: TextEditor,
    position: Point,
    context: SignatureContext,
  ): Promise<SignatureHelp | null> | SignatureHelp | null;
  grammarScopes?: string[] | Set<string>;
  priority?: number;
};

type SignatureContext = {
  triggerKind: number;
  isRetrigger: boolean;
  triggerCharacter?: string;
};

type Documentation = string | { kind: "plaintext" | "markdown"; value: string };

type SignatureHelp = {
  signatures: Array<{
    label: string;
    documentation?: Documentation;
    parameters?: Array<{ label: string | [number, number]; documentation?: Documentation }>;
  }>;
  activeSignature?: number;
  activeParameter?: number;
};
```

| Member                                    | Description                                                |
| ----------------------------------------- | ---------------------------------------------------------- |
| `getSignature(editor, position, context)` | Required. Return the signature help, or `null` to decline. |
| `grammarScopes`                           | Scope names you serve. Omitting it means every grammar.    |
| `priority`                                | Higher is asked first. Defaults to `0`.                    |

`context.triggerKind` follows the LSP values, and `isRetrigger` is `true` when the popup is already open and being refreshed — typically as the user moves between arguments.

## Minimal example

```js
module.exports = {
  provideHoverSignature() {
    return {
      grammarScopes: ["source.mylang"],
      async getSignature(editor, position, context) {
        const call = await resolveCall(editor, position);
        if (!call) return null;
        return {
          signatures: [{ label: call.signature, parameters: call.parameters }],
          activeSignature: 0,
          activeParameter: call.argumentIndex,
        };
      },
    };
  },
};
```

## Behavior

Unlike hover, **only the highest-priority matching provider is asked** — there is no fallthrough to the next one. A provider that declines for an editor it claims leaves the user with nothing, so scope your `grammarScopes` to what you can actually answer.

A result with an empty `signatures` array is treated as declining and dismisses any open popup.

`activeParameter` is what highlights the argument being typed; without it the popup shows the signature but nothing moves as the user types commas.

Parameter documentation is rendered when supplied. The `hover.includeSignatureDocumentation` setting controls whether the whole signature's documentation is also shown.

Documentation strings and Markdown content support inline TeX such as `$x^2$`, standalone `$$` blocks and fenced `math` blocks. Lumine renders these locally with MathJax. Signature labels, code samples and documentation marked `plaintext` stay literal.

The signature popup and the hover overlay share one slot: showing a signature replaces a visible hover, and vice versa.

A provider that throws logs to the console and shows nothing.

## Teardown

`consumeHoverSignature` returns a `Disposable` that removes the provider. Return it from your consumer method.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
