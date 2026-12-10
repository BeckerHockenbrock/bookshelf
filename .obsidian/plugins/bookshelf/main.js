'use strict';

/*
 * Bookshelf — a tiny add-on for this vault.
 *  - Add a book: live Open Library search with covers; pick one and it's on the shelf.
 *  - Book pages: a ```bookshelf``` block shows status buttons and clickable stars/heart.
 *  - Find on my shelf, Pick my next read.
 *  - Links: obsidian://bookshelf-add, obsidian://bookshelf-find, obsidian://bookshelf-pick
 */

const {
  Plugin, Modal, SuggestModal, FuzzySuggestModal, MarkdownRenderChild,
  Notice, TFile, normalizePath, requestUrl, setIcon,
} = require('obsidian');

const BOOKS = 'Books';
const TEMPLATE = 'Templates/Book.md';
const OL = 'https://openlibrary.org';
const STATUS_LABEL = { want: 'Want to read', reading: 'Reading', read: 'Read' };

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => window.moment().format('YYYY-MM-DD');
const fmtDate = (d) => (d ? window.moment(String(d), 'YYYY-MM-DD').format('MMM D, YYYY') : '');

function safeName(title) {
  const name = String(title || '')
    .replace(/[\\/:*?"<>|#^[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return name || 'Untitled';
}

function coverFor(fm, size = 'M') {
  if (!fm) return '';
  if (typeof fm.cover === 'string' && /^https?:\/\//.test(fm.cover)) {
    return fm.cover.replace(/-L\.jpg$/, `-${size}.jpg`);
  }
  const isbn = fm.isbn ? String(fm.isbn) : '';
  if (/^\d{9,13}[\dX]?$/i.test(isbn)) return `https://covers.openlibrary.org/b/isbn/${isbn}-${size}.jpg`;
  return '';
}

/* Ask Open Library for JSON. Obsidian's requestUrl first, then the browser's fetch
 * (Open Library allows it), each with a time limit. Returns { json } or { problem }. */
async function fetchJson(url, ms = 12000) {
  const errors = [];
  const timeout = (ms) => wait(ms).then(() => { throw new Error('timed out'); });

  try {
    const res = await Promise.race([requestUrl({ url, throw: false }), timeout(ms)]);
    if (res.status === 200) return { json: res.json };
    errors.push(`status ${res.status}`);
  } catch (e) {
    errors.push(`requestUrl: ${e && e.message ? e.message : e}`);
  }

  try {
    const res = await Promise.race([fetch(url), timeout(ms)]);
    if (res.ok) return { json: await res.json() };
    errors.push(`fetch status ${res.status}`);
  } catch (e) {
    errors.push(`fetch: ${e && e.message ? e.message : e}`);
  }

  console.error('Bookshelf: search failed', url, errors);
  return { problem: errors.join('; ') };
}

/* Backup source: Apple Books search. Fast and always reachable from an iPhone.
 * Results are reshaped to look like Open Library's. */
async function searchApple(q) {
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=ebook&entity=ebook&limit=12`;
  const { json, problem } = await fetchJson(url, 10000);
  if (!json) return { problem };
  const docs = (json.results || []).filter((r) => r.trackName).map((r) => {
    const art = r.artworkUrl100 || '';
    const isbn = (art.match(/\/(97[89]\d{10})\./) || [])[1];
    return {
      title: r.trackName.replace(/\s*\((Enhanced|Illustrated|Unabridged)?\s*Edition\)\s*$/i, ''),
      author_name: r.artistName ? [r.artistName] : [],
      first_publish_year: r.releaseDate ? Number(r.releaseDate.slice(0, 4)) : undefined,
      isbn: isbn ? [isbn] : [],
      cover_thumb: art ? art.replace(/\/\d+x\d+bb\./, '/200x300bb.') : '',
      cover_large: art ? art.replace(/\/\d+x\d+bb\./, '/600x900bb.') : '',
    };
  });
  return { docs };
}

function thumb(parent, src) {
  const box = parent.createDiv('bookshelf-thumb');
  if (src) box.createEl('img', { attr: { src, loading: 'lazy', alt: '' } });
  return box;
}

/* ---------------- Stars + heart ---------------- */

function renderRater(parent, plugin, file, opts = {}) {
  const fm = plugin.fm(file);
  let rating = Number(fm.rating) || 0;
  let liked = fm.liked === true;

  const row = parent.createDiv('bookshelf-rater' + (opts.large ? ' is-large' : ''));
  const stars = row.createDiv('bookshelf-stars');
  const starEls = [];

  const paint = (value) => {
    starEls.forEach((s, i) => {
      const n = i + 1;
      s.toggleClass('is-full', value >= n);
      s.toggleClass('is-half', value >= n - 0.5 && value < n);
    });
  };

  for (let i = 1; i <= 5; i++) {
    const s = stars.createSpan({ cls: 'bookshelf-star', text: '★' });
    starEls.push(s);
    for (const half of [i - 0.5, i]) {
      const hit = s.createSpan({ cls: 'bookshelf-star-hit ' + (half % 1 ? 'is-left' : 'is-right') });
      hit.addEventListener('mouseenter', () => paint(half));
      hit.addEventListener('mousedown', (e) => e.stopPropagation());
      hit.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        rating = rating === half ? 0 : half; // click the same value again to clear
        paint(rating);
        await plugin.setProps(file, { rating: rating || null });
      });
    }
  }
  stars.addEventListener('mouseleave', () => paint(rating));
  paint(rating);

  const heart = row.createSpan({ cls: 'bookshelf-heart', text: '♥', attr: { 'aria-label': 'Like' } });
  heart.toggleClass('is-on', liked);
  heart.addEventListener('mousedown', (e) => e.stopPropagation());
  heart.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    liked = !liked;
    heart.toggleClass('is-on', liked);
    await plugin.setProps(file, { liked });
  });
  return row;
}

/* ---------------- Add a book (Open Library search) ---------------- */

class AddBookModal extends SuggestModal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.seq = 0;
    this.last = [];
    this.cache = new Map();
    this.limit = 13;
    this.emptyStateText = 'Type a title or author…';
    this.modalEl.addClass('bookshelf-modal');
    this.setPlaceholder('Search for a book…');
    this.setInstructions([
      { command: '↑↓', purpose: 'move' },
      { command: '↵', purpose: 'add to shelf' },
      { command: 'esc', purpose: 'close' },
    ]);
  }

  onOpen() {
    super.onOpen();
    // iOS predictive text can hold the word "in progress"; search again once it settles.
    this.inputEl.addEventListener('compositionend', () => this.onInput());
  }

  showMessage(text) {
    try {
      this.chooser.setSuggestions(null);
      this.chooser.addMessage(text);
    } catch (e) { /* internal API changed; the empty-state text still covers it */ }
  }

  async getSuggestions(query) {
    const q = query.trim();
    if (q.length < 2) {
      this.last = [];
      this.emptyStateText = 'Type a title or author…';
      return [];
    }
    const manual = { manual: true, title: q };
    const key = q.toLowerCase();
    if (this.cache.has(key)) {
      this.seq++;
      this.last = [...this.cache.get(key), manual];
      return this.last;
    }

    const id = ++this.seq;
    this.emptyStateText = 'Searching…';
    if (!this.last.length) this.showMessage('Searching…');
    await wait(300); // wait for typing to pause
    if (id !== this.seq) return this.last;

    // Ask Apple Books at the same time, in case Open Library can't be reached.
    const apple = searchApple(q);
    const url = `${OL}/search.json?q=${encodeURIComponent(q)}&limit=12` +
      '&fields=key,title,author_name,first_publish_year,cover_i,isbn';
    const ol = await fetchJson(url, 5000);
    if (id !== this.seq) return this.last;

    let docs = null;
    if (ol.json) {
      docs = (ol.json.docs || []).filter((d) => d.title);
      docs.sort((a, b) => (b.cover_i ? 1 : 0) - (a.cover_i ? 1 : 0)); // real books (with covers) first
    } else {
      const backup = await apple;
      if (id !== this.seq) return this.last;
      if (backup.docs) docs = backup.docs;
      else if (!this.warned) {
        this.warned = true; // one notice per search box, not one per keystroke
        new Notice(`Couldn't search for books (Open Library: ${ol.problem}; Apple Books: ${backup.problem}). You can still add the book by hand.`, 10000);
      }
    }
    if (docs) this.cache.set(key, docs);
    docs = docs || [];
    this.last = [...docs, manual];
    return this.last;
  }

  renderSuggestion(b, el) {
    el.addClass('bookshelf-result');
    if (b.manual) {
      el.addClass('is-manual');
      const box = el.createDiv('bookshelf-thumb is-blank');
      setIcon(box, 'pencil');
      const t = el.createDiv('bookshelf-result-text');
      t.createDiv({ cls: 'bookshelf-result-title', text: `Add “${b.title}” by hand` });
      t.createDiv({ cls: 'bookshelf-result-meta', text: 'A blank book you fill in yourself' });
      return;
    }
    thumb(el, b.cover_thumb || (b.cover_i ? `https://covers.openlibrary.org/b/id/${b.cover_i}-M.jpg` : ''));
    const t = el.createDiv('bookshelf-result-text');
    t.createDiv({ cls: 'bookshelf-result-title', text: b.title });
    const meta = [(b.author_name || []).slice(0, 2).join(', '), b.first_publish_year].filter(Boolean).join(' · ');
    t.createDiv({ cls: 'bookshelf-result-meta', text: meta });
    if (this.plugin.bookFile(b.title)) t.createDiv({ cls: 'bookshelf-badge', text: 'On your shelf' });
  }

  onChooseSuggestion(b) {
    this.plugin.createBook(b);
  }
}

