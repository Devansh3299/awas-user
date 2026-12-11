function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatInlineMarkdown(line: string): string {
  let out = escapeHtml(line);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return out;
}

function csvToMarkdownTable(csvText: string): string {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) return '_Empty CSV dataset._';
  const parseRow = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQuotes = false;
        else cur += ch;
      } else if (ch === '"') inQuotes = true;
      else if (ch === ',') { out.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    out.push(cur.trim());
    return out;
  };
  const headers = parseRow(lines[0]);
  const rows = lines.slice(1).map(parseRow);
  const esc = (v: string) => v.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  return [
    `| ${headers.map(esc).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${headers.map((_, idx) => esc(r[idx] ?? '')).join(' | ')} |`),
  ].join('\n');
}

function markdownToHtmlBlocks(markdown: string): string {
  const lines = String(markdown || '').split(/\r?\n/);
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) { i++; continue; }
    if (trimmed.startsWith('```')) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) { code.push(lines[i]); i++; }
      i++;
      blocks.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const h = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (h) { blocks.push(`<h${h[1].length}>${formatInlineMarkdown(h[2])}</h${h[1].length}>`); i++; continue; }
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) { blocks.push('<hr />'); i++; continue; }
    if (trimmed.includes('|') && i + 1 < lines.length && /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(lines[i + 1].trim())) {
      const parseTbl = (r: string) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headers = parseTbl(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') { rows.push(parseTbl(lines[i])); i++; }
      blocks.push(`<table><thead><tr>${headers.map((x) => `<th>${formatInlineMarkdown(x)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td>${formatInlineMarkdown(r[idx] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) { items.push(`<li>${formatInlineMarkdown(lines[i].trim().replace(/^[-*+]\s+/, ''))}</li>`); i++; }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) { items.push(`<li>${formatInlineMarkdown(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`); i++; }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    const para: string[] = [trimmed];
    i++;
    while (i < lines.length && lines[i].trim() !== '' && !/^(#{1,4}\s+|[-*+]\s+|\d+\.\s+|```|---|\*\*\*)/.test(lines[i].trim())) {
      para.push(lines[i].trim());
      i++;
    }
    blocks.push(`<p>${para.map(formatInlineMarkdown).join(' ')}</p>`);
  }
  return blocks.join('\n');
}

export function stripHtmlEnhancements(html: string): string {
  return html
    .replace(/<div class="awas-doc-topbar" id="awasDocTopbar">[\s\S]*?<\/div>\s*<\/div>/i, '')
    .replace(/<div class="awas-chat-dock" id="awasChatDock">[\s\S]*$/i, '</body>\n</html>')
    .replace(/padding:\s*32px\s+16px\s+\d+px;/i, 'padding: 24px 16px;')
    .replace(/body\s*\{\s*padding-bottom:\s*\d+px\s*!important;\s*\}/i, 'body { padding-bottom: 24px !important; }');
}

export function renderInteractiveDocumentHtml(opts: {
  title: string;
  projectTitle?: string;
  format?: string;
  content: string;
  modelUsed?: string;
}): string {
  const title = opts.title || 'Generated Document';
  const projectTitle = opts.projectTitle || 'AWAS Deliverable';
  const format = (opts.format || 'markdown').toLowerCase();
  const initialModel = opts.modelUsed && opts.modelUsed !== 'default' ? opts.modelUsed : 'google/gemma-4-12b-qat';
  const bodyHtml =
    format === 'html' && !/<html[\s>]/i.test(opts.content)
      ? opts.content
      : markdownToHtmlBlocks(format === 'csv' ? csvToMarkdownTable(opts.content) : opts.content);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} — ${escapeHtml(projectTitle)}</title>
  <script>if (window.self !== window.top || /[?&]embed=1/.test(window.location.search)) document.documentElement.classList.add('awas-embedded');</script>
  <link href="https://cdn.jsdelivr.net/npm/quill@2/dist/quill.snow.css" rel="stylesheet" />
  <style>
    :root { color-scheme: light; --text: #111827; --muted: #4b5563; --border: #e5e7eb; --bg: #f9fafb; --card: #ffffff; --accent: #1d4ed8; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px 16px 145px; background: var(--bg); color: var(--text); font-family: "Segoe UI", system-ui, -apple-system, sans-serif; line-height: 1.6; }
    .doc { max-width: 920px; margin: 0 auto; background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 40px 48px; box-shadow: 0 2px 12px rgba(0,0,0,0.04); }
    .doc-meta { font-size: 13px; color: var(--muted); border-bottom: 2px solid var(--border); padding-bottom: 12px; margin-bottom: 24px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
    h1 { font-size: 26px; margin: 0 0 14px; color: #0f172a; }
    h2 { font-size: 20px; margin: 28px 0 10px; padding-bottom: 6px; border-bottom: 1px solid var(--border); color: #1e293b; }
    h3 { font-size: 16px; margin: 20px 0 8px; color: var(--accent); }
    p { margin: 0 0 12px; }
    ul, ol { margin: 0 0 14px; padding-left: 22px; }
    table { width: 100%; border-collapse: collapse; margin: 14px 0 20px; font-size: 14px; }
    th, td { border: 1px solid var(--border); padding: 8px 10px; text-align: left; vertical-align: top; }
    th { background: #f3f4f6; font-weight: 600; }
    pre { background: #0f172a; color: #f8fafc; padding: 12px 14px; border-radius: 6px; overflow-x: auto; font-size: 13px; }
    code { background: #f3f4f6; padding: 1px 5px; border-radius: 4px; font-size: 0.9em; }
    pre code { background: none; padding: 0; }
    .awas-doc-topbar { max-width: 920px; margin: 0 auto 12px; display: flex; align-items: center; justify-content: space-between; gap: 12px; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px 16px; box-shadow: 0 2px 8px rgba(0,0,0,0.04); }
    .awas-doc-topbar-left { display: flex; align-items: center; gap: 10px; font-size: 13px; color: #334155; font-weight: 600; min-width: 0; }
    .awas-save-status { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: #f1f5f9; color: #475569; }
    .awas-save-status.dirty { background: #fef3c7; color: #92400e; }
    .awas-save-status.saved { background: #dcfce7; color: #166534; }
    .awas-save-status.error { background: #fee2e2; color: #991b1b; }
    .awas-doc-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .awas-icon-btn { width: 34px; height: 34px; border: 1px solid #e2e8f0; background: #ffffff; color: #334155; border-radius: 9px; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: all 0.15s; padding: 0; }
    .awas-icon-btn:hover:not(:disabled) { background: #f8fafc; border-color: #cbd5e1; color: #0f172a; }
    .awas-icon-btn.active { background: #eef2ff; border-color: #818cf8; color: #4338ca; }
    .awas-icon-btn.primary { background: #4f46e5; border-color: #4f46e5; color: #ffffff; }
    .awas-icon-btn.primary:hover:not(:disabled) { background: #4338ca; border-color: #4338ca; }
    .awas-icon-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .ql-toolbar.ql-snow { border-radius: 8px 8px 0 0; border-color: #e5e7eb; background: #f8fafc; }
    .ql-container.ql-snow { border-radius: 0 0 8px 8px; border-color: #e5e7eb; font-family: inherit; font-size: inherit; }
    .ql-editor { padding: 16px 4px; min-height: 300px; line-height: 1.6; }
    .awas-chat-dock { position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%); width: min(680px, calc(100vw - 24px)); z-index: 9999; }
    .awas-chat-panel { display: none; flex-direction: column; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; box-shadow: 0 16px 40px rgba(15, 23, 42, 0.14); margin-bottom: 10px; overflow: hidden; max-height: 480px; }
    .awas-chat-panel.open { display: flex; }
    .awas-chat-header { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-weight: 700; color: #0f172a; }
    .awas-chat-badge { font-size: 10px; font-weight: 600; color: #4f46e5; background: #eef2ff; border: 1px solid #c7d2fe; padding: 2px 8px; border-radius: 999px; }
    .awas-chat-messages { flex: 1; overflow-y: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; min-height: 180px; max-height: 380px; font-size: 13px; }
    .awas-msg { max-width: 86%; padding: 9px 12px; border-radius: 12px; line-height: 1.5; word-break: break-word; white-space: pre-wrap; }
    .awas-msg.user { align-self: flex-end; background: #4f46e5; color: #ffffff; border-bottom-right-radius: 4px; }
    .awas-msg.assistant { align-self: flex-start; background: #f1f5f9; color: #0f172a; border-bottom-left-radius: 4px; }
    .awas-msg.assistant a { color: #4f46e5; font-weight: 600; text-decoration: underline; }
    .awas-chat-pill { display: flex; flex-direction: column; gap: 8px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 18px; padding: 12px 14px 10px; min-height: 86px; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.13); }
    .awas-chat-input-row { display: flex; align-items: center; gap: 10px; }
    .awas-chat-footer-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 6px; border-top: 1px solid #f1f5f9; }
    .awas-chat-model-wrap { position: relative; display: inline-flex; align-items: center; }
    .awas-model-trigger { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; border: 1px solid #e4e4e7; background: #fafafa; color: #27272a; font-size: 11px; font-weight: 600; cursor: pointer; max-width: 220px; }
    .awas-model-dot { width: 7px; height: 7px; border-radius: 999px; background: #10b981; box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.18); flex-shrink: 0; }
    .awas-model-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .awas-model-popover { display: none; position: absolute; bottom: calc(100% + 8px); left: 0; width: 300px; max-height: 280px; overflow-y: auto; background: #ffffff; border: 1px solid #e4e4e7; border-radius: 16px; box-shadow: 0 16px 40px rgba(15, 23, 42, 0.16); padding: 10px; z-index: 10001; }
    .awas-model-popover.open { display: block; }
    .awas-model-popover-hdr { display: flex; align-items: center; justify-content: space-between; padding: 2px 4px 8px; margin-bottom: 6px; border-bottom: 1px solid #f4f4f5; font-size: 12px; font-weight: 700; color: #18181b; }
    .awas-model-group-lbl { font-size: 10px; font-weight: 700; text-transform: uppercase; color: #71717a; padding: 6px 6px 4px; }
    .awas-model-item { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 8px; border: none; background: transparent; border-radius: 10px; font-size: 12px; color: #27272a; cursor: pointer; text-align: left; }
    .awas-model-item:hover { background: #f4f4f5; }
    .awas-model-item.active { background: #eef2ff; color: #4338ca; font-weight: 600; }
    .awas-model-item-sub { font-size: 10px; color: #71717a; display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 210px; }
    .awas-chat-actions-right { display: flex; align-items: center; gap: 6px; }
    .awas-chat-icon { width: 34px; height: 34px; border-radius: 10px; background: linear-gradient(135deg, #6366f1, #7c3aed); color: #ffffff; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
    .awas-chat-input { flex: 1; border: none; outline: none; font-size: 14px; color: #0f172a; background: transparent; min-width: 0; padding: 4px 0; }
    .awas-chat-send { width: 34px; height: 34px; border-radius: 10px; border: none; background: #6366f1; color: #ffffff; display: flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0; }
    .awas-chat-toggle { width: 30px; height: 30px; border-radius: 8px; border: none; background: transparent; color: #64748b; display: flex; align-items: center; justify-content: center; cursor: pointer; }
    .awas-embedded body { padding-bottom: 24px !important; }
    .awas-embedded .awas-doc-topbar, .awas-embedded .ql-toolbar, .awas-embedded .awas-chat-dock { display: none !important; }
    @media print { body { background: #fff; padding: 0; } .doc { border: none; box-shadow: none; padding: 0; max-width: none; } .awas-doc-topbar, .ql-toolbar, .awas-chat-dock { display: none !important; } }
  </style>
</head>
<body>
  <div class="awas-doc-topbar" id="awasDocTopbar">
    <div class="awas-doc-topbar-left">
      <span>${escapeHtml(title)}</span>
      <span class="awas-save-status" id="awasSaveStatus">Read-Only</span>
    </div>
    <div class="awas-doc-actions">
      <button type="button" class="awas-icon-btn" id="awasEditToggleBtn" title="Edit with Quill" aria-label="Edit with Quill">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
      </button>
      <button type="button" class="awas-icon-btn primary" id="awasSaveBtn" title="Save changes" aria-label="Save changes">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
      </button>
      <button type="button" class="awas-icon-btn" id="awasDownloadPdfBtn" title="Download as PDF" aria-label="Download as PDF">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
      </button>
    </div>
  </div>
  <main class="doc">
    <div class="doc-meta">
      <span><strong>Project:</strong> ${escapeHtml(projectTitle)}</span>
      <span><strong>Document:</strong> ${escapeHtml(title)}</span>
      <span><strong>Agent:</strong> <code>multi-format-document-agent</code></span>
      <span><strong>Model:</strong> <code>${escapeHtml(initialModel)}</code></span>
    </div>
    <!-- AWAS_DOC_CONTENT_START --><div id="doc-content" class="doc-content">
    ${bodyHtml}
    </div><!-- AWAS_DOC_CONTENT_END -->
  </main>
  <div class="awas-chat-dock" id="awasChatDock">
    <div class="awas-chat-panel" id="awasChatPanel">
      <div class="awas-chat-header">
        <div style="display:flex;align-items:center;gap:8px;">
          <span>Multi-Format Document &amp; Data Agent</span>
          <span class="awas-chat-badge">multi-format-document-agent</span>
        </div>
        <button type="button" class="awas-chat-toggle" id="awasChatClose">&#x2715;</button>
      </div>
      <div class="awas-chat-messages" id="awasChatMessages">
        <div class="awas-msg assistant">Hi! I am the Multi-Format Document &amp; Data Agent. Ask me to summarize, update, or export this document to PDF, Word (.docx), or CSV.</div>
      </div>
    </div>
    <form class="awas-chat-pill" id="awasChatForm">
      <div class="awas-chat-input-row">
        <div class="awas-chat-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.912 5.813a2 2 0 0 0 1.275 1.275L21 12l-5.813 1.912a2 2 0 0 0-1.275 1.275L12 21l-1.912-5.813a2 2 0 0 0-1.275-1.275L3 12l5.813-1.912a2 2 0 0 0 1.275-1.275L12 3z"/></svg></div>
        <input type="text" class="awas-chat-input" id="awasChatInput" placeholder="Ask Multi-Format Document Agent to edit, convert (PDF/DOCX/CSV), or analyze..." autocomplete="off" />
      </div>
      <div class="awas-chat-footer-row">
        <div class="awas-chat-model-wrap" id="awasModelWrap">
          <div class="awas-model-popover" id="awasModelPopover">
            <div class="awas-model-popover-hdr"><span>Select AI Model</span><button type="button" class="awas-chat-toggle" id="awasModelClose" style="width:22px;height:22px;">&#x2715;</button></div>
            <div id="awasModelList"></div>
          </div>
          <button type="button" class="awas-model-trigger" id="awasModelTrigger"><span class="awas-model-dot"></span><span class="awas-model-label" id="awasModelLabel">${escapeHtml(initialModel)}</span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"/></svg></button>
        </div>
        <div class="awas-chat-actions-right">
          <button type="submit" class="awas-chat-send" id="awasChatSend"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg></button>
          <button type="button" class="awas-chat-toggle" id="awasChatToggle"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="18 15 12 9 6 15"/></svg></button>
        </div>
      </div>
    </form>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/quill@2/dist/quill.js"></script>
  <script>
    (function () {
      var editBtn = document.getElementById('awasEditToggleBtn');
      var saveBtn = document.getElementById('awasSaveBtn');
      var downloadPdfBtn = document.getElementById('awasDownloadPdfBtn');
      var statusEl = document.getElementById('awasSaveStatus');
      var docContentEl = document.getElementById('doc-content');
      var quillInstance = null;
      var isEditing = false;
      function setStatus(t, c) { if (statusEl) { statusEl.textContent = t; statusEl.className = 'awas-save-status' + (c ? ' ' + c : ''); } }
      function enableEditor() {
        if (isEditing || !docContentEl || typeof Quill === 'undefined') return;
        isEditing = true;
        if (editBtn) { editBtn.classList.add('active'); editBtn.title = 'Done Editing'; }
        quillInstance = new Quill('#doc-content', { theme: 'snow', modules: { toolbar: [[{ header: [1, 2, 3, false] }], ['bold', 'italic', 'underline', 'strike'], [{ list: 'ordered' }, { list: 'bullet' }], ['blockquote', 'code-block', 'link'], ['clean']] } });
        quillInstance.on('text-change', function () { setStatus('Unsaved changes', 'dirty'); });
        setStatus('Editing', 'dirty');
      }
      function disableEditor() {
        if (!isEditing) return;
        var html = quillInstance ? quillInstance.root.innerHTML : (docContentEl ? docContentEl.innerHTML : '');
        var tb = document.querySelector('.ql-toolbar');
        if (tb && tb.parentNode) tb.parentNode.removeChild(tb);
        if (docContentEl) { docContentEl.className = 'doc-content'; docContentEl.innerHTML = html; }
        quillInstance = null; isEditing = false;
        if (editBtn) { editBtn.classList.remove('active'); editBtn.title = 'Edit with Quill'; }
      }
      if (editBtn) editBtn.addEventListener('click', function () { if (isEditing) disableEditor(); else enableEditor(); });
      if (saveBtn) saveBtn.addEventListener('click', async function () {
        var html = quillInstance ? quillInstance.root.innerHTML : (docContentEl ? docContentEl.innerHTML : '');
        saveBtn.disabled = true; setStatus('Saving...', '');
        var fileName = window.location.pathname.split('/').pop();
        try {
          var res = await fetch('/ai/generated-documents/' + fileName, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html: html }) });
          if (!res.ok) throw new Error('Save failed (' + res.status + ')');
          setStatus('Saved', 'saved');
        } catch (e) { setStatus(e.message || 'Save failed', 'error'); } finally { saveBtn.disabled = false; }
      });
      if (downloadPdfBtn) downloadPdfBtn.addEventListener('click', async function () {
        var docEl = document.querySelector('main.doc');
        if (!docEl) return;
        downloadPdfBtn.disabled = true; setStatus('Generating PDF...', '');
        var wasEd = isEditing; if (wasEd) disableEditor();
        var pdfName = decodeURIComponent(window.location.pathname.split('/').pop() || 'document').replace(/\\.[^/.]+$/, '') + '.pdf';
        try {
          if (!window.html2pdf) {
            await new Promise(function (res, rej) { var s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/html2pdf.js@0.10.1/dist/html2pdf.bundle.min.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
          }
          await window.html2pdf().set({ margin: [10, 10, 10, 10], filename: pdfName, image: { type: 'jpeg', quality: 0.96 }, html2canvas: { scale: 2, useCORS: true }, jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' } }).from(docEl).save();
          setStatus('PDF Downloaded', 'saved');
        } catch { window.print(); } finally { if (wasEd) enableEditor(); downloadPdfBtn.disabled = false; }
      });
    })();
  </script>
  <script>
    (function () {
      var panel = document.getElementById('awasChatPanel');
      var messagesEl = document.getElementById('awasChatMessages');
      var form = document.getElementById('awasChatForm');
      var input = document.getElementById('awasChatInput');
      var sendBtn = document.getElementById('awasChatSend');
      var toggleBtn = document.getElementById('awasChatToggle');
      var closeBtn = document.getElementById('awasChatClose');
      var modelWrap = document.getElementById('awasModelWrap');
      var modelTrigger = document.getElementById('awasModelTrigger');
      var modelLabel = document.getElementById('awasModelLabel');
      var modelPopover = document.getElementById('awasModelPopover');
      var modelClose = document.getElementById('awasModelClose');
      var modelListEl = document.getElementById('awasModelList');
      var selectedModel = ${JSON.stringify(initialModel)};
      var selectedProvider = '';
      var history = [];
      function fmt(r) { return String(r || '').split('/').pop().replace(/-qat$/i, '').split(/[-_]+/).map(function (t) { return /^\\d+b$/i.test(t) ? t.toLowerCase() : /^gpt$/i.test(t) ? 'GPT' : t.charAt(0).toUpperCase() + t.slice(1); }).join(' ').replace(/GPT 4o/i, 'GPT-4o'); }
      var groups = [{ label: 'Models', items: [{ id: selectedModel, name: fmt(selectedModel), provider: '' }, { id: 'google/gemma-4-12b-qat', name: 'Gemma 4 12b', provider: 'lm-studio' }, { id: 'google/gemma-3-4b', name: 'Gemma 3 4b', provider: 'lm-studio' }, { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', provider: 'gemini' }, { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70b', provider: 'groq' }, { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' }] }];
      function renderModels() {
        if (!modelListEl) return;
        modelListEl.innerHTML = ''; var seen = {};
        groups.forEach(function (g) {
          var items = g.items.filter(function (x) { if (!x.id || seen[x.id]) return false; seen[x.id] = true; return true; });
          if (!items.length) return;
          var lbl = document.createElement('div'); lbl.className = 'awas-model-group-lbl'; lbl.textContent = g.label; modelListEl.appendChild(lbl);
          items.forEach(function (it) {
            var b = document.createElement('button'); b.type = 'button'; b.className = 'awas-model-item' + (it.id === selectedModel ? ' active' : '');
            b.innerHTML = '<div><div>' + it.name + '</div><span class="awas-model-item-sub">' + it.id + '</span></div>' + (it.id === selectedModel ? '<span>&#10003;</span>' : '');
            b.addEventListener('click', function () { selectedModel = it.id; selectedProvider = it.provider || ''; if (modelLabel) modelLabel.textContent = it.name; modelPopover.classList.remove('open'); renderModels(); });
            modelListEl.appendChild(b);
          });
        });
      }
      if (modelLabel) modelLabel.textContent = fmt(selectedModel); renderModels();
      if (modelTrigger) modelTrigger.addEventListener('click', function () { modelPopover.classList.toggle('open'); });
      if (modelClose) modelClose.addEventListener('click', function () { modelPopover.classList.remove('open'); });
      document.addEventListener('mousedown', function (e) { if (modelWrap && !modelWrap.contains(e.target)) modelPopover.classList.remove('open'); });
      function togglePanel(o) { panel.classList.toggle('open', typeof o === 'boolean' ? o : !panel.classList.contains('open')); }
      toggleBtn.addEventListener('click', function () { togglePanel(); });
      closeBtn.addEventListener('click', function () { togglePanel(false); });
      function linkify(t) { return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/(https?:\\/\\/[^\\s<)]+)/g, function (u) { return '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + '</a>'; }); }
      function addMsg(role, text) { var d = document.createElement('div'); d.className = 'awas-msg ' + role; if (role === 'assistant') d.innerHTML = linkify(text); else d.textContent = text; messagesEl.appendChild(d); messagesEl.scrollTop = messagesEl.scrollHeight; return d; }
      form.addEventListener('submit', async function (e) {
        e.preventDefault(); var text = input.value.trim(); if (!text || sendBtn.disabled) return;
        togglePanel(true); addMsg('user', text); input.value = ''; sendBtn.disabled = true; var p = addMsg('assistant', 'Thinking...');
        try {
          var docEl = document.querySelector('main.doc');
          var prompt = 'Current Document Title: ${escapeHtml(title)}\\nCurrent Page URL: ' + window.location.href + '\\n\\nDocument Content:\\n' + (docEl ? docEl.innerText.slice(0, 12000) : '') + '\\n\\nUser Request: ' + text;
          var h = { 'Content-Type': 'application/json' }; if (selectedModel) h['x-model-id'] = selectedModel; if (selectedProvider) h['x-provider-id'] = selectedProvider;
          var res = await fetch('/ai/agents/multi-format-document-agent/generate', { method: 'POST', headers: h, body: JSON.stringify({ messages: history.concat([{ role: 'user', content: prompt }]) }) });
          if (!res.ok) throw new Error('Request failed (' + res.status + ')');
          var ct = res.headers.get('content-type') || '';
          var reply = ct.indexOf('application/json') !== -1 ? ((await res.json()).text || 'Done.') : (await res.text());
          p.innerHTML = linkify(reply); history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
        } catch (err) { p.textContent = 'Error: ' + (err.message || 'Unable to reach agent'); } finally { sendBtn.disabled = false; messagesEl.scrollTop = messagesEl.scrollHeight; }
      });
    })();
  </script>
</body>
</html>`;
}
