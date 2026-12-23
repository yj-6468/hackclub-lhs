(() => {
  const byId = (id) => document.getElementById(id);
  const accessForm = byId('access-form');
  const chatForm = byId('chat-form');
  const messageInput = byId('message');
  const messages = byId('messages');
  const modelPicker = byId('chat-model');
  const modelLabels = { sonnet: 'Sonnet', haiku: 'Haiku', opus: 'Opus' };
  const MAX_IMAGES = 10;
  const MAX_ATTACHMENT_CHARS = 3_100_000;
  const MAX_INLINE_PDF_BYTES = 2_000_000;
  const MAX_PDF_BYTES = 30_000_000;
  const MAX_PDFS = 10;
  const PDF_TYPE = 'application/pdf';
  let authorization = '';
  let signedInId = '';
  let isAdmin = false;
  let activeView = 'chat';
  let historyAvailable = false;
  let largePDFUploads = false;
  let historyOffset = null;
  let usageLoad = 0;
  let history = [];
  let busy = false;
  let attachments = [];
  let preparingFiles = false;
  let editing = null;
  const webButton = byId('use-web');

  function attachmentPreview(file, container) {
    if (file.media_type === PDF_TYPE) {
      const chip = document.createElement('span');
      chip.className = 'pdf-chip';
      chip.textContent = file.name;
      container.append(chip);
      return;
    }
    const preview = document.createElement('img');
    preview.src = `data:${file.media_type};base64,${file.data}`;
    preview.alt = 'Attached image';
    container.append(preview);
  }
  function renderAttachments() {
    const container = byId('attachments');
    container.replaceChildren();
    attachments.forEach((file, index) => {
      const item = document.createElement('div');
      attachmentPreview(file, item);
      const remove = document.createElement('button');
      remove.type = 'button'; remove.textContent = '×';
      remove.setAttribute('aria-label', file.media_type === PDF_TYPE ? `Remove ${file.name}` : `Remove image ${index + 1}`);
      remove.disabled = busy || preparingFiles;
      remove.addEventListener('click', () => { attachments.splice(index, 1); renderAttachments(); });
      item.append(remove); container.append(item);
    });
  }

  async function readPDF(file) {
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('This PDF could not be read.'));
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.readAsDataURL(largePDFUploads ? file.slice(0, 5) : file);
    });
    if (!data || !atob(data.slice(0, 8)).startsWith('%PDF-')) throw new Error('Choose a valid PDF file.');
    return { media_type: PDF_TYPE, name: file.name || 'PDF attachment', size: file.size,
      ...(largePDFUploads ? { file } : { data }) };
  }

  async function readImage(file) {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) || file.size > 10_000_000) {
      throw new Error('Choose a PNG, JPEG, WebP, or GIF image under 10 MB.');
    }
    const bitmap = await createImageBitmap(file);
    try {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      const longestSide = Math.max(bitmap.width, bitmap.height);
      // Reserve enough room for a full batch in the JSON request.
      for (const limit of [1280, 960, 720, 512]) {
        const scale = Math.min(1, limit / longestSide);
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        context.fillStyle = '#fff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        for (const quality of [.85, .65, .45]) {
          const data = canvas.toDataURL('image/jpeg', quality).split(',')[1];
          if (data.length <= MAX_ATTACHMENT_CHARS / MAX_IMAGES) return { media_type: 'image/jpeg', data };
        }
      }
      throw new Error('This image is too detailed. Try a smaller image.');
    } finally { bitmap.close(); }
  }

  async function attachFiles(files) {
    if (!files.length || busy || preparingFiles || !authorization) return;
    preparingFiles = true;
    updateComposer();
    byId('chat-status').textContent = 'Preparing attachments…';
    try {
      const next = attachments.slice();
      for (const file of files) {
        const isPDF = file.type === PDF_TYPE || (!file.type && /\.pdf$/i.test(file.name));
        if (isPDF) {
          const pdfs = next.filter(file => file.media_type === PDF_TYPE);
          if (pdfs.length >= MAX_PDFS) throw new Error(`Attach up to ${MAX_PDFS} PDFs per message.`);
          const total = pdfs.reduce((size, file) => size + file.size, file.size);
          if (total > (largePDFUploads ? MAX_PDF_BYTES : MAX_INLINE_PDF_BYTES)) {
            throw new Error(`Attach up to ${largePDFUploads ? '30 MB' : '2 MB'} of PDFs total per message.`);
          }
        } else if (next.filter(file => file.media_type !== PDF_TYPE).length >= MAX_IMAGES) {
          throw new Error(`Attach up to ${MAX_IMAGES} images per message.`);
        }
        const attachment = await (isPDF ? readPDF(file) : readImage(file));
        next.push(attachment);
        const size = next.reduce((total, file) => total + (file.data?.length || 0), 0);
        if (size > MAX_ATTACHMENT_CHARS) throw new Error('These attachments are too large together. Remove a file or send it separately.');
      }
      attachments = next;
      byId('chat-status').textContent = '';
    } catch (error) { byId('chat-status').textContent = error.message || 'This attachment could not be read.'; }
    finally {
      preparingFiles = false;
      byId('image-files').value = '';
      byId('pdf-file').value = '';
      updateComposer();
    }
  }
  for (const [button, input] of [['attach-image', 'image-files'], ['attach-pdf', 'pdf-file']]) {
    byId(button).addEventListener('click', () => byId(input).click());
    byId(input).addEventListener('change', event => attachFiles(Array.from(event.target.files)));
  }
  messageInput.addEventListener('paste', event => {
    const files = Array.from(event.clipboardData?.files || []);
    if (files.length) { event.preventDefault(); attachFiles(files); }
  });
  webButton.addEventListener('click', () => {
    webButton.setAttribute('aria-pressed', String(webButton.getAttribute('aria-pressed') !== 'true'));
  });

  async function api(method, body, credentials = authorization, query = '') {
    const response = await fetch('/api/clubhelper' + query, {
      method,
      headers: { Authorization: credentials,
        ...(method === 'GET' && !query && credentials.startsWith('Basic ') ? { 'X-Club-Login': '1' } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(method === 'POST' ? 235000 : 55000),
      cache: 'no-store'
    });
    let result;
    try { result = await response.json(); }
    catch { throw new Error('The chat server is unavailable. Please contact a club leader.'); }
    if (!response.ok) {
      const error = new Error(result.error || 'Something went wrong. Please try again.');
      error.status = response.status;
      throw error;
    }
    return result;
  }

  async function preparePDFUploads(pending) {
    const files = [...new Set(pending.flatMap(message => message.pdfFiles || []))];
    const toUpload = files.filter(pdf => pdf.file && !(pdf.upload?.expiresAt > Date.now()));
    if (!toUpload.length) return;
    byId('chat-status').textContent = 'Uploading PDFs…';
    const { uploads } = await api('POST', { sizes: toUpload.map(pdf => pdf.size) }, authorization, '?view=pdf-upload');
    const expiresAt = Date.now() + 50 * 60 * 1000;
    const results = await Promise.allSettled(toUpload.map(async (pdf, index) => {
      const { url, path, size } = uploads[index];
      const response = await fetch(url, {
        method: 'PUT', headers: { 'Content-Type': PDF_TYPE, 'x-vercel-blob-access': 'private' }, body: pdf.file,
        credentials: 'omit', signal: AbortSignal.timeout(240000)
      });
      if (!response.ok) throw new Error(`Could not upload ${pdf.name}. Please try again.`);
      pdf.upload = { path, size, expiresAt };
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  function chatPayload({ pdfFiles = [], ...message }) {
    if (pdfFiles.length === 1 && pdfFiles[0].data) return { ...message, pdf: pdfFiles[0].data };
    if (!pdfFiles.length) return message;
    const pdfs = pdfFiles.map(pdf => pdf.data || { path: pdf.upload.path, size: pdf.upload.size });
    return { ...message, pdfs };
  }

  async function refreshUsage() {
    if (!isAdmin || activeView !== 'usage') return;
    const load = ++usageLoad;
    const refresh = byId('usage-refresh');
    refresh.disabled = true;
    byId('usage-status').textContent = 'Loading usage…';
    byId('usage-table-wrap').hidden = true;
    byId('usage-period').textContent = '';
    try {
      const query = new URLSearchParams({ view: 'usage', date: byId('usage-date').value });
      const result = await api('GET', undefined, authorization, '?' + query);
      if (load !== usageLoad) return;
      const format = new Intl.NumberFormat();
      const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
      let hasPartialCost = false;
      const rows = result.users.map(user => {
        const row = document.createElement('tr');
        const member = document.createElement('th');
        member.scope = 'row';
        member.textContent = user.id;
        row.append(member);
        for (const number of [user.requests, user.inputTokens, user.outputTokens, user.inputTokens + user.outputTokens]) {
          const value = document.createElement('td');
          value.textContent = result.storageConfigured === false ? '—' : format.format(number);
          row.append(value);
        }
        const cost = document.createElement('td');
        const partial = user.pricedRequests < user.requests;
        const hasEstimate = user.requests === 0 || user.pricedRequests > 0 || user.costNanos > 0;
        if (result.storageConfigured === false || !hasEstimate) cost.textContent = '—';
        else {
          const usd = user.costNanos / 1_000_000_000;
          cost.textContent = (usd > 0 && usd < .0001 ? '<$0.0001' : dollars.format(usd)) + (partial ? '*' : '');
        }
        hasPartialCost ||= result.storageConfigured !== false && partial;
        row.append(cost);
        return row;
      });
      byId('usage-rows').replaceChildren(...rows);
      byId('usage-cost-note').hidden = !hasPartialCost;
      byId('usage-table-wrap').hidden = false;
      const date = byId('usage-date').value;
      byId('usage-period').textContent = date || (result.since
        ? 'Tracking since ' + new Date(result.since).toLocaleDateString('en-US', { timeZone: 'America/New_York' })
        : '');
      byId('usage-status').textContent = result.storageConfigured === false
        ? 'Connect usage storage to start tracking requests and tokens.'
        : !date && !result.since ? 'No requests recorded yet.' : '';
    } catch (error) {
      if (load !== usageLoad) return;
      if (error.status === 401) {
        lock();
        byId('access-status').textContent = 'Your sign-in is no longer valid. Please sign in again.';
        return;
      }
      byId('usage-status').textContent = error.message;
    } finally {
      if (load === usageLoad) refresh.disabled = false;
    }
  }

  const eastern = { timeZone: 'America/New_York' };
  const easternDay = () => new Intl.DateTimeFormat('sv-SE', eastern).format(new Date());

  function tabValue(key, value) {
    try {
      if (value === undefined) return sessionStorage.getItem(key);
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    } catch { return null; }
  }

  const savedTurns = new Map();
  let threadId = null;
  let turnIds = [];
  let threadLoad = 0;

  function toggleDrawer(open) {
    byId('workspace-sidebar').classList.toggle('open', open);
    byId('open-chats').setAttribute('aria-expanded', String(open));
    byId('close-chats').hidden = !open;
    if (open) byId('thread-list').querySelector('button')?.focus();
  }
  byId('open-chats').addEventListener('click', () => toggleDrawer(true));
  byId('close-chats').addEventListener('click', () => toggleDrawer(false));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !byId('close-chats').hidden) {
      toggleDrawer(false);
      byId('open-chats').focus();
    }
  });

  byId('delete-all-chats').addEventListener('click', async () => {
    if (busy || preparingFiles || !window.confirm('Permanently delete all your saved chats, including the open conversation? This cannot be undone.')) return;
    const status = byId('thread-status');
    threadLoad++;
    byId('retry-threads').hidden = true;
    setBusy(true);
    status.textContent = 'Deleting chats…';
    try {
      await api('POST', { confirm: true }, authorization, '?view=delete-all-chats');
      savedTurns.clear();
      if (threadId || history.length) clearChat();
      renderThreads();
      status.textContent = 'No recent chats';
    } catch (error) {
      if (error.status === 401) return lock();
      status.textContent = error.message;
      byId('retry-threads').hidden = false;
    } finally {
      if (signedInId) setBusy(false);
      else busy = false;
    }
  });

  async function deleteThread(id, title) {
    if (busy || preparingFiles || !window.confirm(`Delete “${title}” and all its messages? This cannot be undone.`)) return;
    const status = byId('thread-status');
    setBusy(true);
    status.textContent = 'Deleting chat…';
    try {
      await api('POST', { threadId: id }, authorization, '?view=delete-thread');
      for (const [key, turn] of savedTurns) {
        if ((turn.threadId || turn.turnId) === id) savedTurns.delete(key);
      }
      if (threadId === id) clearChat();
      renderThreads();
      status.textContent = savedTurns.size ? '' : 'No recent chats';
    } catch (error) {
      if (error.status === 401) return lock();
      status.textContent = error.message;
    } finally {
      if (signedInId) setBusy(false);
      else busy = false;
      if (signedInId && !threadId) messageInput.focus();
    }
  }

  function editThreadTitle(button, id, latest) {
    if (busy || preparingFiles) return;
    const input = document.createElement('input');
    input.className = 'thread-title';
    input.setAttribute('aria-label', 'Chat name');
    input.maxLength = 90;
    input.value = button.title;
    button.replaceWith(input);
    input.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        input.value = button.title;
        input.blur();
      } else if (event.key === 'Enter') input.blur();
    });
    input.addEventListener('blur', async () => {
      input.replaceWith(button);
      const title = input.value.trim();
      if (!title || title === button.title || busy || preparingFiles) return;
      const status = byId('thread-status');
      setBusy(true);
      status.textContent = 'Saving name…';
      try {
        const result = await api('POST', { threadId: id, title }, authorization, '?view=rename-thread');
        latest.title = result.title;
        renderThreads();
        status.textContent = '';
      } catch (error) {
        if (error.status === 401) return lock();
        status.textContent = error.message;
      } finally {
        if (signedInId) setBusy(false);
        else busy = false;
      }
    }, { once: true });
    input.focus();
    input.select();
  }

  function renderThreads() {
    const list = byId('thread-list');
    list.replaceChildren();
    const threads = new Map();
    const titles = new Map();
    const recent = [...savedTurns.values()].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    for (const turn of recent) {
      const id = turn.threadId || turn.turnId;
      if (turn.title && !titles.has(id)) titles.set(id, turn.title);
      if (threads.has(id)) continue;
      const chain = [];
      let current = turn;
      while (current && (current.threadId || current.turnId) === id) {
        chain.push(current);
        current = savedTurns.get(current.parentId);
      }
      threads.set(id, chain.reverse());
    }
    for (const [id, turns] of threads) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.thread = id;
      button.title = titles.get(id) || turns[0].message.trim().replace(/\s+/g, ' ').slice(0, 90);
      button.textContent = button.title;
      button.setAttribute('aria-current', String(id === threadId));
      button.addEventListener('click', () => {
        if (busy || preparingFiles) return;
        toggleDrawer(false);
        if (id === threadId) return;
        clearChat();
        threadId = id;
        tabValue('club-thread', id);
        for (const turn of turns) {
          const article = addMessage('user', turn.message);
          addEditAction(article, history.length, turn.message, []);
          addMessage('assistant', turn.reply);
          history.push({ role: 'user', content: turn.message }, { role: 'assistant', content: turn.reply });
          turnIds.push(turn.turnId);
        }
        renderThreads();
        messages.scrollTop = messages.scrollHeight;
      });
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'rename-thread';
      rename.title = 'Rename chat';
      rename.setAttribute('aria-label', 'Rename chat: ' + button.title);
      rename.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 16 12-12a2.8 2.8 0 0 1 4 4L8 20l-5 1 1-5Zm10-10 4 4"/></svg>';
      rename.addEventListener('click', () => editThreadTitle(button, id, turns.at(-1)));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'delete-thread';
      remove.title = 'Delete chat';
      remove.setAttribute('aria-label', 'Delete chat: ' + button.title);
      remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/></svg>';
      remove.addEventListener('click', () => deleteThread(id, button.title));
      list.append(button, rename, remove);
    }
  }

  async function loadThreads() {
    const previous = tabValue('club-thread');
    const load = ++threadLoad;
    const status = byId('thread-status');
    byId('retry-threads').hidden = true;
    status.textContent = 'Loading chats…';
    let offset = 0;
    try {
      do {
        const page = await api('GET', undefined, authorization, '?view=history&offset=' + offset);
        if (load !== threadLoad) return;
        for (const entry of page.entries) savedTurns.set(entry.turnId, entry);
        offset = page.next;
      } while (offset !== null);
      renderThreads();
      if (previous && !threadId && !busy && !preparingFiles && !messageInput.value && !attachments.length &&
          previous === tabValue('club-thread')) {
        Array.from(byId('thread-list').children).find(row => row.dataset.thread === previous)?.click();
      }
      status.textContent = savedTurns.size ? '' : 'No recent chats';
    } catch (error) {
      if (load !== threadLoad) return;
      if (error.status === 401) return lock();
      status.textContent = 'Could not load chats.';
      byId('retry-threads').hidden = false;
    }
  }
  byId('retry-threads').addEventListener('click', loadThreads);

  async function refreshHistory(offset = 0) {
    if (!isAdmin || !historyAvailable || activeView !== 'history') return;
    const load = ++usageLoad;
    const entries = byId('history-entries');
    const status = byId('history-status');
    const more = byId('history-more');
    const member = byId('history-member');
    if (offset === 0) entries.replaceChildren();
    more.disabled = true;
    status.textContent = 'Loading diagnostics…';
    const query = new URLSearchParams({
      view: 'diagnostics', date: byId('history-date').value, offset
    });
    if (isAdmin) query.set('member', member.value || signedInId);
    try {
      const result = await api('GET', undefined, authorization, '?' + query);
      if (load !== usageLoad) return;
      if (isAdmin) {
        member.replaceChildren(...result.members.map(id => new Option(id, id)));
        member.value = query.get('member');
      }
      for (const entry of result.entries) {
        const article = document.createElement('article');
        article.className = 'history-entry';
        const time = document.createElement('time');
        time.dateTime = entry.timestamp;
        time.textContent = new Date(entry.timestamp).toLocaleTimeString('en-US', {
          ...eastern, hour: 'numeric', minute: '2-digit'
        });
        article.append(time);
        for (const [label, content] of [['Message', entry.message], ['Reply', entry.reply]]) {
          const details = document.createElement('details');
          const summary = document.createElement('summary');
          summary.textContent = label;
          const text = document.createElement('p');
          text.textContent = content;
          details.append(summary, text);
          article.append(details);
        }
        entries.append(article);
      }
      historyOffset = result.next;
      more.hidden = historyOffset === null;
      status.textContent = entries.children.length ? '' : 'No saved chats for this day.';
    } catch (error) {
      if (load !== usageLoad) return;
      if (error.status === 401) {
        lock();
        byId('access-status').textContent = 'Your sign-in is no longer valid. Please sign in again.';
        return;
      }
      more.hidden = true;
      status.textContent = error.message;
    } finally {
      if (load === usageLoad) more.disabled = false;
    }
  }

  function setView(view) {
    usageLoad++;
    if (isAdmin && view === 'diagnostics') view = 'history';
    const allowed = (isAdmin && view === 'usage') || (isAdmin && historyAvailable && view === 'history');
    activeView = allowed ? view : 'chat';
    for (const report of ['usage', 'history']) {
      byId(report + '-panel').hidden = activeView !== report;
      byId(report + '-toggle').textContent = activeView === report ? 'Chat' : report === 'usage' ? 'Usage' : byId('history-title').textContent;
    }
    byId('conversation').hidden = activeView !== 'chat';
    byId('new-chat').hidden = activeView !== 'chat';
    const url = new URL(window.location.href);
    if (activeView === 'chat') url.searchParams.delete('view');
    else url.searchParams.set('view', isAdmin && activeView === 'history' ? 'diagnostics' : activeView);
    window.history.replaceState(null, '', url);
    if (activeView === 'usage') {
      byId('usage-title').focus();
      refreshUsage();
    } else if (activeView === 'history') {
      byId('history-date').value ||= easternDay();
      byId('history-title').focus();
      refreshHistory();
    } else {
      messageInput.focus();
    }
  }

  byId('usage-toggle').addEventListener('click', () => setView(activeView === 'usage' ? 'chat' : 'usage'));
  byId('history-toggle').addEventListener('click', () => setView(activeView === 'history' ? 'chat' : 'history'));
  byId('usage-refresh').addEventListener('click', refreshUsage);
  byId('usage-date').addEventListener('change', refreshUsage);
  byId('usage-all').addEventListener('click', () => {
    byId('usage-date').value = '';
    refreshUsage();
  });
  for (const id of ['history-date', 'history-member']) byId(id).addEventListener('change', () => refreshHistory());
  byId('history-more').addEventListener('click', () => {
    if (historyOffset !== null) refreshHistory(historyOffset);
  });

  const preview = byId('pdf-preview');
  const pdfPage = byId('pdf-export');
  const shell = document.querySelector('.app-shell');
  let previewTrigger;

  function clearPdfExport() {
    if (preview.hidden) return;
    preview.hidden = true;
    pdfPage.replaceChildren();
    shell.hidden = false;
    previewTrigger?.focus({ preventScroll: true });
    previewTrigger = null;
  }

  byId('pdf-back').addEventListener('click', clearPdfExport);
  preview.addEventListener('keydown', event => {
    if (event.key === 'Escape') clearPdfExport();
  });
  byId('pdf-print').addEventListener('click', () => {
    try {
      window.print();
    } catch {
      byId('pdf-hint').textContent = 'Use your browser’s Print menu to save this page as a PDF.';
    }
  });

  function previewReplyPdf(trigger, text, content, sources) {
    // Keep the visible document mounted through preview, printing and retries.
    const body = text.cloneNode(true);
    if (!body.textContent.trim()) {
      body.classList.remove('markdown-body');
      body.textContent = content;
    }
    if (!body.textContent.trim()) {
      byId('chat-status').textContent = 'This reply has no text to export.';
      return;
    }
    pdfPage.replaceChildren(body);
    if (sources) pdfPage.append(sources.cloneNode(true));
    previewTrigger = trigger;
    byId('pdf-hint').textContent = 'Choose Save as PDF in the print dialog.';
    shell.hidden = true;
    preview.hidden = false;
    byId('pdf-print').focus();
  }

  byId('make-quiz').addEventListener('click', () => {
    const topic = messageInput.value.trim() || (attachments.length ? 'the attached material' : '');
    const prefix = 'Make an interactive quiz about ';
    if (!messageInput.value.startsWith(prefix)) messageInput.value = prefix + topic;
    messageInput.focus();
    messageInput.setSelectionRange(messageInput.value.length, messageInput.value.length);
  });

  function addMessage(role, content, files = [], sources = []) {
    const article = document.createElement('article');
    article.className = `message ${role}`;
    const header = document.createElement('div');
    header.className = 'message-header';
    const label = document.createElement('h3');
    label.className = 'message-label';
    label.textContent = role === 'user' ? 'You' : 'Club helper';
    const text = document.createElement(role === 'assistant' ? 'div' : 'p');
    text.className = 'message-body';
    const quiz = role === 'assistant' && window.ClubQuiz?.parse(content);
    if (quiz) {
      window.ClubQuiz.render(text, quiz);
      content = window.ClubQuiz.worksheet(quiz);
    } else if (role === 'assistant' && window.ChatMarkdown) {
      window.ChatMarkdown.render(text, content);
    } else {
      text.textContent = content;
    }
    header.append(label);
    article.append(header, text);
    if (files.length) {
      const gallery = document.createElement('div'); gallery.className = 'sent-images';
      files.forEach(file => attachmentPreview(file, gallery)); article.append(gallery);
    }
    if (sources.length) {
      const links = document.createElement('div'); links.className = 'sources';
      links.append(document.createTextNode('Sources: '));
      for (const source of sources) {
        if (!/^https?:\/\//i.test(source.url)) continue;
        const link = document.createElement('a'); link.href = source.url;
        link.textContent = source.title || source.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        links.append(link);
      }
      article.append(links);
    }
    if (role === 'assistant') {
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'quiet-button message-action';
      copy.textContent = 'Copy reply';
      let resetTimer;
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(content);
          copy.textContent = 'Copied';
          byId('copy-status').textContent = 'Reply copied.';
        } catch {
          copy.textContent = 'Copy failed';
          byId('copy-status').textContent = 'Could not copy the reply.';
        }
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => { copy.textContent = 'Copy reply'; }, 1800);
      });
      const pdf = document.createElement('button');
      pdf.type = 'button';
      pdf.className = 'quiet-button message-action save-pdf';
      pdf.textContent = 'Save PDF';
      pdf.title = 'Preview this reply before saving as PDF';
      pdf.addEventListener('click', () => {
        let printable = text;
        if (quiz) {
          printable = document.createElement('div');
          printable.className = 'message-body';
          printable.textContent = content;
          window.ChatMarkdown?.render(printable, content);
        }
        previewReplyPdf(pdf, printable, content, article.querySelector('.sources'));
      });
      header.append(copy, pdf);
    }
    messages.append(article);
    if (role === 'assistant') article.scrollIntoView({ block: 'start' });
    else messages.scrollTop = messages.scrollHeight;
    return article;
  }

  function updateComposer() {
    const blocked = busy || preparingFiles;
    for (const id of ['attach-image', 'attach-pdf', 'make-quiz', 'delete-all-chats', 'send', 'new-chat', 'lock-chat', 'cancel-edit', 'usage-toggle', 'history-toggle']) {
      byId(id).disabled = blocked;
    }
    webButton.disabled = busy;
    modelPicker.disabled = busy;
    messageInput.disabled = busy;
    byId('edit-banner').hidden = !editing;
    byId('send-icon').toggleAttribute('hidden', !!editing);
    byId('resend-label').hidden = !editing;
    byId('send').classList.toggle('resend-button', !!editing);
    byId('send').setAttribute('aria-label', busy ? 'Waiting for reply' : editing ? 'Resend message' : 'Send message');
    for (const button of messages.querySelectorAll('.edit-message')) button.disabled = blocked || !!editing;
    renderAttachments();
  }

  function addEditAction(article, index, content, files) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quiet-button message-action edit-message';
    button.textContent = 'Edit';
    button.setAttribute('aria-label', 'Edit and resend message');
    button.addEventListener('click', () => {
      if (busy || preparingFiles || editing) return;
      editing = { index, draft: messageInput.value, draftFiles: attachments, button };
      messageInput.value = content;
      attachments = files.slice();
      byId('chat-status').textContent = '';
      updateComposer();
      messageInput.focus();
    });
    article.querySelector('.message-header').append(button);
  }

  function finishEdit() {
    const previous = editing;
    editing = null;
    messageInput.value = previous.draft;
    attachments = previous.draftFiles;
    updateComposer();
  }

  byId('cancel-edit').addEventListener('click', () => {
    if (!editing || busy || preparingFiles) return;
    const button = editing.button;
    finishEdit();
    byId('chat-status').textContent = '';
    button.focus();
  });

  function setBusy(value) {
    busy = value;
    updateComposer();
    byId('connection-status').textContent = `Signed in as ${signedInId}`;
  }

  function clearChat() {
    clearPdfExport();
    tabValue('club-thread', null);
    threadId = null;
    turnIds = [];
    for (const row of byId('thread-list').querySelectorAll('[data-thread]')) row.setAttribute('aria-current', 'false');
    webButton.setAttribute('aria-pressed', 'true');
    history = [];
    editing = null;
    messages.replaceChildren();
    attachments = [];
    updateComposer();
    byId('chat-status').textContent = '';
    byId('copy-status').textContent = '';
    messageInput.value = '';
    messageInput.focus();
  }

  function lock() {
    tabValue('club-session', null);
    threadLoad++;
    toggleDrawer(false);
    savedTurns.clear();
    byId('thread-list').replaceChildren();
    byId('thread-status').textContent = '';
    byId('recent-chats').hidden = true;
    byId('open-chats').hidden = true;
    clearChat();
    authorization = '';
    signedInId = '';
    isAdmin = false;
    activeView = 'chat';
    historyAvailable = false;
    usageLoad++;
    byId('usage-toggle').hidden = true;
    byId('usage-panel').hidden = true;
    byId('history-toggle').hidden = true;
    byId('history-panel').hidden = true;
    byId('history-entries').replaceChildren();
    byId('history-member').replaceChildren();
    byId('usage-rows').replaceChildren();
    byId('new-chat').hidden = false;
    modelPicker.replaceChildren(new Option('Haiku', 'haiku'));
    byId('user-id').value = '';
    byId('password').value = '';
    byId('access-panel').hidden = false;
    byId('conversation').hidden = true;
    byId('lock-chat').hidden = true;
    byId('new-chat').disabled = true;
    byId('connection-status').textContent = 'Signed out';
    byId('user-id').focus();
  }

  accessForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const id = byId('user-id').value.trim();
    const password = byId('password').value;
    // UTF-8 supports passwords containing non-ASCII characters and colons.
    const credentials = `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`${id}:${password}`)))}`;
    await signIn(credentials);
  });

  async function signIn(credentials, restoring = false) {
    byId('unlock').disabled = true;
    byId('access-status').textContent = 'Signing in…';
    try {
      const result = await api('GET', undefined, credentials);
      if (!restoring) {
        tabValue('club-session', result.session || null);
        tabValue('club-thread', null);
      }
      authorization = result.session ? 'Session ' + result.session : credentials;
      signedInId = result.userId;
      isAdmin = result.isAdmin === true;
      byId('usage-toggle').hidden = !isAdmin;
      historyAvailable = result.chatHistoryAvailable === true;
      const personal = historyAvailable && !isAdmin;
      byId('delete-all-chats').hidden = !personal || result.canDeleteAllChats !== true;
      byId('recent-chats').hidden = !personal;
      byId('open-chats').hidden = !personal;
      byId('history-toggle').hidden = !isAdmin || !historyAvailable;
      if (personal) loadThreads();
      byId('history-member').hidden = !isAdmin;
      byId('history-member-label').hidden = !isAdmin;
      const allowedModels = Array.isArray(result.allowedModels) ? result.allowedModels : ['haiku'];
      largePDFUploads = result.largePDFUploads === true;
      byId('attach-pdf').title = `Attach up to ${MAX_PDFS} PDFs (${largePDFUploads ? '30 MB' : '2 MB'} total)`;
      modelPicker.replaceChildren(...allowedModels.filter(model => Object.hasOwn(modelLabels, model))
        .map(model => new Option(modelLabels[model], model)));
      modelPicker.value = allowedModels.includes(result.defaultModel) ? result.defaultModel : 'haiku';
      byId('password').value = '';
      byId('access-panel').hidden = true;
      byId('conversation').hidden = false;
      byId('lock-chat').hidden = false;
      byId('access-status').textContent = '';
      setBusy(false);
      setView(new URL(window.location.href).searchParams.get('view'));
    } catch (error) {
      if (restoring && error.status === 401) {
        lock();
        byId('access-status').textContent = 'Session expired. Please sign in again.';
        return;
      }
      byId('access-status').textContent = error.name === 'TimeoutError' ? 'The connection timed out. Please try again.' : error.message;
    } finally {
      byId('unlock').disabled = false;
      byId('login-fields').disabled = false;
    }
  }

  chatForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || preparingFiles || !authorization) return;
    const draft = messageInput.value;
    const web = webButton.getAttribute('aria-pressed') === 'true';
    const sentFiles = attachments.slice();
    const pdfFiles = sentFiles.filter(file => file.media_type === PDF_TYPE);
    const images = sentFiles.filter(file => file.media_type !== PDF_TYPE);
    const content = draft.trim() || (pdfFiles.length > 1 ? 'Summarize these PDFs.' : pdfFiles.length ? 'Summarize this PDF.' : images.length ? 'Describe the attached images.' : '');
    if (!content) return;
    const index = editing ? editing.index : history.length;
    const prior = history.slice(0, index);
    const nextMessage = { role: 'user', content };
    if (images.length) nextMessage.images = images;
    if (pdfFiles.length) nextMessage.pdfFiles = pdfFiles;
    const pending = [...prior.slice(-20), nextMessage];
    while (pending.length > 1 && exceedsContextLimits(pending)) pending.splice(0, 2);
    let userMessage = editing ? null : addMessage('user', content, sentFiles);
    attachments = [];
    messageInput.value = '';
    byId('chat-status').textContent = 'Thinking…';
    setBusy(true);
    let shouldLock = false;
    try {
      await preparePDFUploads(pending);
      byId('chat-status').textContent = 'Thinking…';
      const payload = { messages: pending.map(chatPayload), web, model: modelPicker.value };
      if (historyAvailable && !isAdmin) {
        payload.threadId = threadId;
        payload.parentId = turnIds[index / 2 - 1] || null;
      }
      const encoder = new TextEncoder();
      while (encoder.encode(JSON.stringify(payload)).length > 4_000_000) {
        if (payload.messages.length === 1) throw new Error('This message exceeds the 4 MB request limit. Split it into smaller parts.');
        payload.messages.splice(0, 2);
      }
      const result = await api('POST', payload);
      if (typeof result.reply !== 'string' || !result.reply.trim()) throw new Error('Claude returned no text. Please try again.');
      if (editing) {
        for (const element of Array.from(messages.children).slice(index)) element.remove();
        userMessage = addMessage('user', content, sentFiles);
        finishEdit();
      }
      history = [...prior, nextMessage, { role: 'assistant', content: result.reply }];
      if (result.turn) {
        threadId = result.turn.threadId;
        tabValue('club-thread', threadId);
        turnIds = [...turnIds.slice(0, index / 2), result.turn.turnId];
        savedTurns.set(result.turn.turnId, { ...result.turn, message: content, reply: result.reply });
        byId('thread-status').textContent = '';
        renderThreads();
      }
      addEditAction(userMessage, index, draft.trim(), sentFiles);
      addMessage('assistant', result.reply, [], result.sources || []);
      byId('chat-status').textContent = result.truncated ? 'Reply reached the length limit. Ask me to continue.' : (result.warning || '');
    } catch (error) {
      if (error.status === 422) {
        for (const message of pending) for (const pdf of message.pdfFiles || []) delete pdf.upload;
      }
      userMessage?.remove();
      messageInput.value = draft;
      attachments = sentFiles;
      byId('chat-status').textContent = error.name === 'TimeoutError' ? 'The request timed out. Your message is ready to try again.' : error.message;
      shouldLock = error.status === 401;
    } finally {
      setBusy(false);
      if (shouldLock) {
        lock();
        byId('access-status').textContent = 'Your sign-in is no longer valid. Please sign in again.';
      } else { messageInput.focus(); }
    }
  });

  function exceedsContextLimits(list) {
    let attachmentSize = 0;
    let imageCount = 0;
    let pdfCount = 0;
    let pdfBytes = 0;
    for (const message of list) {
      for (const image of message.images || []) {
        imageCount++;
        attachmentSize += image.data.length;
      }
      for (const pdf of message.pdfFiles || []) {
        pdfCount++;
        pdfBytes += pdf.size;
        attachmentSize += pdf.data?.length || 0;
      }
    }
    return attachmentSize > MAX_ATTACHMENT_CHARS || imageCount > MAX_IMAGES * 2 ||
      pdfCount > MAX_PDFS || pdfBytes > MAX_PDF_BYTES;
  }

  messageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !busy) {
      event.preventDefault();
      chatForm.requestSubmit();
    }
  });
  byId('new-chat').addEventListener('click', clearChat);
  byId('lock-chat').addEventListener('click', () => {
    if (authorization.startsWith('Session ')) {
      api('POST', {}, authorization, '?view=logout').catch(() => {
        if (!authorization) byId('access-status').textContent = 'Signed out locally. The server could not confirm sign-out.';
      });
    }
    lock();
  });

  // Enable credentials only after the submit handler exists and HTTP can serve the API.
  // If scripts fail to load, the form stays disabled instead of submitting a password in a URL.
  if (['http:', 'https:'].includes(window.location.protocol)) {
    const session = tabValue('club-session');
    if (session) signIn('Session ' + session, true);
    else {
      byId('login-fields').disabled = false;
      byId('access-status').textContent = '';
    }
  } else {
    byId('access-status').textContent = 'Open this page through the website or local server to sign in.';
  }
})();
