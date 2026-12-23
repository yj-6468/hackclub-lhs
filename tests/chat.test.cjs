const {test}=require('node:test');
const assert=require('node:assert/strict');
const {JSDOM}=require('jsdom');
const fs=require('node:fs');
test('image paste, web toggle, failed-send recovery and new chat work without welcome elements',async()=>{
  const {window:w}=new JSDOM(fs.readFileSync('clubhelper/index.html','utf8'),{url:'https://club.example/clubhelper/',runScripts:'outside-only'});
  w.TextEncoder=TextEncoder; w.AbortSignal=AbortSignal;
  w.HTMLElement.prototype.scrollIntoView=()=>{};
  w.createImageBitmap=async()=>({width:20,height:20,close(){}});
  w.HTMLCanvasElement.prototype.getContext=()=>({fillRect(){},drawImage(){}});
  w.HTMLCanvasElement.prototype.toDataURL=()=> 'data:image/jpeg;base64,/9j/AAAA';
  let sent; let fail=true;
  w.fetch=async(_,init)=>{
    if(init.method==='GET') return Response.json({userId:'tester',allowedModels:['sonnet','haiku']});
    sent=JSON.parse(init.body);
    return fail ? Response.json({error:'Try again'},{status:502}) : Response.json({reply:'x'.repeat(80000),sources:[{url:'https://example.com',title:'Example'}]});
  };
  w.eval(fs.readFileSync('clubhelper/chat.js','utf8'));
  const el=id=>w.document.getElementById(id);
  const tick=()=>new Promise(resolve=>setTimeout(resolve,10));
  el('user-id').value='tester'; el('password').value='test-password'; el('access-form').dispatchEvent(new w.Event('submit',{cancelable:true})); await tick();
  assert.equal(el('conversation').hidden,false);
  assert.deepEqual(Array.from(el('chat-model').options, option => option.value), ['sonnet', 'haiku']);
  assert.equal(el('chat-model').value,'haiku');
  el('chat-model').value='sonnet';
  const paste=new w.Event('paste',{cancelable:true}); Object.defineProperty(paste,'clipboardData',{value:{files:[{type:'image/png',size:10}]}});
  el('message').dispatchEvent(paste); await tick();
  assert.equal(el('attachments').querySelectorAll('img').length,1);
  assert.equal(el('use-web').getAttribute('aria-pressed'), 'true');
  el('chat-form').dispatchEvent(new w.Event('submit',{cancelable:true})); await tick();
  assert.equal(sent.web,true); assert.equal(sent.messages[0].images.length,1);
  assert.equal(sent.model,'sonnet');
  assert.equal(el('attachments').querySelectorAll('img').length,1);
  el('use-web').click();
  fail=false; el('chat-form').dispatchEvent(new w.Event('submit',{cancelable:true})); await tick();
  assert.equal(sent.web, false);
  assert.equal(el('attachments').children.length,0); assert.equal(w.document.querySelectorAll('.sent-images img').length,1);
  assert.equal(w.document.querySelector('.sources a').href,'https://example.com/');
  el('message').value='Continue.'; el('chat-form').dispatchEvent(new w.Event('submit',{cancelable:true})); await tick();
  assert.equal(sent.messages.length,3); assert.equal(sent.messages[1].content.length,80000);
  el('message').value='And then?'; el('chat-form').dispatchEvent(new w.Event('submit',{cancelable:true})); await tick();
  assert.equal(sent.messages.length,5); assert.equal(sent.messages[2].content,'Continue.');
  el('new-chat').click(); assert.equal(el('messages').children.length,0);
  assert.equal(el('use-web').getAttribute('aria-pressed'), 'true');
  const batch = new w.Event('paste', { cancelable: true });
  Object.defineProperty(batch, 'clipboardData', { value: { files: Array(10).fill({ type: 'image/png', size: 10 }) } });
  el('message').dispatchEvent(batch); await tick();
  el('chat-form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  assert.equal(sent.messages[0].images.length, 10);
  el('lock-chat').click(); assert.equal(el('conversation').hidden,true);
  w.close();
});

test('uploads a PDF, copies the reply, and replaces a conversation branch only after a successful resend', async () => {
  const { window: w } = new JSDOM(fs.readFileSync('clubhelper/index.html', 'utf8'), {
    url: 'https://club.example/clubhelper/', runScripts: 'outside-only'
  });
  try {
    w.TextEncoder = TextEncoder;
    w.AbortSignal = AbortSignal;
    w.HTMLElement.prototype.scrollIntoView = () => {};
    const doc = w.document;
    const el = id => doc.getElementById(id);
    const tick = () => new Promise(resolve => setTimeout(resolve, 15));
    const submit = async form => {
      el(form).dispatchEvent(new w.Event('submit', { cancelable: true }));
      await tick();
    };
    let sent;
    w.ChatMarkdown = require('../clubhelper/markdown.js')(require('marked'), require('dompurify')(w), require('katex'));
    let copied;
    let fail = false;
    Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async text => { copied = text; } } });
    w.fetch = async (_, init) => {
      if (init.method === 'GET') return Response.json({ userId: 'tester', allowedModels: ['sonnet', 'haiku'] });
      sent = JSON.parse(init.body);
      return fail ? Response.json({ error: 'Try again' }, { status: 502 })
        : Response.json({ reply: '**Reply** to ' + sent.messages.at(-1).content });
    };
    w.eval(fs.readFileSync('clubhelper/chat.js', 'utf8'));
    el('user-id').value = 'tester';
    el('password').value = 'test-password';
    await submit('access-form');

    const pdfSource = '%PDF-1.7\n%%EOF';
    const pdf = new w.File([pdfSource], 'club-notes.pdf', { type: 'application/pdf' });
    Object.defineProperty(el('pdf-file'), 'files', { value: [pdf] });
    el('pdf-file').dispatchEvent(new w.Event('change'));
    await tick();
    assert.match(el('attachments').textContent, /club-notes\.pdf/);
    await submit('chat-form');
    assert.equal(sent.messages[0].pdf, Buffer.from(pdfSource).toString('base64'));
    assert.equal(sent.messages[0].content, 'Summarize this PDF.');
    assert.equal(doc.querySelector('.message .pdf-chip').textContent, 'club-notes.pdf');
    doc.querySelector('.assistant .message-action').click();
    await tick();
    assert.equal(copied, '**Reply** to Summarize this PDF.');

    el('message').value = 'A follow-up';
    await submit('chat-form');
    assert.equal(el('messages').children.length, 4);
    const save = doc.querySelector('.assistant .save-pdf');
    let prints = 0;
    w.print = () => { prints++; w.dispatchEvent(new w.Event('afterprint')); };
    save.click();
    const exported = el('pdf-export');
    assert.equal(el('pdf-preview').hidden, false);
    assert.equal(doc.querySelector('.app-shell').hidden, true);
    assert.equal(exported.querySelector('strong').textContent, 'Reply');
    assert.equal(exported.textContent.trim(), 'Reply to Summarize this PDF.');
    el('pdf-print').click();
    el('pdf-print').click();
    assert.equal(prints, 2);
    assert.equal(exported.textContent.trim(), 'Reply to Summarize this PDF.');
    w.print = () => { throw new Error('unsupported'); };
    el('pdf-print').click();
    assert.match(el('pdf-hint').textContent, /Print menu/);
    el('pdf-back').click();
    assert.equal(el('pdf-preview').hidden, true);
    assert.equal(exported.childElementCount, 0);
    assert.equal(doc.querySelector('.app-shell').hidden, false);
    assert.equal(doc.activeElement, save);
    el('message').value = 'Unsent draft';
    doc.querySelector('.edit-message').click();
    assert.equal(el('edit-banner').hidden, false);
    assert.equal(el('send-icon').hasAttribute('hidden'), true);
    assert.equal(el('message').value, '');
    assert.match(el('attachments').textContent, /club-notes\.pdf/);
    el('cancel-edit').click();
    assert.equal(el('message').value, 'Unsent draft');

    doc.querySelector('.edit-message').click();
    el('message').value = 'Extract the dates instead';
    fail = true;
    await submit('chat-form');
    assert.equal(el('messages').children.length, 4);
    assert.equal(el('message').value, 'Extract the dates instead');
    assert.equal(el('edit-banner').hidden, false);
    assert.match(el('attachments').textContent, /club-notes\.pdf/);
    fail = false;
    await submit('chat-form');
    assert.equal(sent.messages.length, 1);
    assert.equal(sent.messages[0].pdf, Buffer.from(pdfSource).toString('base64'));
    assert.equal(el('messages').children.length, 2);
    assert.equal(doc.querySelector('.user .message-body').textContent, 'Extract the dates instead');
    assert.equal(el('message').value, 'Unsent draft');
    assert.equal(el('edit-banner').hidden, true);
    assert.equal(el('send-icon').hasAttribute('hidden'), false);
  } finally {
    w.close();
  }
});

