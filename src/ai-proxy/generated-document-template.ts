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
    .replace(/<!-- AWAS_HEAD_START -->[\s\S]*?<!-- AWAS_HEAD_END -->/i, '')
    .replace(/<div class="awas-doc-topbar" id="awasDocTopbar">[\s\S]*?<\/div>\s*<\/div>/i, '')
    .replace(/<div class="awas-chat-dock" id="awasChatDock"[\s\S]*$/i, '</body>\n</html>')
    .replace(/padding:\s*32px\s+16px\s+\d+px;/i, 'padding: 24px 16px;')
    .replace(/body\s*\{\s*padding-bottom:\s*\d+px\s*!important;\s*\}/i, 'body { padding-bottom: 24px !important; }');
}

function buildInteractiveHeadSnippet(): string {
  return `<!-- AWAS_HEAD_START --><script>if (window.self !== window.top || /[?&]embed=1/.test(window.location.search)) document.documentElement.classList.add('awas-embedded');</script>
  <link href="https://cdn.jsdelivr.net/npm/quill@2/dist/quill.snow.css" rel="stylesheet" />
  <style id="awasEnhancementStyle">
    body { padding-bottom: 145px !important; }
    .awas-doc-topbar { position: sticky; top: 12px; z-index: 1000; max-width: 920px; margin: 0 auto 12px; display: flex; align-items: center; justify-content: space-between; gap: 12px; background: rgba(255, 255, 255, 0.96); backdrop-filter: blur(10px); border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px 16px; box-shadow: 0 4px 16px rgba(15, 23, 42, 0.08); font-family: "Segoe UI", system-ui, -apple-system, sans-serif; }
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
    .ql-toolbar.ql-snow { position: sticky; top: 72px; z-index: 999; border-radius: 8px 8px 0 0; border-color: #e5e7eb; background: rgba(248, 250, 252, 0.98); backdrop-filter: blur(8px); margin-bottom: 0; box-shadow: 0 4px 12px rgba(15, 23, 42, 0.06); }
    .ql-container.ql-snow { border-radius: 0 0 8px 8px; border-color: #e5e7eb; font-family: inherit; font-size: inherit; }
    .ql-editor { padding: 16px 4px; min-height: 300px; line-height: 1.6; }

    /* Dashboard-Matched Floating Chat Dock (AWAS_CHAT_V2) */
    @keyframes awasPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
    @keyframes awasPing { 75%, 100% { transform: scale(2); opacity: 0; } }
    @keyframes awasSpin { to { transform: rotate(360deg); } }
    .awas-chat-dock { position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); width: min(600px, calc(100vw - 24px)); z-index: 9999; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; transition: width 0.2s ease; }
    .awas-chat-dock.expanded { width: min(680px, calc(100vw - 24px)); }
    .awas-chat-collapsed { display: flex; align-items: center; gap: 10px; background: rgba(255, 255, 255, 0.96); backdrop-filter: blur(12px); border: 1px solid rgba(226, 232, 240, 0.95); border-radius: 16px; padding: 8px 12px; box-shadow: 0 20px 25px -5px rgba(15, 23, 42, 0.12), 0 8px 10px -6px rgba(15, 23, 42, 0.08); transition: border-color 0.15s; }
    .awas-chat-collapsed:hover { border-color: #a5b4fc; }
    .awas-chat-dock.expanded .awas-chat-collapsed { display: none; }
    .awas-chat-avatar-btn { position: relative; width: 32px; height: 32px; border-radius: 10px; border: none; background: linear-gradient(to top right, #6366f1, #4338ca); color: #ffffff; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0; transition: transform 0.15s; }
    .awas-chat-avatar-btn:hover { transform: scale(1.05); }
    .awas-online-dot { position: absolute; bottom: -2px; right: -2px; width: 10px; height: 10px; border-radius: 999px; background: #10b981; border: 2px solid #ffffff; }
    .awas-collapsed-input { flex: 1; border: none; outline: none; background: transparent; font-size: 13px; color: #1e293b; min-width: 0; padding: 4px 0; }
    .awas-collapsed-input::placeholder { color: #94a3b8; }
    .awas-collapsed-count { display: none; padding: 2px 8px; border-radius: 999px; font-size: 10px; font-weight: 700; background: #eef2ff; color: #4f46e5; border: 1px solid #e0e7ff; cursor: pointer; flex-shrink: 0; }
    .awas-collapsed-count.show { display: inline-flex; align-items: center; }
    .awas-collapsed-send { width: 32px; height: 32px; border-radius: 10px; border: none; background: #4f46e5; color: #ffffff; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0; transition: background 0.15s; }
    .awas-collapsed-send:hover { background: #4338ca; }
    .awas-hdr-btn { width: 28px; height: 28px; border-radius: 8px; border: none; background: transparent; color: #94a3b8; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: all 0.15s; position: relative; flex-shrink: 0; padding: 0; }
    .awas-hdr-btn:hover { background: #f1f5f9; color: #334155; }
    .awas-hdr-btn.danger:hover { color: #e11d48; }

    .awas-chat-card { display: none; flex-direction: column; height: min(490px, 68vh); background: rgba(255, 255, 255, 0.98); backdrop-filter: blur(12px); border: 1px solid rgba(226, 232, 240, 0.95); border-radius: 16px; box-shadow: 0 25px 50px -12px rgba(15, 23, 42, 0.24); position: relative; }
    .awas-chat-dock.expanded .awas-chat-card { display: flex; }
    .awas-chat-header { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid #f1f5f9; background: #ffffff; border-radius: 16px 16px 0 0; flex-shrink: 0; }
    .awas-chat-hdr-left { display: flex; align-items: center; gap: 9px; min-width: 0; }
    .awas-chat-hdr-avatar { position: relative; width: 28px; height: 28px; border-radius: 8px; background: linear-gradient(to top right, #6366f1, #4f46e5, #4338ca); color: #ffffff; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
    .awas-chat-hdr-avatar .awas-online-dot { width: 8px; height: 8px; border-width: 1.5px; }
    .awas-chat-hdr-title { font-size: 12px; font-weight: 700; color: #1e293b; margin: 0; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .awas-chat-hdr-status { font-size: 10px; font-weight: 600; color: #059669; display: flex; align-items: center; gap: 5px; margin: 1px 0 0; }
    .awas-status-dot { width: 6px; height: 6px; border-radius: 999px; background: #10b981; animation: awasPulse 2s infinite; }
    .awas-chat-hdr-right { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    .awas-history-wrap { position: relative; }
    .awas-history-badge { position: absolute; top: -2px; right: -2px; min-width: 15px; height: 15px; padding: 0 4px; border-radius: 999px; background: #4f46e5; color: #ffffff; font-size: 9px; font-weight: 700; display: none; align-items: center; justify-content: center; line-height: 1; }
    .awas-history-badge.show { display: inline-flex; }
    .awas-history-menu { display: none; position: absolute; top: calc(100% + 6px); right: 0; width: 270px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; box-shadow: 0 14px 32px rgba(15, 23, 42, 0.14); z-index: 10003; overflow: hidden; }
    .awas-history-menu.open { display: block; }
    .awas-history-menu-hdr { padding: 8px 12px; border-bottom: 1px solid #f1f5f9; background: #f8fafc; display: flex; align-items: center; justify-content: space-between; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; }
    .awas-history-new-btn { border: none; background: transparent; color: #4f46e5; font-size: 11px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; padding: 0; }
    .awas-history-list { max-height: 240px; overflow-y: auto; }
    .awas-history-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid #f8fafc; cursor: pointer; transition: background 0.12s; }
    .awas-history-item:hover { background: #f8fafc; }
    .awas-history-item.active { background: #eef2ff; }
    .awas-history-item-title { font-size: 12px; font-weight: 600; color: #334155; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .awas-history-item.active .awas-history-item-title { color: #312e81; }
    .awas-history-item-sub { font-size: 10px; color: #94a3b8; }
    .awas-history-del { border: none; background: transparent; color: #cbd5e1; cursor: pointer; padding: 3px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; }
    .awas-history-del:hover { background: #fff1f2; color: #e11d48; }

    .awas-chat-messages { flex: 1; overflow-y: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; font-size: 13px; background: #ffffff; min-height: 0; max-height: none; }
    .awas-msg-row { display: flex; width: 100%; }
    .awas-msg-row.user { justify-content: flex-end; }
    .awas-msg-row.assistant { justify-content: flex-start; }
    .awas-msg { max-width: 84%; padding: 9px 14px; border-radius: 16px; line-height: 1.55; word-break: break-word; white-space: pre-wrap; font-size: 13px; }
    .awas-msg.user { background: #4f46e5; color: #ffffff; border-top-right-radius: 4px; box-shadow: 0 1px 2px rgba(79, 70, 229, 0.2); }
    .awas-msg.assistant { background: #f8fafc; color: #0f172a; border: 1px solid #f1f5f9; border-top-left-radius: 4px; }
    .awas-msg.assistant a { color: #4f46e5; font-weight: 600; text-decoration: underline; }
    .awas-msg.assistant code { background: #e2e8f0; padding: 1px 4px; border-radius: 4px; font-size: 12px; }

    .awas-chat-composer-wrap { padding: 10px 14px 12px; background: #ffffff; border-top: 1px solid #f1f5f9; border-radius: 0 0 16px 16px; flex-shrink: 0; }
    .awas-composer-box { border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff; transition: border-color 0.15s, box-shadow 0.15s; position: relative; }
    .awas-composer-box:focus-within { border-color: #818cf8; box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.1); }
    .awas-chat-textarea { width: 100%; border: none; outline: none; resize: none; background: transparent; padding: 10px 14px 4px; font-size: 13px; line-height: 1.5; color: #0f172a; font-family: inherit; max-height: 120px; display: block; }
    .awas-chat-textarea::placeholder { color: #94a3b8; }
    .awas-composer-toolbar { display: flex; align-items: center; justify-content: space-between; padding: 4px 10px 7px; gap: 8px; }
    .awas-composer-right { display: flex; align-items: center; gap: 6px; }
    .awas-mic-btn { width: 28px; height: 28px; border-radius: 8px; border: none; background: transparent; color: #94a3b8; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: all 0.15s; }
    .awas-mic-btn:hover { background: #f1f5f9; color: #4f46e5; }
    .awas-mic-btn.recording { background: #ffe4e6; color: #e11d48; animation: awasPulse 1.2s infinite; }
    .awas-send-circle { width: 28px; height: 28px; border-radius: 999px; border: none; background: #f1f5f9; color: #94a3b8; display: inline-flex; align-items: center; justify-content: center; cursor: default; transition: all 0.15s; padding: 0; }
    .awas-send-circle.ready { background: #4f46e5; color: #ffffff; cursor: pointer; }
    .awas-send-circle.ready:hover { background: #4338ca; transform: scale(1.05); }
    .awas-send-circle.loading { background: #4f46e5; color: #ffffff; cursor: wait; }
    .awas-spin { animation: awasSpin 0.9s linear infinite; }

    .awas-chat-model-wrap { position: relative; display: inline-flex; align-items: center; }
    .awas-model-trigger { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; border: 1px solid #e4e4e7; background: #fafafa; color: #27272a; font-size: 11px; font-weight: 600; cursor: pointer; transition: all 0.15s; max-width: 220px; }
    .awas-model-trigger:hover { background: #f4f4f5; border-color: #d4d4d8; }
    .awas-model-dot-wrap { position: relative; display: inline-flex; width: 8px; height: 8px; flex-shrink: 0; }
    .awas-model-dot-ping { position: absolute; inset: 0; border-radius: 999px; background: #34d399; opacity: 0.6; animation: awasPing 1.8s cubic-bezier(0, 0, 0.2, 1) infinite; }
    .awas-model-dot { position: relative; width: 8px; height: 8px; border-radius: 999px; background: #10b981; box-shadow: none; }
    .awas-model-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .awas-model-chevron { color: #a1a1aa; transition: transform 0.15s; flex-shrink: 0; }
    .awas-model-trigger.open .awas-model-chevron { transform: rotate(180deg); color: #27272a; }

    .awas-model-popover { display: none; position: absolute; bottom: calc(100% + 10px); left: 0; width: 340px; max-width: calc(100vw - 44px); max-height: none; overflow: visible; background: #ffffff; border: 1px solid #e4e4e7; border-radius: 16px; box-shadow: 0 20px 45px rgba(15, 23, 42, 0.18); padding: 12px; z-index: 10002; }
    .awas-model-popover.open { display: block; }
    .awas-model-popover-hdr { display: flex; align-items: center; justify-content: space-between; padding: 0 2px 8px; margin-bottom: 10px; border-bottom: 1px solid #f4f4f5; font-size: 12px; font-weight: 700; color: #18181b; }
    .awas-custom-model-wrap { margin-bottom: 12px; }
    .awas-section-lbl { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #71717a; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 0 4px 5px; }
    .awas-custom-row { display: flex; align-items: center; gap: 6px; }
    .awas-custom-input { flex: 1; background: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; padding: 6px 10px; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #27272a; outline: none; min-width: 0; }
    .awas-custom-input:focus { border-color: #a1a1aa; background: #ffffff; }
    .awas-custom-add-btn { display: inline-flex; align-items: center; gap: 4px; padding: 6px 10px; border-radius: 8px; border: none; background: #18181b; color: #ffffff; font-size: 12px; font-weight: 600; cursor: pointer; flex-shrink: 0; }
    .awas-custom-add-btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .awas-model-scroll { max-height: 290px; overflow-y: auto; padding-right: 2px; display: flex; flex-direction: column; gap: 12px; }
    .awas-pill-live { display: inline-flex; align-items: center; gap: 4px; font-size: 9px; font-weight: 700; color: #047857; background: #ecfdf5; border: 1px solid #a7f3d0; padding: 1px 6px; border-radius: 999px; text-transform: none; letter-spacing: 0; }
    .awas-pill-live-dot { width: 5px; height: 5px; border-radius: 999px; background: #10b981; animation: awasPulse 2s infinite; }
    .awas-pill-offline { font-size: 9px; font-weight: 600; color: #71717a; background: #f4f4f5; padding: 1px 6px; border-radius: 5px; font-family: ui-monospace, monospace; text-transform: none; }
    .awas-pill-key { font-size: 9px; font-weight: 600; color: #b45309; background: #fffbeb; border: 1px solid #fde68a; padding: 1px 6px; border-radius: 6px; flex-shrink: 0; }
    .awas-refresh-btn { border: none; background: transparent; color: #a1a1aa; cursor: pointer; padding: 2px; border-radius: 4px; display: inline-flex; align-items: center; }
    .awas-refresh-btn:hover { color: #27272a; }
    .awas-manage-link { font-size: 10px; font-weight: 600; color: #52525b; text-decoration: none; text-transform: none; letter-spacing: 0; }
    .awas-manage-link:hover { color: #18181b; text-decoration: underline; }
    .awas-model-item { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px; border: none; background: transparent; border-radius: 8px; font-size: 12px; color: #3f3f46; cursor: pointer; text-align: left; transition: background 0.12s; }
    .awas-model-item:hover { background: #f4f4f5; }
    .awas-model-item.active { background: #f4f4f5; color: #18181b; font-weight: 600; }
    .awas-model-item-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
    .awas-model-item-main { font-size: 11px; font-weight: 600; color: #27272a; white-space: nowrap; }
    .awas-model-item-sub { font-size: 10px; color: #a1a1aa; font-family: ui-monospace, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .awas-model-empty { padding: 8px 10px; font-size: 11px; color: #a1a1aa; font-style: italic; background: #fafafa; border-radius: 8px; }
    .awas-model-divider { border-top: 1px solid #f4f4f5; padding-top: 8px; }

    .awas-embedded body { padding-bottom: 24px !important; }
    .awas-embedded .awas-doc-topbar, .awas-embedded .ql-toolbar, .awas-embedded .awas-chat-dock { display: none !important; }
    .awas-pdf-export-clone { width: 680px !important; max-width: 680px !important; margin: 0 !important; padding: 0 !important; border: none !important; box-shadow: none !important; border-radius: 0 !important; background: #ffffff !important; box-sizing: border-box !important; }
    .awas-pdf-export-clone table { width: 100% !important; table-layout: fixed; word-wrap: break-word; overflow-wrap: break-word; font-size: 12px !important; }
    .awas-pdf-export-clone th, .awas-pdf-export-clone td { word-wrap: break-word; overflow-wrap: break-word; padding: 6px 8px !important; }
    .awas-pdf-export-clone h1, .awas-pdf-export-clone h2, .awas-pdf-export-clone h3, .awas-pdf-export-clone h4 { break-after: avoid; page-break-after: avoid; break-inside: avoid; page-break-inside: avoid; }
    .awas-pdf-export-clone p, .awas-pdf-export-clone li, .awas-pdf-export-clone tr, .awas-pdf-export-clone blockquote, .awas-pdf-export-clone pre { break-inside: avoid; page-break-inside: avoid; }
    .awas-pdf-export-clone thead { display: table-header-group; }
    @page { size: A4; margin: 18mm 14mm; }
    @media print { body { background: #fff; padding: 0; } .doc { border: none; box-shadow: none; padding: 0; max-width: none; } .awas-doc-topbar, .ql-toolbar, .awas-chat-dock { display: none !important; } h1, h2, h3, h4 { break-after: avoid; page-break-after: avoid; } p, li, tr, blockquote, pre { break-inside: avoid; page-break-inside: avoid; } }
  </style><!-- AWAS_HEAD_END -->`;
}

