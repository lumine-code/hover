const { CompositeDisposable } = require("lumine");

// The focused editor already has buffer observers. A split or a registered
// fragment only needs them while it owns a lookup or a visible result.
function observeInactiveSource(editor, retire) {
  const buffer = editor.getBuffer();
  return new CompositeDisposable(buffer.onDidChangeText(retire), buffer.onWillReload(retire));
}

// Each window has one live lookup. A newer lookup owns the slot before
// cancellation is delivered to any provider that might call back into Hover.
class OverlayRequests {
  constructor(owner) {
    this.owner = owner;
    this.current = null;
  }

  begin(editor, type, { pointerRevision = null, provider = null } = {}) {
    const previous = this.current;
    const controller = new AbortController();
    const view = lumine.views.getView(editor);
    const request = {
      editor,
      view,
      type,
      provider,
      controller,
      pointer: pointerRevision != null,
      signal: controller.signal,
      isCurrent: () =>
        this.current === request &&
        !this.owner.disposed &&
        !editor.isDestroyed() &&
        this.owner.ownsElement(view) &&
        (pointerRevision == null ||
          (this.owner.pointer.editor === editor &&
            this.owner.pointer.revision === pointerRevision)),
    };
    // Aborting a provider may synchronously start a newer lookup. Publish
    // ownership first so that callback can supersede this request too.
    this.current = request;
    if (this.owner.editor !== editor) {
      const retire = () => {
        if (this.current === request) this.cancel();
      };
      request.source = observeInactiveSource(editor, retire);
      if (!request.pointer) request.source.add(editor.onDidChangeCursorPosition(retire));
    }
    if (previous) this.abortRequest(previous);
    return request;
  }

  abortRequest(request) {
    request.source?.dispose();
    request.controller.abort();
  }

  cancel() {
    const request = this.current;
    this.current = null;
    if (request) this.abortRequest(request);
  }

  finish(request) {
    if (this.current !== request) return;
    this.current = null;
    request.source?.dispose();
  }
}
module.exports = { OverlayRequests, observeInactiveSource };
