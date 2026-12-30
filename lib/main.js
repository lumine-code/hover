const OverlayManager = require("./overlay-manager");
const { CompositeDisposable, Disposable } = require("lumine");
const ProviderRegistry = require("./provider-registry");

function currentService({ registrations }) {
  return registrations.at(-1)?.service ?? null;
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "hover",
      tips: [
        "You can read the documentation of the symbol under the cursor with {{ 'hover:toggle' | keystroke }}",
        "You can see the signature of the call you are inside with {{ 'hover:toggle-signature-help' | keystroke }}",
      ],
    };
  },

  activate() {
    this.managers = new Map();
    const managers = this.managers;
    this.signatureRegistry = new ProviderRegistry((provider) => {
      for (const manager of managers.values()) manager.retireSignatureProvider(provider);
    });
    this.contextHelp = { registrations: [], setter: "setContextHelp", updating: false };
    this.contextHelpPanel = { registrations: [], setter: "setContextHelpPanel", updating: false };
    this.subscriptions = new CompositeDisposable();
    const owner = this.subscriptions;
    this.subscriptions.add(
      lumine.config.observe("hover.trace", (value) => {
        if (this.subscriptions === owner) this.setTrace(value);
      }),
      lumine.commands.add("lumine-workspace", {
        "hover:toggle-trace": {
          description: "Turn mouse-driven hover tooltips on or off in this workspace.",
          checked: () => this.trace,
          didDispatch: () => {
            if (this.subscriptions === owner) this.toggleTrace();
          },
        },
      }),
      lumine.workspace.observeWindows((window) => {
        const manager = this.getManager(window);
        const subscription = window.onWillDestroy(() => {
          this.managers.delete(window);
          owner.remove(subscription);
          manager.dispose();
          subscription.dispose();
        });
        this.subscriptions.add(subscription);
      }),
    );
    this.overlayManager = this.getManager(lumine.workspace.getMainWindow());
  },

  getManager(window) {
    let manager = this.managers.get(window);
    if (!manager) {
      const owner = this.subscriptions;
      manager = new OverlayManager({
        window,
        signatureRegistry: this.signatureRegistry,
        trace: this.trace,
        onToggleTrace: () => {
          if (owner && this.subscriptions === owner && !owner.disposed) this.toggleTrace();
        },
      });
      manager.setContextHelp(currentService(this.contextHelp));
      manager.setContextHelpPanel(currentService(this.contextHelpPanel));
      this.managers.set(window, manager);
    }
    return manager;
  },

  setTrace(value) {
    const trace = Boolean(value);
    if (trace === this.trace) return;
    this.trace = trace;
    for (const manager of this.managers.values()) manager.setTrace(this.trace);
    if (this.managers.size) lumine.commands.invalidateAvailability();
  },

  toggleTrace() {
    this.setTrace(!this.trace);
  },

  deactivate() {
    this.subscriptions?.dispose();
    this.subscriptions = null;
    for (const manager of this.managers?.values() ?? []) manager.dispose();
    this.managers?.clear();
    this.overlayManager = null;
    if (this.contextHelp) this.contextHelp.registrations.length = 0;
    if (this.contextHelpPanel) this.contextHelpPanel.registrations.length = 0;
    this.contextHelp = this.contextHelpPanel = null;
  },

  provideHover() {
    const owner = this.subscriptions;
    const managerFor = (editor) => {
      if (!owner || this.subscriptions !== owner || owner.disposed) return;
      if (!lumine.workspace.isTextEditor(editor) || editor.isDestroyed()) return;
      if (editor.getGrammar() === lumine.grammars.nullGrammar) return;
      const view = lumine.views.getView(editor);
      const manager = this.managers.get(lumine.workspace.getWindowForElement(view));
      if (manager?.ownsElement(view)) return manager;
    };
    return {
      toggle: (editor) => managerFor(editor)?.toggleHover(editor),
      toggleSignatureHelp: (editor) => managerFor(editor)?.toggleSignatureHelp(editor),
    };
  },

  consumeContextHelp(registry) {
    return this.consumeContextService(this.contextHelp, registry);
  },

  consumeContextHelpPanel(panel) {
    return this.consumeContextService(this.contextHelpPanel, panel);
  },

  consumeContextService(slot, service) {
    const owner = this.subscriptions;
    if (!owner || owner.disposed) return;
    const registration = { service };
    const previous = currentService(slot);
    slot.registrations.push(registration);
    if (service !== previous) this.updateContextService(owner, slot);
    return new Disposable(() => {
      if (this.subscriptions !== owner || owner.disposed) return;
      const previous = currentService(slot);
      slot.registrations.splice(slot.registrations.indexOf(registration), 1);
      if (currentService(slot) !== previous) this.updateContextService(owner, slot);
    });
  },

  updateContextService(owner, slot) {
    if (slot.updating) return;
    slot.updating = true;
    try {
      // Replacing a registry can abort a request whose provider synchronously
      // publishes or withdraws a service. Apply the resulting selection next.
      let service;
      do {
        service = currentService(slot);
        for (const manager of this.managers.values()) {
          if (this.subscriptions !== owner || owner.disposed) return;
          manager[slot.setter](service);
        }
      } while (service !== currentService(slot));
    } finally {
      slot.updating = false;
    }
  },

  consumeHoverSignature(provider) {
    return this.signatureRegistry.addProvider(provider);
  },

  consumeStatusBar(service) {
    return service.observeWindows(
      (scopedStatusBar, context) => this.consumeWindowStatusBar(scopedStatusBar, context),
      { windows: "all" },
    );
  },

  consumeWindowStatusBar(statusBar, context) {
    const manager = this.getManager(context.window);
    manager.setStatusBar(statusBar);
    return new Disposable(() => {
      if (manager.statusBar === statusBar) manager.setStatusBar(null);
    });
  },
};