/* ---------------- Find on my shelf ---------------- */

class FindBookModal extends FuzzySuggestModal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.modalEl.addClass('bookshelf-modal');
    this.setPlaceholder('Find a book on your shelf…');
    this.emptyStateText = 'No books match';
  }
  getItems() {
    return this.plugin.books().sort((a, b) => b.stat.mtime - a.stat.mtime);
  }
  getItemText(f) {
    const fm = this.plugin.fm(f);
    return `${f.basename} ${fm.author || ''}`;
  }
  renderSuggestion(match, el) {
    const f = match.item;
    const fm = this.plugin.fm(f);
    el.addClass('bookshelf-result');
    thumb(el, coverFor(fm));
    const t = el.createDiv('bookshelf-result-text');
    t.createDiv({ cls: 'bookshelf-result-title', text: f.basename });
    const stars = Number(fm.rating) ? '★'.repeat(Math.floor(fm.rating)) + (fm.rating % 1 ? '½' : '') : '';
    const meta = [fm.author, STATUS_LABEL[fm.status] || fm.status, stars].filter(Boolean).join(' · ');
    t.createDiv({ cls: 'bookshelf-result-meta', text: meta });
  }
  onChooseItem(f) {
    this.plugin.open(f);
  }
}

/* ---------------- Rating prompt after finishing ---------------- */

