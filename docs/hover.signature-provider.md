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
    options?: { signal?: AbortSignal },
  ): Promise<SignatureHelp | null> | SignatureHelp | null;
  grammarScopes?: string[] | Set<string>;
  priority?: number;
  triggerCharacters?: Set<string>;
  retriggerCharacters?: Set<string>;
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
    activeParameter?: number;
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
| `triggerCharacters`                       | Characters that open or refresh signature help.            |
| `retriggerCharacters`                     | Additional characters that refresh an open signature.      |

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

The selected signature's `activeParameter` takes precedence over the top-level `activeParameter`. Both use zero-based indices. If neither is supplied, Hover selects the first parameter.

Parameter documentation is rendered when supplied. The `hover.includeSignatureDocumentation` setting controls whether the whole signature's documentation is also shown.

Documentation strings and Markdown content support inline TeX such as `$x^2$`, standalone `$$` blocks and fenced `math` blocks. Lumine renders these locally with MathJax. Signature labels, code samples and documentation marked `plaintext` stay literal.

Each editor window shows one popup at a time. When the active parameter changes, Hover updates the label and documentation together. Unchanged documentation retains its scroll position. A different description starts at the top.

Dismissal and superseding requests abort `options.signal`. Forward it to session discovery and the request transport. Keep the signal separate from the LSP context sent to the server. Providers that accept only the first three arguments continue to work. Hover ignores late results.

A provider that throws logs to the console and shows nothing.

## Teardown

`consumeHoverSignature` returns a `Disposable` that removes the registration. Removing the last registration of a provider dismisses its visible signatures and retires its pending requests in every window.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
