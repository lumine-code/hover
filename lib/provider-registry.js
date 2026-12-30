const { Disposable } = require("lumine");

// Keeps the providers of one service. `grammarScopes` is read through on every
// call: hub providers expose it as a getter whose value changes as language
// server sessions come and go, so it must never be snapshotted.
module.exports = class ProviderRegistry {
  constructor(onRemove) {
    this.providers = [];
    this.onRemove = onRemove;
  }

  addProvider(provider) {
    this.providers.push(provider);
    return new Disposable(() => this.removeProvider(provider));
  }

  removeProvider(provider) {
    const index = this.providers.indexOf(provider);
    if (index === -1) return;
    this.providers.splice(index, 1);
    if (!this.providers.includes(provider)) this.onRemove?.(provider);
  }

  get hasProviders() {
    return this.providers.length > 0;
  }

  // Only one provider is asked. Keep registration order for tied priorities
  // without allocating and sorting a candidate list on every keystroke.
  getProviderForEditor(editor) {
    const grammar = editor.getGrammar();
    if (grammar === lumine.grammars.nullGrammar) return null;
    let best = null;
    for (const provider of this.providers) {
      const scopes = provider.grammarScopes;
      if (
        scopes &&
        !(scopes.has ? scopes.has(grammar.scopeName) : scopes.includes(grammar.scopeName))
      )
        continue;
      if (!best || (provider.priority ?? 0) > (best.priority ?? 0)) best = provider;
    }
    return best;
  }
};
