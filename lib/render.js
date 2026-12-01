// Renders signature help into overlay elements. All markdown goes
// through the editor's built-in `lumine.tools.markdown` API. Ordinary fenced
// code becomes embedded read-only editors. Providers may render descriptive
// code blocks using their own syntax projection. No external markdown or
// sanitizer dependency is needed.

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
async function renderMarkdownFragment(markdown, renderCodeBlock) {
  const html = lumine.tools.markdown.render(markdown, {
    renderMode: "fragment",
    html: false,
    breaks: false,
    handleFrontMatter: false,
    useTaskCheckbox: false,
    transformImageLinks: false,
    transformLegacyLinks: false,
    transformNonFqdnLinks: false,
  });
  if (!html.trim()) return null;
  const fragment = lumine.tools.markdown.convertToDOM(html);
  if (fragment.querySelector("pre")) {
    const signatures = [];
    for (const pre of typeof renderCodeBlock === "function"
      ? fragment.querySelectorAll("pre")
      : []) {
      const code = pre.firstElementChild;
      const language = code?.className.replace(/^language-/, "");
      let signature;
      try {
        signature = await renderCodeBlock({
          text: (code ?? pre).textContent.replace(/\r?\n$/, ""),
          language,
          scopeName: scopeForFenceName(language),
        });
      } catch {
        // Preserve the ordinary fenced block if a provider cannot render it.
      }
      if (!signature) continue;
      const placeholder = document.createComment("provider code block");
      pre.replaceWith(placeholder);
      signatures.push({ placeholder, signature });
    }
    await lumine.tools.markdown.applySyntaxHighlighting(fragment, {
      renderMode: "fragment",
      syntaxScopeNameFunc: scopeForFenceName,
      // The overlay is as wide as what it holds, so a code block that took its
      // width from the overlay instead of reporting one would leave the whole
      // tooltip collapsed — a signature-only answer is nothing but code.
      autoWidth: true,
    });
    for (const { placeholder, signature } of signatures) placeholder.replaceWith(signature);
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
  view.setAttribute("data-scrollbar", "auto");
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

// Builds the overlay element for an LSP `SignatureHelp` result: the active
// signature's label with the active parameter marked by an inline span,
// followed by the rendered documentation.
async function renderSignatureContent(
  signatureHelp,
  { includeSignatureDocumentation = false, document = globalThis.document } = {},
) {
  const signatures = signatureHelp.signatures ?? [];
  const signature = signatures[Math.min(signatureHelp.activeSignature ?? 0, signatures.length - 1)];
  if (!signature?.label) return null;
  const parameter = signature.parameters?.[signatureHelp.activeParameter ?? 0] ?? null;

  const view = createView(document);
  const pre = document.createElement("pre");
  pre.classList.add("hover-signature");
  const code = document.createElement("code");
  const bounds = parameter ? parameterBounds(parameter, signature) : null;
  if (bounds) {
    code.append(signature.label.slice(0, bounds[0]));
    const active = document.createElement("span");
    active.classList.add("hover-active-parameter");
    active.textContent = signature.label.slice(bounds[0], bounds[1]);
    code.appendChild(active);
    code.append(signature.label.slice(bounds[1]));
  } else {
    code.textContent = signature.label;
  }
  pre.appendChild(code);
  view.appendChild(pre);

  let docs = documentationValue(parameter?.documentation);
  const signatureDocs = documentationValue(signature.documentation);
  if (signatureDocs && (includeSignatureDocumentation || !docs)) {
    docs = docs ? `${docs}\n\n---\n\n${signatureDocs}` : signatureDocs;
  }
  if (docs) {
    const fragment = await renderMarkdownFragment(docs);
    if (fragment) view.appendChild(fragment);
  }
  return wrapInPanel(view);
}

module.exports = { renderSignatureContent, scopeForFenceName, wrapInPanel };