function buildInteractiveTopbarSnippet(titleHtml: string): string {
  return `<div class="awas-doc-topbar" id="awasDocTopbar">
    <div class="awas-doc-topbar-left">
      <span>${titleHtml}</span>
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
  </div>`;
}

function buildInteractiveBodySnippet(title: string, initialModel: string): string {
  return `<div class="awas-chat-dock" id="awasChatDock" data-awas-chat-version="5">
    <form class="awas-chat-collapsed" id="awasCollapsedForm">
      <button type="button" class="awas-chat-avatar-btn" id="awasCollapsedExpandAvatar" title="Open Multi-Format Document Agent">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.912 5.813a2 2 0 0 0 1.275 1.275L21 12l-5.813 1.912a2 2 0 0 0-1.275 1.275L12 21l-1.912-5.813a2 2 0 0 0-1.275-1.275L3 12l5.813-1.912a2 2 0 0 0 1.275-1.275L12 3z"/></svg>
        <span class="awas-online-dot"></span>
      </button>
      <input type="text" class="awas-collapsed-input" id="awasCollapsedInput" placeholder="Ask Multi-Format Document Agent to edit, convert (PDF/DOCX/CSV), or analyze..." autocomplete="off" />
      <button type="button" class="awas-collapsed-count" id="awasCollapsedCount" title="View chat messages">0</button>
      <button type="submit" class="awas-collapsed-send" title="Send message">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
      </button>
      <button type="button" class="awas-hdr-btn" id="awasCollapsedExpandBtn" title="Expand Chat">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>
      </button>
    </form>

    <div class="awas-chat-card" id="awasChatCard">
      <div class="awas-chat-header">
        <div class="awas-chat-hdr-left">
          <div class="awas-chat-hdr-avatar">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.912 5.813a2 2 0 0 0 1.275 1.275L21 12l-5.813 1.912a2 2 0 0 0-1.275 1.275L12 21l-1.912-5.813a2 2 0 0 0-1.275-1.275L3 12l5.813-1.912a2 2 0 0 0 1.275-1.275L12 3z"/></svg>
            <span class="awas-online-dot"></span>
          </div>
          <div style="min-width:0;">
            <h3 class="awas-chat-hdr-title" id="awasSessionTitle">Document Chat</h3>
            <p class="awas-chat-hdr-status"><span class="awas-status-dot"></span><span>Engine Active</span></p>
          </div>
        </div>
        <div class="awas-chat-hdr-right">
          <div class="awas-history-wrap" id="awasHistoryWrap">
            <button type="button" class="awas-hdr-btn" id="awasHistoryBtn" title="Chat Sessions History">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              <span class="awas-history-badge" id="awasHistoryBadge">1</span>
            </button>
            <div class="awas-history-menu" id="awasHistoryMenu">
              <div class="awas-history-menu-hdr">
                <span id="awasHistoryCountLbl">Sessions (1)</span>
                <button type="button" class="awas-history-new-btn" id="awasHistoryNewBtn">+ New</button>
              </div>
              <div class="awas-history-list" id="awasHistoryList"></div>
            </div>
          </div>
          <button type="button" class="awas-hdr-btn" id="awasNewChatBtn" title="Start New Chat Session">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </button>
          <button type="button" class="awas-hdr-btn danger" id="awasClearChatBtn" title="Clear Messages in Current Session">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>
          </button>
          <button type="button" class="awas-hdr-btn" id="awasMinimizeBtn" title="Minimize Chat">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
          </button>
        </div>
      </div>

      <div class="awas-chat-messages" id="awasChatMessages"></div>

      <div class="awas-chat-composer-wrap">
        <div class="awas-composer-box">
          <textarea class="awas-chat-textarea" id="awasChatInput" rows="1" placeholder="Ask Multi-Format Document Agent to edit, convert (PDF/DOCX/CSV), or analyze..."></textarea>
          <div class="awas-composer-toolbar">
            <div class="awas-chat-model-wrap" id="awasModelWrap">
              <div class="awas-model-popover" id="awasModelPopover">
                <div class="awas-model-popover-hdr">
                  <span style="display:inline-flex;align-items:center;gap:6px;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.912 5.813a2 2 0 0 0 1.275 1.275L21 12l-5.813 1.912a2 2 0 0 0-1.275 1.275L12 21l-1.912-5.813a2 2 0 0 0-1.275-1.275L3 12l5.813-1.912a2 2 0 0 0 1.275-1.275L12 3z"/></svg>
                    <span>Select AI Model</span>
                  </span>
                  <button type="button" class="awas-hdr-btn" id="awasModelClose" style="width:22px;height:22px;">&#x2715;</button>
                </div>
                <form class="awas-custom-model-wrap" id="awasCustomModelForm">
                  <div class="awas-section-lbl"><span>Add Custom Model</span></div>
                  <div class="awas-custom-row">
                    <input type="text" class="awas-custom-input" id="awasCustomModelInput" placeholder="e.g. gpt-4o-mini, llama-3.3-70b" autocomplete="off" />
                    <button type="submit" class="awas-custom-add-btn" id="awasCustomModelAddBtn" disabled>+ Add</button>
                  </div>
                </form>
                <div class="awas-model-scroll" id="awasModelList"></div>
              </div>
              <button type="button" class="awas-model-trigger" id="awasModelTrigger" title="Select AI Model">
                <span class="awas-model-dot-wrap"><span class="awas-model-dot-ping"></span><span class="awas-model-dot"></span></span>
                <span class="awas-model-label" id="awasModelLabel">${escapeHtml(initialModel)}</span>
                <svg class="awas-model-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
              </button>
            </div>
            <div class="awas-composer-right">
              <button type="button" class="awas-mic-btn" id="awasMicBtn" title="Voice dictation">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>
              </button>
              <button type="button" class="awas-send-circle" id="awasChatSend" title="Send message (Enter)" disabled>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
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
        var prevScrollY = window.scrollY || window.pageYOffset || 0;
        var pdfName = decodeURIComponent(window.location.pathname.split('/').pop() || 'document').replace(/\\.[^/.]+$/, '') + '.pdf';
        try {
          if (!window.html2pdf) {
            await new Promise(function (res, rej) { var s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/html2pdf.js@0.10.1/dist/html2pdf.bundle.min.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
          }
          window.scrollTo(0, 0);
          await new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); });
          var clone = docEl.cloneNode(true);
          clone.classList.add('awas-pdf-export-clone');
          await window.html2pdf().set({
            margin: [18, 14, 18, 14],
            filename: pdfName,
            image: { type: 'jpeg', quality: 0.96 },
            html2canvas: { scale: 2, useCORS: true, logging: false, scrollX: 0, scrollY: 0 },
            jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait', compress: true },
            pagebreak: { mode: ['css', 'legacy'], avoid: ['h1', 'h2', 'h3', 'h4', 'tr', 'li', 'blockquote', 'pre', 'p'] }
          }).from(clone).save();
          setStatus('PDF Downloaded', 'saved');
        } catch (e) { window.print(); } finally {
          window.scrollTo(0, prevScrollY);
          if (wasEd) enableEditor();
          downloadPdfBtn.disabled = false;
        }
      });
    })();
  </script>
  <script>
    (function () {
      var dock = document.getElementById('awasChatDock');
      var collapsedForm = document.getElementById('awasCollapsedForm');
      var collapsedInput = document.getElementById('awasCollapsedInput');
      var collapsedCount = document.getElementById('awasCollapsedCount');
      var collapsedExpandAvatar = document.getElementById('awasCollapsedExpandAvatar');
      var collapsedExpandBtn = document.getElementById('awasCollapsedExpandBtn');
      var minimizeBtn = document.getElementById('awasMinimizeBtn');
      var sessionTitleEl = document.getElementById('awasSessionTitle');
      var historyWrap = document.getElementById('awasHistoryWrap');
      var historyBtn = document.getElementById('awasHistoryBtn');
      var historyBadge = document.getElementById('awasHistoryBadge');
      var historyMenu = document.getElementById('awasHistoryMenu');
      var historyCountLbl = document.getElementById('awasHistoryCountLbl');
      var historyNewBtn = document.getElementById('awasHistoryNewBtn');
      var historyListEl = document.getElementById('awasHistoryList');
      var newChatBtn = document.getElementById('awasNewChatBtn');
      var clearChatBtn = document.getElementById('awasClearChatBtn');
      var messagesEl = document.getElementById('awasChatMessages');
      var input = document.getElementById('awasChatInput');
      var sendBtn = document.getElementById('awasChatSend');
      var micBtn = document.getElementById('awasMicBtn');

      var modelWrap = document.getElementById('awasModelWrap');
      var modelTrigger = document.getElementById('awasModelTrigger');
      var modelLabel = document.getElementById('awasModelLabel');
      var modelPopover = document.getElementById('awasModelPopover');
      var modelClose = document.getElementById('awasModelClose');
      var modelListEl = document.getElementById('awasModelList');
      var customModelForm = document.getElementById('awasCustomModelForm');
      var customModelInput = document.getElementById('awasCustomModelInput');
      var customModelAddBtn = document.getElementById('awasCustomModelAddBtn');

      var LOCAL_PROVIDERS = ['lm-studio', 'ollama'];
      var docKey = 'awas_doc_chat_sessions_v2:' + (window.location.pathname || 'doc');
      var authToken = null;
      var providers = [];
      var lmModels = [];
      var isLmLive = false;
      var isRefreshingLm = false;
      var isSending = false;
      var isRecording = false;
      var recognition = null;

      function safeGetLS(key, fallback) {
        try { var v = localStorage.getItem(key); return v !== null ? v : fallback; } catch (e) { return fallback; }
      }
      function safeSetLS(key, val) {
        try { localStorage.setItem(key, val); } catch (e) {}
      }
      function getCustomModels() {
        try {
          var arr = JSON.parse(safeGetLS('custom_chat_models', '[]'));
          return Array.isArray(arr) ? arr : [];
        } catch (e) { return []; }
      }
      var customModels = getCustomModels();
      var selectedModel = safeGetLS('selected_model', '') || ${JSON.stringify(initialModel)};
      var selectedProvider = safeGetLS('selected_provider', '') || '';

      function nowLabel() {
        var d = new Date();
        return 'Chat ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      }
      function createSession() {
        return {
          id: 'sess-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
          label: nowLabel(),
          messages: [{ role: 'assistant', content: 'Hi! I am the Multi-Format Document & Data Agent. Ask me to summarize, update, or export this document to PDF, Word (.docx), or CSV.' }]
        };
      }
      function loadSessions() {
        try {
          var raw = safeGetLS(docKey, '');
          if (raw) {
            var parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length > 0) return parsed;
          }
        } catch (e) {}
        return [createSession()];
      }
      var sessions = loadSessions();
      var activeSessionId = sessions[0].id;
      function saveSessions() { safeSetLS(docKey, JSON.stringify(sessions.slice(0, 30))); }
      function getActiveSession() {
        for (var i = 0; i < sessions.length; i++) if (sessions[i].id === activeSessionId) return sessions[i];
        activeSessionId = sessions[0].id;
        return sessions[0];
      }
      function setExpanded(exp) {
        dock.classList.toggle('expanded', Boolean(exp));
        if (exp) setTimeout(function () { messagesEl.scrollTop = messagesEl.scrollHeight; if (input) input.focus(); }, 40);
      }
      function formatDisplayLabel(raw) {
        if (!raw) return 'Select Model';
        var name = String(raw).replace(/\\[[^\\]]*\\]/g, '').replace(/\\([^)]*\\)/g, '').trim();
        if (name.indexOf('/') !== -1) { var parts = name.split('/'); name = parts[parts.length - 1]; }
        var acronyms = { gpt: 'GPT', oss: 'OSS', llm: 'LLM', dpo: 'DPO', qat: 'QAT', instruct: '', chat: 'Chat', flash: 'Flash', pro: 'Pro', plus: 'Plus', mini: 'Mini', preview: 'Preview', coder: 'Coder', gemini: 'Gemini', claude: 'Claude', llama: 'Llama', qwen: 'Qwen', mistral: 'Mistral', deepseek: 'DeepSeek', gemma: 'Gemma' };
        var formatted = name.split(/[-_]+/).filter(Boolean).map(function (tok) {
          var lower = tok.toLowerCase();
          if (Object.prototype.hasOwnProperty.call(acronyms, lower)) return acronyms[lower];
          if (/^\\d+b$/i.test(tok)) return tok.toUpperCase();
          if (/^gpt\\d*$/i.test(tok)) return tok.toUpperCase();
          return tok.charAt(0).toUpperCase() + tok.slice(1);
        }).filter(Boolean);
        return formatted.join(' ').replace(/GPT OSS/g, 'GPT-OSS').replace(/GPT 4o/g, 'GPT-4o') || name;
      }
      function getModelLabel(modelId) {
        if (!modelId) return 'Select Model';
        for (var i = 0; i < lmModels.length; i++) {
          if (lmModels[i].id === modelId) return (lmModels[i].label || lmModels[i].id).replace(/\\s*\\[Local[^\\]]*\\]/gi, '').replace(/\\s*\\(Local\\)/gi, '').trim() || lmModels[i].id;
        }
        for (var p = 0; p < providers.length; p++) {
          var list = providers[p].models || [];
          for (var j = 0; j < list.length; j++) if (list[j].modelId === modelId) return list[j].label || list[j].modelId;
        }
        return modelId;
      }
      function updateModelTriggerLabel() { if (modelLabel) modelLabel.textContent = formatDisplayLabel(getModelLabel(selectedModel)); }
      function selectModel(modelId, providerId, mode) {
        if (!modelId) return;
        selectedModel = modelId; selectedProvider = providerId || '';
        safeSetLS('selected_model', modelId);
        if (providerId) safeSetLS('selected_provider', providerId);
        if (mode) safeSetLS('selected_execution_mode', mode);
        updateModelTriggerLabel(); toggleModelPopover(false); renderModelPopover();
      }
      function esc(str) { return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
      function linkify(text) {
        var out = esc(text);
        out = out.replace(/\`([^\`]+)\`/g, '<code>$1</code>');
        out = out.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
        out = out.replace(/(https?:\\/\\/[^\\s<)]+)/g, function (url) { return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>'; });
        return out;
      }
      function updateSendButtonState() {
        var hasText = input && input.value.trim().length > 0;
        if (!sendBtn) return;
        if (isSending) {
          sendBtn.disabled = true; sendBtn.className = 'awas-send-circle loading';
          sendBtn.innerHTML = '<svg class="awas-spin" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';
        } else {
          sendBtn.disabled = !hasText; sendBtn.className = 'awas-send-circle' + (hasText ? ' ready' : '');
          sendBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
        }
      }
      function renderMessages() {
        var sess = getActiveSession();
        if (sessionTitleEl) sessionTitleEl.textContent = sess.label || 'Document Chat';
        messagesEl.innerHTML = '';
        (sess.messages || []).forEach(function (m) {
          var row = document.createElement('div'); row.className = 'awas-msg-row ' + m.role;
          var bubble = document.createElement('div'); bubble.className = 'awas-msg ' + m.role;
          if (m.role === 'assistant') bubble.innerHTML = linkify(m.content); else bubble.textContent = m.content;
          row.appendChild(bubble); messagesEl.appendChild(row);
        });
        messagesEl.scrollTop = messagesEl.scrollHeight;
        var msgCount = (sess.messages || []).length;
        if (collapsedCount) { collapsedCount.textContent = String(msgCount); collapsedCount.classList.toggle('show', msgCount > 1); }
        renderHistoryMenu();
      }
      function renderHistoryMenu() {
        if (historyBadge) { historyBadge.textContent = String(sessions.length); historyBadge.classList.toggle('show', sessions.length > 1); }
        if (historyCountLbl) historyCountLbl.textContent = 'Sessions (' + sessions.length + ')';
        if (!historyListEl) return;
        historyListEl.innerHTML = '';
        sessions.forEach(function (s) {
          var isAct = s.id === activeSessionId;
          var item = document.createElement('div'); item.className = 'awas-history-item' + (isAct ? ' active' : '');
          item.innerHTML = '<div style="min-width:0;flex:1;"><div class="awas-history-item-title">' + esc(s.label) + '</div><div class="awas-history-item-sub">' + ((s.messages && s.messages.length) || 0) + ' messages</div></div><div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">' + (isAct ? '<span style="color:#4f46e5;font-size:12px;font-weight:700;">&#10003;</span>' : '') + (sessions.length > 1 ? '<button type="button" class="awas-history-del" data-del-id="' + esc(s.id) + '" title="Delete session">&#x2715;</button>' : '') + '</div>';
          item.addEventListener('click', function (ev) {
            var delBtn = ev.target && ev.target.closest ? ev.target.closest('[data-del-id]') : null;
            if (delBtn) {
              ev.stopPropagation();
              var delId = delBtn.getAttribute('data-del-id');
              sessions = sessions.filter(function (x) { return x.id !== delId; });
              if (!sessions.length) sessions = [createSession()];
              if (activeSessionId === delId) activeSessionId = sessions[0].id;
              saveSessions(); renderMessages(); return;
            }
            activeSessionId = s.id; historyMenu.classList.remove('open'); renderMessages();
          });
          historyListEl.appendChild(item);
        });
      }
      function startNewChat() { var s = createSession(); sessions.unshift(s); activeSessionId = s.id; saveSessions(); historyMenu.classList.remove('open'); renderMessages(); }
      function renderModelPopover() {
        if (!modelListEl) return;
        modelListEl.innerHTML = '';
        var lmSec = document.createElement('div');
        var lmHdr = document.createElement('div'); lmHdr.className = 'awas-section-lbl';
        lmHdr.innerHTML = '<span style="display:inline-flex;align-items:center;gap:6px;"><span>LM Studio (Local Models)</span>' + (isLmLive ? '<span class="awas-pill-live"><span class="awas-pill-live-dot"></span>Live</span>' : '<span class="awas-pill-offline">127.0.0.1:1234</span>') + '</span><button type="button" class="awas-refresh-btn" id="awasRefreshLmBtn" title="Rescan LM Studio models"><svg class="' + (isRefreshingLm ? 'awas-spin' : '') + '" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg></button>';
        lmSec.appendChild(lmHdr);
        var refreshBtn = lmHdr.querySelector('#awasRefreshLmBtn');
        if (refreshBtn) refreshBtn.addEventListener('click', function (ev) { ev.stopPropagation(); refreshLmModels(); });
        if (lmModels.length > 0) {
          lmModels.forEach(function (m) {
            var isSel = selectedModel === m.id;
            var cleanLbl = String(m.label || m.id).replace(/\\[[^\\]]*\\]/g, '').replace(/\\([^)]*\\)/g, '').replace(/^openai\\//i, '').trim();
            var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'awas-model-item' + (isSel ? ' active' : '');
            btn.innerHTML = '<div class="awas-model-item-left"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#71717a" stroke-width="2" style="flex-shrink:0;"><line x1="22" y1="12" x2="2" y2="12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" y1="16" x2="6.01" y2="16"/><line x1="10" y1="16" x2="10.01" y2="16"/></svg><span class="awas-model-item-main">' + esc(cleanLbl) + '</span><span class="awas-model-item-sub">' + esc(m.id) + '</span></div>' + (isSel ? '<span style="color:#18181b;font-weight:700;">&#10003;</span>' : '');
            btn.addEventListener('click', function () { selectModel(m.id, 'lm-studio', 'local'); });
            lmSec.appendChild(btn);
          });
        } else {
          var emp = document.createElement('div'); emp.className = 'awas-model-empty'; emp.textContent = 'No models loaded in LM Studio server'; lmSec.appendChild(emp);
        }
        modelListEl.appendChild(lmSec);

        if (customModels.length > 0) {
          var cusSec = document.createElement('div');
          var cusHdr = document.createElement('div'); cusHdr.className = 'awas-section-lbl'; cusHdr.innerHTML = '<span>User Custom Models</span>'; cusSec.appendChild(cusHdr);
          customModels.forEach(function (cid) {
            var isSel = selectedModel === cid;
            var row = document.createElement('div'); row.className = 'awas-model-item' + (isSel ? ' active' : '');
            row.innerHTML = '<div class="awas-model-item-left"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#71717a" stroke-width="2" style="flex-shrink:0;"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/></svg><span class="awas-model-item-main" style="font-family:ui-monospace,monospace;">' + esc(cid) + '</span></div><div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' + (isSel ? '<span style="color:#18181b;font-weight:700;">&#10003;</span>' : '') + '<button type="button" class="awas-history-del" data-rm-custom="' + esc(cid) + '" title="Remove custom model">&#x2715;</button></div>';
            row.addEventListener('click', function (ev) {
              var rm = ev.target && ev.target.closest ? ev.target.closest('[data-rm-custom]') : null;
              if (rm) { ev.stopPropagation(); customModels = customModels.filter(function (x) { return x !== cid; }); safeSetLS('custom_chat_models', JSON.stringify(customModels)); renderModelPopover(); return; }
              selectModel(cid, 'custom', 'cloud');
            });
            cusSec.appendChild(row);
          });
          modelListEl.appendChild(cusSec);
        }

        var configuredCloud = providers.filter(function (p) { return LOCAL_PROVIDERS.indexOf(p.providerId) === -1 && p.userConfig && p.userConfig.hasApiKey && p.userConfig.isEnabled !== false; });
        var cloudSec = document.createElement('div');
        var cloudHdr = document.createElement('div'); cloudHdr.className = 'awas-section-lbl';
        cloudHdr.innerHTML = '<span>Connected Cloud Models</span>' + (configuredCloud.length > 0 ? '<span class="awas-pill-live">' + configuredCloud.length + ' Active</span>' : '');
        cloudSec.appendChild(cloudHdr);
        if (configuredCloud.length > 0) {
          configuredCloud.forEach(function (p) {
            var defId = (p.userConfig && p.userConfig.modelId) || (p.models && p.models[0] && p.models[0].modelId) || '';
            var matched = (p.models || []).find(function (x) { return x.modelId === defId; }) || (p.models && p.models[0]);
            var mName = (matched && matched.label) || defId;
            var isSel = selectedModel === defId;
            var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'awas-model-item' + (isSel ? ' active' : '');
            btn.innerHTML = '<div class="awas-model-item-left"><span style="width:6px;height:6px;border-radius:999px;background:#10b981;flex-shrink:0;"></span><span class="awas-model-item-main">' + esc(p.displayName || p.providerId) + '</span><span class="awas-model-item-sub">(' + esc(mName) + ')</span></div>' + (isSel ? '<span style="color:#18181b;font-weight:700;">&#10003;</span>' : '');
            btn.addEventListener('click', function () { selectModel(defId, p.providerId, 'cloud'); });
            cloudSec.appendChild(btn);
          });
        } else {
          var noCloud = document.createElement('div'); noCloud.className = 'awas-model-empty'; noCloud.style.textAlign = 'center';
          noCloud.innerHTML = 'No cloud keys saved in Secure Vault<br/><a href="/llm-connections" target="_blank" style="color:#18181b;font-weight:600;font-style:normal;text-decoration:underline;">Configure in LLM Connections</a>';
          cloudSec.appendChild(noCloud);
        }
        modelListEl.appendChild(cloudSec);

        var unconfigured = providers.filter(function (p) { return LOCAL_PROVIDERS.indexOf(p.providerId) === -1 && (!p.userConfig || !p.userConfig.hasApiKey); });
        if (unconfigured.length > 0) {
          var availSec = document.createElement('div'); availSec.className = 'awas-model-divider';
          var availHdr = document.createElement('div'); availHdr.className = 'awas-section-lbl';
          availHdr.innerHTML = '<span>Available Engines (Setup Required)</span><a class="awas-manage-link" href="/llm-connections" target="_blank">Manage</a>';
          availSec.appendChild(availHdr);
          unconfigured.forEach(function (eng) {
            var mId = (eng.userConfig && eng.userConfig.modelId) || (eng.models && eng.models[0] && eng.models[0].modelId) || '';
            var a = document.createElement('a'); a.href = '/llm-connections'; a.target = '_blank'; a.className = 'awas-model-item'; a.style.textDecoration = 'none';
            a.innerHTML = '<div class="awas-model-item-left"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="2" style="flex-shrink:0;"><circle cx="7.5" cy="15.5" r="5.5"/><path d="M21 2l-9.6 9.6"/><path d="M15.5 7.5l3 3L22 7l-3-3"/></svg><span class="awas-model-item-main" style="color:#52525b;">' + esc(eng.displayName || eng.providerId) + '</span>' + (mId ? '<span class="awas-model-item-sub">(' + esc(mId) + ')</span>' : '') + '</div><span class="awas-pill-key">Key Required</span>';
            availSec.appendChild(a);
          });
          modelListEl.appendChild(availSec);
        }
      }
      function toggleModelPopover(forceOpen) {
        if (!modelPopover || !modelTrigger) return;
        var next = typeof forceOpen === 'boolean' ? forceOpen : !modelPopover.classList.contains('open');
        modelPopover.classList.toggle('open', next); modelTrigger.classList.toggle('open', next);
        if (next) { loadProviders(); refreshLmModels(); setTimeout(function () { if (customModelInput) customModelInput.focus(); }, 40); }
      }
      async function ensureAuthToken() {
        if (authToken) return authToken;
        try { var r = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' }); if (r.ok) { var d = await r.json(); if (d && d.access_token) authToken = d.access_token; } } catch (e) {}
        return authToken;
      }
      async function loadProviders() {
        var tok = await ensureAuthToken(); var headers = {}; if (tok) headers['Authorization'] = 'Bearer ' + tok;
        var urls = ['/api/ai/models', '/ai/models'];
        for (var i = 0; i < urls.length; i++) {
          try {
            var r = await fetch(urls[i], { headers: headers, credentials: 'include' });
            if (!r.ok) continue;
            var data = await r.json();
            var list = Array.isArray(data) ? data : (Array.isArray(data && data.providers) ? data.providers : []);
            if (list.length) {
              providers = list;
              var lms = list.find(function (p) { return p.providerId === 'lm-studio'; });
              if (lms && Array.isArray(lms.models) && lms.models.length && !lmModels.length) {
                lmModels = lms.models.map(function (m) { return { id: m.modelId, label: m.label || m.modelId, provider: 'LM Studio', isLocal: true }; });
                isLmLive = Boolean(lms.isActiveInMastra || (lms.userConfig && lms.userConfig.testStatus === 'ok'));
              }
              updateModelTriggerLabel(); renderModelPopover(); break;
            }
          } catch (e) {}
        }
      }
      async function refreshLmModels() {
        isRefreshingLm = true; renderModelPopover();
        try {
          var proxyResp = await fetch('/api/llm-connection/lm-studio/live-models?baseUrl=' + encodeURIComponent('http://127.0.0.1:1234/v1'), { credentials: 'include' });
          if (proxyResp.ok) {
            var data = await proxyResp.json();
            if (data && data.success && Array.isArray(data.models) && data.models.length > 0) {
              lmModels = data.models.map(function (m) { return { id: m.modelId || m.id, label: m.label || m.name || m.modelId || m.id, provider: 'LM Studio', isLocal: true }; });
              isLmLive = true; safeSetLS('lm_studio_cached_models', JSON.stringify(lmModels)); isRefreshingLm = false; updateModelTriggerLabel(); renderModelPopover(); return;
            }
          }
        } catch (e) {}
        try {
          var direct = await fetch('http://127.0.0.1:1234/v1/models');
          if (direct.ok) {
            var dd = await direct.json();
            var raw = Array.isArray(dd && dd.data) ? dd.data : (Array.isArray(dd) ? dd : []);
            if (raw.length > 0) {
              lmModels = raw.map(function (m) { var mid = m.id || m.name || m.modelId; return { id: mid, label: m.name || mid, provider: 'LM Studio', isLocal: true }; });
              isLmLive = true; safeSetLS('lm_studio_cached_models', JSON.stringify(lmModels)); isRefreshingLm = false; updateModelTriggerLabel(); renderModelPopover(); return;
            }
          }
        } catch (e) {}
        try { var cached = JSON.parse(safeGetLS('lm_studio_cached_models', '[]')); if (Array.isArray(cached) && cached.length && !lmModels.length) lmModels = cached; } catch (e) {}
        isLmLive = false; isRefreshingLm = false; renderModelPopover();
      }
      async function callAgent(userPrompt, historyMsgs) {
        var docEl = document.querySelector('main.doc');
        var prompt = 'Current Document Title: ${escapeHtml(title)}\\nCurrent Page URL: ' + window.location.href + '\\n\\nDocument Content:\\n' + (docEl ? docEl.innerText.slice(0, 12000) : '') + '\\n\\nUser Request: ' + userPrompt;
        var tok = await ensureAuthToken();
        var h = { 'Content-Type': 'application/json' };
        if (tok) h['Authorization'] = 'Bearer ' + tok;
        if (selectedModel) h['x-model-id'] = selectedModel;
        if (selectedProvider) h['x-provider-id'] = selectedProvider;
        var res = await fetch('/ai/agents/multi-format-document-agent/generate', { method: 'POST', headers: h, credentials: 'include', body: JSON.stringify({ messages: historyMsgs.concat([{ role: 'user', content: prompt }]) }) });
        if (!res.ok) throw new Error('Request failed (' + res.status + ')');
        var ct = res.headers.get('content-type') || '';
        return ct.indexOf('application/json') !== -1 ? ((await res.json()).text || 'Done.') : (await res.text());
      }
      async function sendMessage(rawText) {
        var text = String(rawText || '').trim(); if (!text || isSending) return;
        setExpanded(true);
        var sess = getActiveSession();
        var priorHistory = (sess.messages || []).slice(1).map(function (m) { return { role: m.role, content: m.content }; });
        sess.messages.push({ role: 'user', content: text });
        var pendingMsg = { role: 'assistant', content: 'Thinking...' };
        sess.messages.push(pendingMsg);
        if (input) { input.value = ''; input.style.height = 'auto'; }
        isSending = true; updateSendButtonState(); renderMessages();
        try { pendingMsg.content = (await callAgent(text, priorHistory)) || 'Done.'; }
        catch (err) { pendingMsg.content = 'Error: ' + (err && err.message ? err.message : 'Unable to reach agent'); }
        finally { isSending = false; saveSessions(); updateSendButtonState(); renderMessages(); }
      }
      if (collapsedExpandAvatar) collapsedExpandAvatar.addEventListener('click', function () { setExpanded(true); });
      if (collapsedExpandBtn) collapsedExpandBtn.addEventListener('click', function () { setExpanded(true); });
      if (collapsedCount) collapsedCount.addEventListener('click', function () { setExpanded(true); });
      if (minimizeBtn) minimizeBtn.addEventListener('click', function () { setExpanded(false); });
      if (collapsedForm) collapsedForm.addEventListener('submit', function (e) { e.preventDefault(); var t = collapsedInput ? collapsedInput.value.trim() : ''; if (collapsedInput) collapsedInput.value = ''; if (!t) { setExpanded(true); return; } sendMessage(t); });
      if (historyBtn) historyBtn.addEventListener('click', function () { historyMenu.classList.toggle('open'); });
      if (historyNewBtn) historyNewBtn.addEventListener('click', startNewChat);
      if (newChatBtn) newChatBtn.addEventListener('click', startNewChat);
      if (clearChatBtn) clearChatBtn.addEventListener('click', function () { var sess = getActiveSession(); sess.messages = [createSession().messages[0]]; saveSessions(); renderMessages(); });
      if (input) {
        input.addEventListener('input', function () { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 120) + 'px'; updateSendButtonState(); });
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (input.value.trim() && !isSending) sendMessage(input.value); } });
      }
      if (sendBtn) sendBtn.addEventListener('click', function () { if (input && input.value.trim() && !isSending) sendMessage(input.value); });
      if (micBtn) micBtn.addEventListener('click', function () {
        var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SR) { if (input) { input.focus(); input.placeholder = 'Voice dictation not supported in this browser — type your request...'; } return; }
        if (isRecording && recognition) { recognition.stop(); isRecording = false; micBtn.classList.remove('recording'); return; }
        recognition = new SR(); recognition.lang = 'en-US'; recognition.interimResults = false; isRecording = true; micBtn.classList.add('recording');
        recognition.onresult = function (ev) { var tr = ev.results && ev.results[0] && ev.results[0][0] ? ev.results[0][0].transcript : ''; if (tr && input) { input.value = (input.value ? input.value + ' ' : '') + tr; updateSendButtonState(); } };
        recognition.onend = function () { isRecording = false; micBtn.classList.remove('recording'); };
        recognition.onerror = function () { isRecording = false; micBtn.classList.remove('recording'); };
        recognition.start();
      });
      if (modelTrigger) modelTrigger.addEventListener('click', function () { toggleModelPopover(); });
      if (modelClose) modelClose.addEventListener('click', function () { toggleModelPopover(false); });
      if (customModelInput && customModelAddBtn) customModelInput.addEventListener('input', function () { customModelAddBtn.disabled = !customModelInput.value.trim(); });
      if (customModelForm) customModelForm.addEventListener('submit', function (e) {
        e.preventDefault(); var val = customModelInput ? customModelInput.value.trim() : ''; if (!val) return;
        if (customModels.indexOf(val) === -1) { customModels.unshift(val); safeSetLS('custom_chat_models', JSON.stringify(customModels)); }
        customModelInput.value = ''; customModelAddBtn.disabled = true; selectModel(val, 'custom', 'cloud');
      });
      document.addEventListener('mousedown', function (ev) {
        if (modelWrap && !modelWrap.contains(ev.target)) toggleModelPopover(false);
        if (historyWrap && !historyWrap.contains(ev.target) && historyMenu) historyMenu.classList.remove('open');
      });
      updateModelTriggerLabel(); updateSendButtonState(); renderMessages(); renderModelPopover(); loadProviders(); refreshLmModels();
    })();
  </script>`;
}