class RatingModal extends Modal {
  constructor(app, plugin, file) {
    super(app);
    this.plugin = plugin;
    this.file = file;
  }
  onOpen() {
    this.modalEl.addClass('bookshelf-rating-modal');
    const { contentEl } = this;
    const cover = coverFor(this.plugin.fm(this.file), 'L');
    if (cover) contentEl.createEl('img', { cls: 'bookshelf-rating-cover', attr: { src: cover, alt: '' } });
    contentEl.createEl('h3', { text: `Finished ${this.file.basename}` });
    contentEl.createDiv({ cls: 'bookshelf-rating-sub', text: 'How was it? Tap the stars (tap again to clear).' });
    renderRater(contentEl, this.plugin, this.file, { large: true });
    const done = contentEl.createEl('button', { cls: 'mod-cta bookshelf-done', text: 'Done' });
    done.addEventListener('click', () => this.close());
  }
  onClose() {
    this.contentEl.empty();
  }
}

/* ---------------- ```bookshelf``` block on each book page ---------------- */

class BookActions extends MarkdownRenderChild {
  constructor(el, plugin, path) {
    super(el);
    this.plugin = plugin;
    this.path = path;
  }
  onload() {
    this.render();
    this.registerEvent(this.plugin.app.metadataCache.on('changed', (f) => {
      if (f.path === this.path) this.render();
    }));
  }
  button(parent, text, cls, fn) {
    const b = parent.createEl('button', { text, cls: 'bookshelf-btn ' + (cls || '') });
    b.addEventListener('mousedown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    });
    return b;
  }
  render() {
    const el = this.containerEl;
    el.empty();
    el.addClass('bookshelf-actions');
    const file = this.plugin.app.vault.getAbstractFileByPath(this.path);
    if (!(file instanceof TFile)) return;
    const fm = this.plugin.fm(file);
    const status = fm.status || 'want';

    const head = el.createDiv('bookshelf-actions-head');
    head.createSpan({ cls: `bookshelf-chip is-${status}`, text: STATUS_LABEL[status] || status });
    const when = status === 'read' && fm.finished ? `Finished ${fmtDate(fm.finished)}`
      : status === 'reading' && fm.started ? `Started ${fmtDate(fm.started)}` : '';
    if (when) head.createSpan({ cls: 'bookshelf-when', text: when });

    if (status === 'read') {
      renderRater(el, this.plugin, file);
    }

    const row = el.createDiv('bookshelf-actions-row');
    if (status === 'want') {
      this.button(row, 'Start reading', 'mod-primary', () => this.plugin.startReading(file));
      this.button(row, 'Already read it', '', () => this.plugin.finish(file));
    } else if (status === 'reading') {
      this.button(row, 'Finished', 'mod-primary', () => this.plugin.finish(file));
      this.button(row, 'Back to want to read', 'mod-quiet', () => this.plugin.setProps(file, { status: 'want' }));
    } else if (status === 'read') {
      this.button(row, 'Mark as unread', 'mod-quiet', () => this.plugin.setProps(file, { status: 'want' }));
    }
  }
}

/* ---------------- Plugin ---------------- */

module.exports = class BookshelfPlugin extends Plugin {
  async onload() {
    this.registerMarkdownCodeBlockProcessor('bookshelf', (src, el, ctx) => {
      ctx.addChild(new BookActions(el, this, ctx.sourcePath));
    });

    this.addRibbonIcon('book-plus', 'Add a book', () => this.openAdd());

    this.addCommand({ id: 'add-book', name: 'Add a book', icon: 'book-plus', callback: () => this.openAdd() });
    this.addCommand({ id: 'find-book', name: 'Find a book on my shelf', icon: 'search', callback: () => this.openFind() });
    this.addCommand({ id: 'pick-next', name: 'Pick my next read', icon: 'dices', callback: () => this.pickNext() });
    this.bookCommand('start-reading', 'Start reading this book', (f) => this.startReading(f));
    this.bookCommand('finish-reading', 'Finished this book', (f) => this.finish(f));
    this.bookCommand('want-to-read', 'Move this book to Want to read', (f) => this.setProps(f, { status: 'want' }));

    this.registerObsidianProtocolHandler('bookshelf-add', () => this.openAdd());
    this.registerObsidianProtocolHandler('bookshelf-find', () => this.openFind());
    this.registerObsidianProtocolHandler('bookshelf-pick', () => this.pickNext());
  }

  bookCommand(id, name, fn) {
    this.addCommand({
      id,
      name,
      checkCallback: (checking) => {
        const f = this.activeBook();
        if (!f) return false;
        if (!checking) fn(f);
        return true;
      },
    });
  }

  /* helpers */
  fm(file) {
    return (file && this.app.metadataCache.getFileCache(file)?.frontmatter) || {};
  }
  books() {
    return this.app.vault.getMarkdownFiles().filter((f) => f.path.startsWith(BOOKS + '/'));
  }
  activeBook() {
    const f = this.app.workspace.getActiveFile();
    return f && f.extension === 'md' && f.path.startsWith(BOOKS + '/') ? f : null;
  }
  bookFile(title) {
    const f = this.app.vault.getAbstractFileByPath(normalizePath(`${BOOKS}/${safeName(title)}.md`));
    return f instanceof TFile ? f : null;
  }
  async open(file) {
    await this.app.workspace.getLeaf(false).openFile(file);
  }
  async setProps(file, props) {
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      for (const [k, v] of Object.entries(props)) fm[k] = v;
    });
  }

  /* actions */
  openAdd() {
    new AddBookModal(this.app, this).open();
  }
  openFind() {
    new FindBookModal(this.app, this).open();
  }
  pickNext() {
    const want = this.books().filter((f) => (this.fm(f).status || 'want') === 'want');
    if (!want.length) {
      new Notice('Nothing on Want to Read yet. Add a book first!');
      return;
    }
    const f = want[Math.floor(Math.random() * want.length)];
    new Notice(`Next up: ${f.basename}`);
    this.open(f);
  }

  async createBook(b) {
    const existing = this.bookFile(b.title);
    if (existing) {
      new Notice(`${existing.basename} is already on your shelf`);
      return this.open(existing);
    }
    if (!this.app.vault.getAbstractFileByPath(BOOKS)) await this.app.vault.createFolder(BOOKS);

    let content = '---\nstatus: want\ncssclasses:\n  - book\n---\n![[Bookshelf.base#Cover]]\n\n```bookshelf\n```\n';
    const tpl = this.app.vault.getAbstractFileByPath(TEMPLATE);
    if (tpl instanceof TFile) content = await this.app.vault.read(tpl);

    const file = await this.app.vault.create(normalizePath(`${BOOKS}/${safeName(b.title)}.md`), content);
    if (!b.manual) {
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        fm.status = fm.status || 'want';
        fm.author = (b.author_name || []).join(', ');
        const isbn13 = (b.isbn || []).find((i) => i.length === 13);
        if (isbn13) fm.isbn = isbn13;
        if (b.cover_large) fm.cover = b.cover_large;
        else if (b.cover_i) fm.cover = `https://covers.openlibrary.org/b/id/${b.cover_i}-L.jpg`;
      });
      new Notice(`Added ${file.basename} to Want to Read`);
    }
    await this.open(file);
  }

  async startReading(file) {
    const fm = this.fm(file);
    await this.setProps(file, { status: 'reading', started: fm.started || today() });
    new Notice(`Enjoy ${file.basename}!`);
  }

  async finish(file) {
    await this.setProps(file, { status: 'read', finished: today() });
    new RatingModal(this.app, this, file).open();
  }
};
