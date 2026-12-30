// Renders signature help into overlay elements. All markdown goes
// through the editor's built-in `lumine.tools.markdown` API. Ordinary fenced
// code becomes embedded read-only editors. The shared context-help renderer
// handles provider-specific code projections for general hover tooltips.

// Maps a fenced code block's language string to a grammar scope name. Accepts
// either a bare language id (`js`, `python`) or a full scope (`source.js`).
function scopeForFenceName(fenceName) {
  if (fenceName) {
    if (fenceName.includes(".") && lumine.grammars.grammarForScopeName(fenceName)) {
      return fenceName;
    }
    const grammar = lumine.grammars.treeSitterGrammarForLanguageString?.(fenceName);
    if (grammar) return grammar.scopeName;
    if (lumine.grammars.grammarForScopeName(`source.${fenceName}`)) return `source.${fenceName}`;
  }
  return "text.plain";
}

// Renders a markdown string into a DOM fragment. Raw HTML is kept literal
// (`html: false`): language servers routinely mention tags like `<pre>` in
// prose, and the LSP expects clients to neutralize markup anyway.
async function renderMarkdownFragment(markdown, signal) {
  const options = {
    renderMode: "fragment",
    html: false,
    breaks: false,
    handleFrontMatter: false,
    useTaskCheckbox: false,
    transformImageLinks: false,
    transformLegacyLinks: false,
    transformNonFqdnLinks: false,
  };
  const tools = lumine.tools.markdown;
  const html = tools.mayContainMath(markdown)
    ? await tools.renderAsync(markdown, { ...options, math: true, signal })
    : tools.render(markdown, options);
  if (signal?.aborted || !html.trim()) return null;
  const fragment = lumine.tools.markdown.convertToDOM(html);
  if (fragment.querySelector("pre")) {
    await lumine.tools.markdown.applySyntaxHighlighting(fragment, {
      renderMode: "fragment",
      syntaxScopeNameFunc: scopeForFenceName,
      // The overlay is as wide as what it holds, so a code block that took its
      // width from the overlay instead of reporting one would leave the whole
      // tooltip collapsed — a signature-only answer is nothing but code.
      autoWidth: true,
    });
  }
  return fragment;
}

// The overlay is two elements: the container carries the popover chrome and
// draws the pointer arrow outside its own box — which is why it must never
// clip, and why it is the view inside that scrolls (see main.css).
function wrapInPanel(view) {
  // Mark the next block here so a wildcard sibling selector cannot invalidate
  // styles in unrelated lists when their rows change.
  for (const pre of view.querySelectorAll("pre")) {
    pre.nextElementSibling?.classList.add("hover-after-pre");
  }
  const panel = view.ownerDocument.createElement("div");
  panel.classList.add("hover-overlay-view-container");
  // Focusable so that a drag through the tooltip does not hand the focus to
  // the editor around it. The editor element is focusable too, and is the
  // nearest one that a click in the overlay would otherwise find: it takes the
  // focus, passes it straight to its hidden input, and the selection the drag
  // was starting dies in the exchange. The overlay gives the focus back on
  // mouse-up, by which point the selection is made and survives the move.
  panel.tabIndex = -1;
  panel.appendChild(view);
  return panel;
}

function createView(document) {
  const view = document.createElement("div");
  view.classList.add("hover-overlay-view");
  return view;
}

function documentationValue(documentation) {
  if (documentation == null) return "";
  return typeof documentation === "string" ? documentation : (documentation.value ?? "");
}

// Resolves the active parameter's bounds within the signature label. The LSP
// allows a parameter label to be either a substring of the signature label or
// a pair of offsets into it.
function parameterBounds(parameter, signature) {
  const label = parameter.label;
  if (Array.isArray(label)) return label;
  if (typeof label === "string") {
    const start = signature.label.indexOf(label);
    if (start !== -1) return [start, start + label.length];
  }
  return null;
}

// Snapshot only what is displayed. Providers may mutate their answer in
// place, and the same prose can apply to several successive parameters.
function signatureContent(signatureHelp, includeSignatureDocumentation) {
  const signatures = signatureHelp.signatures ?? [];
  const signature = signatures[Math.min(signatureHelp.activeSignature ?? 0, signatures.length - 1)];
  if (!signature?.label) return null;
  const parameter =
    signature.parameters?.[signature.activeParameter ?? signatureHelp.activeParameter ?? 0];
  const bounds = parameter ? parameterBounds(parameter, signature) : null;

  // Preserve the combined Markdown document when both sections are Markdown.
  // A plaintext section must never be fed to Markdown or MathJax.
  const parts = [];
  if (documentationValue(parameter?.documentation)) parts.push(parameter.documentation);
  if (
    (!parts.length || includeSignatureDocumentation) &&
    documentationValue(signature.documentation)
  )
    parts.push(signature.documentation);
  if (parts.length === 2 && parts.every((part) => part.kind !== "plaintext")) {
    parts.splice(0, 2, parts.map(documentationValue).join("\n\n---\n\n"));
  }
  return {
    label: signature.label,
    start: bounds?.[0],
    end: bounds?.[1],
    parts: parts.map((part) => ({
      plaintext: part.kind === "plaintext",
      value: documentationValue(part),
    })),
  };
}

function renderLabel(code, { label, start, end }) {
  if (start == null) {
    code.textContent = label;
    return;
  }
  const active = code.ownerDocument.createElement("span");
  active.classList.add("hover-active-parameter");
  active.textContent = label.slice(start, end);
  code.replaceChildren(label.slice(0, start), active, label.slice(end));
}

function updateSignatureLabel(element, previous, next) {
  if (
    previous.parts.length !== next.parts.length ||
    next.parts.some(
      ({ plaintext, value }, i) =>
        plaintext !== previous.parts[i].plaintext || value !== previous.parts[i].value,
    )
  )
    return false;
  if (next.label !== previous.label || next.start !== previous.start || next.end !== previous.end)
    renderLabel(element.querySelector(".hover-signature code"), next);
  return true;
}

async function renderSignatureContent(content, { document, signal }) {
  if (signal.aborted) return null;
  const view = createView(document);
  const pre = document.createElement("pre");
  pre.classList.add("hover-signature");
  const code = document.createElement("code");
  renderLabel(code, content);
  pre.appendChild(code);
  view.appendChild(pre);
  const { parts } = content;
  for (const [index, part] of parts.entries()) {
    if (index) view.appendChild(document.createElement("hr"));
    if (part.plaintext) {
      const paragraph = document.createElement("p");
      paragraph.style.whiteSpace = "pre-wrap";
      paragraph.textContent = part.value;
      view.appendChild(paragraph);
    } else {
      const fragment = await renderMarkdownFragment(part.value, signal);
      if (fragment) view.appendChild(fragment);
    }
  }
  return wrapInPanel(view);
}

module.exports = {
  signatureContent,
  renderSignatureContent,
  updateSignatureLabel,
  scopeForFenceName,
  wrapInPanel,
};