test('the PDF picker sends multiple private uploads and reuses them for follow-ups', async () => {
  const { window: w } = new JSDOM(fs.readFileSync('clubhelper/index.html', 'utf8'), {
    url: 'https://club.example/clubhelper/', runScripts: 'outside-only'
  });
  try {
    w.TextEncoder = TextEncoder;
    w.AbortSignal = AbortSignal;
    w.HTMLElement.prototype.scrollIntoView = () => {};
    const el = id => w.document.getElementById(id);
    const tick = () => new Promise(resolve => setTimeout(resolve, 15));
    const files = ['notes.pdf', 'outline.pdf'].map(name => new w.File(['%PDF-1.7\n%%EOF'], name, { type: 'application/pdf' }));
    const puts = [];
    const chats = [];
    w.fetch = async (url, init) => {
      if (init.method === 'GET') return Response.json({ userId: 'tester', largePDFUploads: true });
      if (init.method === 'PUT') {
        puts.push(init.body);
        assert.equal(init.headers.Authorization, undefined);
        assert.equal(init.headers['x-vercel-blob-access'], 'private');
        assert.equal(init.credentials, 'omit');
        return new Response(null, { status: 200 });
      }
      const body = JSON.parse(init.body);
      if (url.endsWith('?view=pdf-upload')) {
        assert.deepEqual(body.sizes, files.map(file => file.size));
        return Response.json({ uploads: body.sizes.map((size, i) => ({ path: `file-${i}`, size, url: `https://vercel.com/api/blob/?${i}` })) });
      }
      chats.push(body.messages);
      return Response.json({ reply: 'Summary' });
    };
    w.eval(fs.readFileSync('clubhelper/chat.js', 'utf8'));
    el('user-id').value = 'tester';
    el('password').value = 'test-password';
    el('access-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(el('pdf-file').multiple, true);
    assert.match(el('attach-pdf').title, /30 MB/);
    Object.defineProperty(el('pdf-file'), 'files', { value: files });
    el('pdf-file').dispatchEvent(new w.Event('change'));
    await tick();
    assert.deepEqual(Array.from(el('attachments').querySelectorAll('.pdf-chip'), chip => chip.textContent), files.map(file => file.name));
    el('chat-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(chats[0][0].content, 'Summarize these PDFs.');
    assert.deepEqual(chats[0][0].pdfs, files.map((file, i) => ({ path: `file-${i}`, size: file.size })));
    el('message').value = 'Compare them.';
    el('chat-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
    await tick();
    assert.deepEqual(chats[1][0].pdfs, chats[0][0].pdfs);
    assert.deepEqual(puts, files);
  } finally {
    w.close();
  }
});


test('personal sidebar reopens threads, continues them and clears on sign-out', async () => {
  const { window: w } = new JSDOM(fs.readFileSync('clubhelper/index.html', 'utf8'), {
    url: 'https://club.example/clubhelper/', runScripts: 'outside-only'
  });
  try {
    w.TextEncoder = TextEncoder;
    w.AbortSignal = AbortSignal;
    const el = id => w.document.getElementById(id);
    const tick = () => new Promise(resolve => setTimeout(resolve, 15));
    w.HTMLElement.prototype.scrollIntoView = () => {};
    let sent;
    w.fetch = async (url, init) => {
      if (url.includes('view=rename-thread')) {
        assert.deepEqual(JSON.parse(init.body), { threadId: 'a', title: 'Study plan' });
        return Response.json({ title: 'Study plan' });
      }
      if (url.includes('view=delete-all-chats')) {
        assert.deepEqual(JSON.parse(init.body), { confirm: true });
        return Response.json({ok: true});
      }
      if (url.includes('view=delete-thread')) {
        assert.equal(JSON.parse(init.body).threadId, 'a');
        return Response.json({ ok: true });
      }
      if (init.method === 'POST') {
        sent = JSON.parse(init.body);
        return Response.json({ reply: 'Third reply', turn: { threadId: 'a', turnId: 'c', parentId: 'b', timestamp: '2026-12-04T12:00:00Z' } });
      }
      if (!url.includes('?')) return Response.json({ userId: 'personal', chatHistoryAvailable: true, canDeleteAllChats: true, allowedModels: ['sonnet', 'haiku', 'opus'], defaultModel: 'sonnet' });
      assert.match(url, /view=history/);
      assert.doesNotMatch(url, /member=/);
      return Response.json({ entries: [
        { timestamp: '2026-12-03T12:00:00Z', threadId: 'a', turnId: 'b', parentId: 'a', message: 'Second', reply: 'Second reply' },
        { timestamp: '2026-12-02T12:00:00Z', turnId: 'old', message: 'Legacy question', reply: 'Legacy reply' },
        { timestamp: '2026-12-01T12:00:00Z', threadId: 'a', turnId: 'a', message: 'My question', reply: 'My answer' }
      ], next: null });
    };
    w.eval(fs.readFileSync('clubhelper/chat.js', 'utf8'));
    el('user-id').value = 'personal';
    el('password').value = 'fixture-password';
    el('access-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(el('message').hasAttribute('maxlength'), false);
    assert.equal(el('history-toggle').hidden, true);
    assert.equal(el('recent-chats').hidden, false);
    const list = el('thread-list');
    assert.deepEqual(Array.from(list.querySelectorAll('[data-thread]'), button => button.textContent), ['My question', 'Legacy question']);
    list.querySelector('.rename-thread').click();
    const edit = list.querySelector('input');
    edit.value = 'Discard';
    edit.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(list.firstChild.textContent, 'My question');
    list.querySelector('.rename-thread').click();
    const title = list.querySelector('input');
    title.value = 'Study plan';
    title.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    assert.equal(list.firstChild.textContent, 'Study plan');
    list.firstChild.click();
    assert.equal(el('messages').children.length, 4);
    el('message').value = 'Third';
    el('chat-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(sent.threadId, 'a');
    assert.equal(sent.parentId, 'b');
    assert.equal(list.firstChild.textContent, 'Study plan');
    assert.deepEqual(sent.messages.map(message => message.content), ['My question', 'My answer', 'Second', 'Second reply', 'Third']);
    el('new-chat').click();
    list.querySelector('[data-thread=old]').click();
    assert.equal(el('messages').children.length, 2);
    list.firstChild.click();
    assert.equal(el('messages').children.length, 6);
    assert.equal(el('chat-model').value, 'sonnet');
    w.confirm = () => false;
    list.querySelector('.delete-thread').click();
    assert.equal(el('messages').children.length, 6);
    w.confirm = () => true;
    list.querySelector('.delete-thread').click();
    await tick();
    assert.equal(el('messages').children.length, 0);
    assert.equal(list.textContent, 'Legacy question');
    list.firstChild.click();
    assert.equal(el('delete-all-chats').hidden, false);
    w.confirm = () => false;
    el('delete-all-chats').click();
    assert.equal(list.textContent, 'Legacy question');
    w.confirm = () => true;
    el('delete-all-chats').click();
    await tick();
    assert.equal(list.textContent, '');
    assert.equal(el('messages').children.length, 0);
    assert.equal(w.sessionStorage.getItem('club-thread'), null);
    el('lock-chat').click();
    assert.equal(list.textContent, '');
    assert.equal(el('recent-chats').hidden, true);
  } finally { w.close(); }
});

test('refresh restores the active personal conversation and sign-out clears the tab', async () => {
  const { window: w } = new JSDOM(fs.readFileSync('clubhelper/index.html', 'utf8'), {
    url: 'https://club.example/clubhelper/', runScripts: 'outside-only'
  });
  try {
    w.TextEncoder = TextEncoder;
    w.AbortSignal = AbortSignal;
    w.HTMLElement.prototype.scrollIntoView = () => {};
    w.sessionStorage.setItem('club-session', 'tab-id');
    w.sessionStorage.setItem('club-thread', 'previous');
    const el = id => w.document.getElementById(id);
    let loggedOut = false;
    w.fetch = async (url, init) => {
      assert.equal(init.headers.Authorization, 'Session tab-id');
      if (url.includes('logout')) loggedOut = true;
      if (url.includes('history')) return Response.json({ entries: [
        { turnId: 'previous', title: 'Saved title', timestamp: new Date().toISOString(), message: 'Earlier question', reply: 'Saved answer' }
      ], next: null });
      return Response.json({ userId: 'personal', chatHistoryAvailable: true });
    };
    w.eval(fs.readFileSync('clubhelper/chat.js', 'utf8'));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(el('access-panel').hidden, true);
    assert.match(el('messages').textContent, /Saved answer/);
    assert.equal(el('thread-list').firstChild.textContent, 'Saved title');
    el('lock-chat').click();
    assert.ok(loggedOut);
    assert.equal(w.sessionStorage.length, 0);
  } finally { w.close(); }
});

test('interactive quiz grades locally, resets, and exports a complete worksheet', async t => {
  const { window: w } = new JSDOM(fs.readFileSync('clubhelper/index.html', 'utf8'), {
    url: 'https://club.example/clubhelper/', runScripts: 'outside-only'
  });
  t.after(() => w.close());
  w.TextEncoder = TextEncoder;
  w.AbortSignal = AbortSignal;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.ChatMarkdown = require('../clubhelper/markdown.js')(require('marked'), require('dompurify')(w), require('katex'));
  const el = id => w.document.getElementById(id);
  const find = selector => w.document.querySelector(selector);
  const submit = async id => {
    el(id).dispatchEvent(new w.Event('submit', { cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  const quiz = { title: 'Arithmetic', questions: [
    { question: 'Two plus two?', choices: ['3', '4'], answer: 1, explanation: 'Two pairs make four.' },
    { question: 'One plus one?', choices: ['2', '3'], answer: 0, explanation: 'One pair makes two.' }
  ] };
  let requests = 0;
  w.fetch = async (_, init) => {
    if (init.method === 'GET') return Response.json({userId:'tester', allowedModels:['haiku']});
    requests++;
    return Response.json({reply:'```quiz\n' + JSON.stringify(quiz) + '\n```'});
  };
  w.eval(fs.readFileSync('clubhelper/quiz.js','utf8'));
  w.eval(fs.readFileSync('clubhelper/chat.js','utf8'));
  el('user-id').value = 'tester';
  el('password').value = 'test-password';
  await submit('access-form');
  el('message').value = 'arithmetic';
  el('make-quiz').click();
  assert.equal(el('message').value, 'Make an interactive quiz about arithmetic');
  await submit('chat-form');
  assert.equal(find('.quiz-feedback').textContent, '');
  find('.quiz-choice').click();
  assert.match(find('.quiz-feedback').textContent, /Correct answer: B.*Two pairs/);
  find('.quiz-choice.correct').click();
  const next = find('.quiz .primary-button');
  next.click();
  find('.quiz-choice').click();
  next.click();
  assert.match(find('.quiz-progress').textContent, /Final score · 1 \/ 2/);
  next.click();
  assert.match(find('.quiz-progress').textContent, /Question 1 of 2 · Score 0\/2/);
  find('.save-pdf').click();
  assert.match(el('pdf-export').textContent, /Two plus two.*One plus one.*Answer key.*One pair/s);
  assert.equal(el('pdf-export').querySelector('button'), null);
  assert.equal(requests, 1);
  quiz.questions[0].answer = 2;
  assert.equal(w.ClubQuiz.parse(JSON.stringify(quiz)), null);
  assert.equal(w.ClubQuiz.parse('```quiz\n{bad}\n```'), null);
});
