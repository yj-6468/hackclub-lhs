(() => {
  const nonempty = value => typeof value === 'string' && value.trim().length > 0;
  const letter = i => 'ABCDEF'[i];

  function parse(content) {
    const block = /(?:^|\n)```(?:quiz|json)\s*\n([\s\S]*?)\n```/.exec(content);
    let quiz;
    try {
      quiz = JSON.parse(block ? block[1] : content);
    } catch { return null; }
    if (!nonempty(quiz?.title) || !Array.isArray(quiz.questions) ||
        !quiz.questions.length || quiz.questions.length > 30) return null;
    for (const q of quiz.questions) {
      if (!nonempty(q?.question) || !nonempty(q.explanation) ||
          !Array.isArray(q.choices) || q.choices.length < 2 || q.choices.length > 6 ||
          !q.choices.every(nonempty) || new Set(q.choices).size !== q.choices.length ||
          !Number.isInteger(q.answer) || q.answer < 0 || q.answer >= q.choices.length) return null;
    }
    return quiz;
  }

  function worksheet({ title, questions }) {
    return ['# ' + title, ...questions.map((q, i) =>
      '**' + (i + 1) + '.** ' + q.question + '\n\n' +
      q.choices.map((choice, j) => letter(j) + '. ' + choice).join('\n')),
      '## Answer key', ...questions.map((q, i) =>
        '**' + (i + 1) + '. ' + letter(q.answer) + '** — ' + q.explanation)
    ].join('\n\n');
  }

  function node(tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function render(container, { title, questions }) {
    let index = 0;
    let score = 0;
    container.classList.add('quiz');
    const heading = node('h4', 'quiz-title', title);
    const progress = node('div', 'quiz-progress');
    progress.tabIndex = -1;
    const body = node('div', 'quiz-body');
    const feedback = node('div', 'quiz-feedback');
    feedback.setAttribute('role', 'status');
    const next = node('button', 'primary-button');
    next.type = 'button';
    container.append(heading, progress, body, feedback, next);

    function updateProgress() {
      progress.textContent = 'Question ' + (index + 1) + ' of ' + questions.length + ' · Score ' + score + '/' + questions.length;
    }

    function show() {
      body.replaceChildren();
      feedback.replaceChildren();
      if (index === questions.length) {
        progress.textContent = 'Final score · ' + score + ' / ' + questions.length;
        next.textContent = 'Try again';
        next.hidden = false;
        return;
      }
      const q = questions[index];
      updateProgress();
      const prompt = node('div', 'quiz-prompt', q.question);
      window.ChatMarkdown?.render(prompt, q.question);
      body.append(prompt);
      next.hidden = true;
      next.textContent = index === questions.length - 1 ? 'See score' : 'Next question';
      const options = q.choices.map((choice, i) => {
        const button = node('button', 'quiz-choice', letter(i) + '. ' + choice);
        button.type = 'button';
        button.addEventListener('click', () => {
          if (button.disabled) return;
          for (const option of options) option.disabled = true;
          options[q.answer].classList.add('correct');
          if (i === q.answer) score++;
          else button.classList.add('incorrect');
          const result = i === q.answer ? 'Correct!' : 'Correct answer: ' + letter(q.answer);
          const explanation = node('div', 'quiz-explanation', q.explanation);
          window.ChatMarkdown?.render(explanation, q.explanation);
          feedback.append(node('strong', '', result), explanation);
          updateProgress();
          next.hidden = false;
          next.focus();
        });
        return button;
      });
      body.append(...options);
    }

    next.addEventListener('click', () => {
      if (index === questions.length) { index = 0; score = 0; }
      else index++;
      show();
      progress.focus();
    });
    show();
  }

  window.ClubQuiz = { parse, worksheet, render };
})();