export function upgradeInteractiveHtmlDocument(html: string, fallbackTitle = 'Generated Document'): string {
  if (
    html.includes('data-awas-chat-version="5"') &&
    html.includes('id="awasDocTopbar"') &&
    html.includes('id="awasDownloadPdfBtn"') &&
    html.includes('.doc {')
  ) {
    return html;
  }

  let out = html;
  if (out.includes('id="awasDocTopbar"') || out.includes('id="awasChatDock"') || out.includes('AWAS_HEAD_START')) {
    out = stripHtmlEnhancements(out);
  }
  const docMetaTitleMatch = out.match(/<strong>Document:<\/strong>\s*([^<]+)/i);
  const titleMatch = out.match(/<title>([\s\S]*?)<\/title>/i);
  const rawTitle = docMetaTitleMatch
    ? docMetaTitleMatch[1].trim()
    : titleMatch
      ? titleMatch[1].split('—')[0].trim()
      : fallbackTitle;
  const docTitle = rawTitle || fallbackTitle;
  const modelMatch = out.match(/<strong>Model:<\/strong>\s*<code>([^<]+)<\/code>/i);
  const docModel = modelMatch ? modelMatch[1].trim() : 'google/gemma-4-12b-qat';

  if (!out.includes('max-width: 920px') || !out.includes('.doc {')) {
    const baseDocStyle = `<style id="awasBaseDocStyle">
    :root { color-scheme: light; --text: #111827; --muted: #4b5563; --border: #e5e7eb; --bg: #f9fafb; --card: #ffffff; --accent: #1d4ed8; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px 16px 145px; background: var(--bg); color: var(--text); font-family: "Segoe UI", system-ui, -apple-system, sans-serif; line-height: 1.6; }
    .doc { max-width: 920px; margin: 0 auto; background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 40px 48px; box-shadow: 0 2px 12px rgba(0,0,0,0.04); }
    .doc-meta { font-size: 13px; color: var(--muted); border-bottom: 2px solid var(--border); padding-bottom: 12px; margin-bottom: 24px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
    h1 { font-size: 26px; margin: 0 0 14px; color: #0f172a; }
    h2 { font-size: 20px; margin: 28px 0 10px; padding-bottom: 6px; border-bottom: 1px solid var(--border); color: #1e293b; }
    h3 { font-size: 16px; margin: 20px 0 8px; color: var(--accent); }
    h4 { font-size: 14px; margin: 16px 0 6px; color: #334155; }
    p { margin: 0 0 12px; }
    ul, ol { margin: 0 0 14px; padding-left: 22px; }
    li { margin-bottom: 4px; }
    table { width: 100%; border-collapse: collapse; margin: 14px 0 20px; font-size: 14px; }
    th, td { border: 1px solid var(--border); padding: 8px 10px; text-align: left; vertical-align: top; }
    th { background: #f3f4f6; font-weight: 600; }
    blockquote { margin: 12px 0; padding: 10px 14px; border-left: 4px solid var(--accent); background: #eff6ff; color: #1e3a8a; }
    pre { background: #0f172a; color: #f8fafc; padding: 12px 14px; border-radius: 6px; overflow-x: auto; font-size: 13px; }
    code { background: #f3f4f6; padding: 1px 5px; border-radius: 4px; font-size: 0.9em; }
    pre code { background: none; padding: 0; }
    hr { border: none; border-top: 1px solid var(--border); margin: 24px 0; }
  </style>`;
    out = out.replace('</head>', `${baseDocStyle}\n</head>`);
  }

  if (!out.includes('id="awasEnhancementStyle"')) {
    out = out.replace('</head>', `${buildInteractiveHeadSnippet()}\n</head>`);
  }
  if (!out.includes('id="awasDocTopbar"')) {
    out = out.replace(/<body>/i, `<body>\n  ${buildInteractiveTopbarSnippet(docTitle)}`);
  }
  if (!out.includes('<!-- AWAS_DOC_CONTENT_START -->')) {
    const metaEndRe = /(<div class="doc-meta">[\s\S]*?<\/div>)/i;
    if (metaEndRe.test(out)) {
      out = out
        .replace(metaEndRe, '$1\n    <!-- AWAS_DOC_CONTENT_START --><div id="doc-content" class="doc-content">')
        .replace(/<\/main>/i, '</div><!-- AWAS_DOC_CONTENT_END -->\n  </main>');
    }
  }
  if (!out.includes('id="awasChatDock"')) {
    out = out.replace(/<\/body>/i, `${buildInteractiveBodySnippet(docTitle, docModel)}\n</body>`);
  }
  return out;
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
  </style>
  ${buildInteractiveHeadSnippet()}
</head>
<body>
  ${buildInteractiveTopbarSnippet(escapeHtml(title))}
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
  ${buildInteractiveBodySnippet(title, initialModel)}
</body>
</html>`;
}
