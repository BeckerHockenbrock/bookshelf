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
    if (/mzstatic\.com/.test(fm.cover)) {
      const px = { S: '/60x90bb.', M: '/200x300bb.', L: '/600x900bb.' }[size] || '/600x900bb.';
      return fm.cover.replace(/\/\d+x\d+bb\./, px);
    }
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

/* ---------------- Look: made-up covers, cover colours, spines ---------------- */

function hashStr(str) {
  let h = 2166136261;
  for (const c of String(str)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/* [background, ink, accent] for books with no cover */
const PALETTES = [
  ['#2f4a3f', '#efe6d0', '#d9a441'], ['#7a2e2a', '#f3e7d3', '#e8c27a'], ['#23324d', '#ece4d8', '#c9a45c'],
  ['#d8c9a8', '#2b2420', '#8a3b2e'], ['#4b3a5a', '#efe3ea', '#e0b36a'], ['#b5643c', '#fbf0e0', '#2b2420'],
  ['#1f1c1a', '#e9dfcf', '#d9a441'], ['#5d6b4a', '#f4ecd8', '#e7d39a'], ['#e6ddd0', '#1e2a3a', '#b33a3a'],
  ['#3e5e6e', '#f1ebe0', '#f0c987'],
];
const paletteFor = (title) => PALETTES[hashStr(title) % PALETTES.length];

/* A simple typeset cover: title and author on a colour picked from the title. */
function madeCover(box, title, author) {
  const h = hashStr(title);
  const [bg, ink, accent] = paletteFor(title);
  box.empty();
  box.addClass('is-made', `is-made-${(h >> 5) % 3}`);
  box.style.setProperty('--made-bg', bg);
  box.style.setProperty('--made-ink', ink);
  box.style.setProperty('--made-accent', accent);
  const longest = Math.max(...String(title).split(/\s+/).map((w) => w.length));
  box.style.setProperty('--made-fit', String(Math.min(1, 8 / Math.max(1, longest))));
  const inner = box.createDiv('bookshelf-made');
  inner.createDiv('bookshelf-made-rule');
  inner.createDiv({ cls: 'bookshelf-made-title', text: title });
  inner.createDiv('bookshelf-made-rule');
  if (author) inner.createDiv({ cls: 'bookshelf-made-author', text: String(author).split(',')[0] });
}

/* A cover (real or made-up) that opens the book when tapped. */
function drawCover(parent, plugin, b, size, cls = 'bookshelf-home-cover') {
  const box = parent.createDiv(cls);
  const src = coverFor(b.fm, size);
  if (src) {
    const img = box.createEl('img', { attr: { src, alt: '', loading: 'lazy' } });
    img.addEventListener('error', () => madeCover(box, b.file.basename, b.fm.author));
  } else madeCover(box, b.file.basename, b.fm.author);
  box.addEventListener('click', () => plugin.open(b.file));
  return box;
}

const toHex = (r, g, b) => '#' + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
function luminance(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}

/* The cover's main colour, favouring rich colours over greys. */
async function coverColour(url) {
  const res = await Promise.race([requestUrl({ url, throw: false }), wait(8000).then(() => null)]);
  if (!res || res.status >= 400 || !res.arrayBuffer || res.arrayBuffer.byteLength < 300) return null;
  const bmp = await createImageBitmap(new Blob([res.arrayBuffer]));
  const W = 20, H = 30;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, 0, 0, W, H);
  const px = ctx.getImageData(0, 0, W, H).data;
  let r = 0, g = 0, b = 0, total = 0;
  for (let i = 0; i < px.length; i += 4) {
    const R = px[i], G = px[i + 1], B = px[i + 2];
    const max = Math.max(R, G, B), min = Math.min(R, G, B);
    const sat = (max - min) / 255;
    const lum = (max + min) / 510;
    const w = 0.04 + sat * sat * Math.max(0, 1 - Math.abs(lum - 0.5) * 1.6);
    r += R * w; g += G * w; b += B * w; total += w;
  }
  return total ? toHex(r / total, g / total, b / total) : null;
}

/* A book drawn as a spine, sized by page count. */
function drawSpine(parent, plugin, b) {
  const title = b.file.basename;
  const h = hashStr(title);
  const pages = Number(b.fm.pages) || 280;
  const s = parent.createDiv({ cls: `bookshelf-spine is-band-${h % 4}`, attr: { 'aria-label': title, 'data-tooltip-position': 'top' } });
  s.style.width = `${Math.round(Math.max(26, Math.min(54, 16 + pages / 16)))}px`;
  s.style.height = `${150 + (h % 46)}px`;
  const paint = (col) => {
    if (!col) return;
    s.style.setProperty('--spine', col);
    s.toggleClass('is-light', luminance(col) > 0.6);
  };
  const now = plugin.colourNow(b.fm, title);
  if (now) paint(now); else plugin.colourFor(b.fm, title).then(paint);
  s.createSpan({ cls: 'bookshelf-spine-title', text: title });
  if (b.fm.author) s.createSpan({ cls: 'bookshelf-spine-author', text: String(b.fm.author).split(',')[0].split(' ').pop() });
  s.addEventListener('click', () => plugin.open(b.file));
  return s;
}

/* ---------------- Stars + heart ---------------- */

function renderRater(parent, plugin, file, opts = {}) {
  const fm = opts.state || plugin.fm(file);
  const save = (props) => (opts.state ? Object.assign(opts.state, props) : plugin.setProps(file, props));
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
        await save({ rating: rating || null });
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
    await save({ liked });
  });
  return row;
}

/* ---------------- Add a book (Open Library search) ---------------- */

class AddBookModal extends SuggestModal {
  constructor(app, plugin, coverFor = null, mode = 'add') {
    super(app);
    this.plugin = plugin;
    this.mode = mode; // 'add' = want to read; 'read' = log a book already read
    this.coverFor = coverFor; // a book file: pick a result to use its cover and details
    this.seq = 0;
    this.last = [];
    this.cache = new Map();
    this.limit = 13;
    this.emptyStateText = 'Type a title or author…';
    this.modalEl.addClass('bookshelf-modal');
    this.setPlaceholder(coverFor ? 'Search for this book’s cover…' : mode === 'read' ? 'Which book did you read?' : 'Search for a book…');
    this.setInstructions([
      { command: '↑↓', purpose: 'move' },
      { command: '↵', purpose: coverFor ? 'use this cover' : mode === 'read' ? 'log it' : 'add to Want to Read' },
      { command: 'esc', purpose: 'close' },
    ]);
  }

  onOpen() {
    super.onOpen();
    // iOS predictive text can hold the word "in progress"; search again once it settles.
    this.inputEl.addEventListener('compositionend', () => this.onInput());
    if (this.coverFor) {
      const fm = this.plugin.fm(this.coverFor);
      this.inputEl.value = [this.coverFor.basename, fm.author].filter(Boolean).join(' ');
      this.onInput();
    }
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
      '&fields=key,title,author_name,first_publish_year,cover_i,isbn,number_of_pages_median';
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
    this.last = this.coverFor ? docs : [...docs, manual];
    return this.last;
  }

  renderSuggestion(b, el) {
    el.addClass('bookshelf-result');
    if (b.manual) {
      el.addClass('is-manual');
      const box = el.createDiv('bookshelf-thumb is-blank');
      setIcon(box, 'pencil');
      const t = el.createDiv('bookshelf-result-text');
      t.createDiv({ cls: 'bookshelf-result-title', text: this.mode === 'read' ? `Log “${b.title}” by hand` : `Add “${b.title}” by hand` });
      t.createDiv({ cls: 'bookshelf-result-meta', text: 'A blank book you fill in yourself' });
      return;
    }
    thumb(el, b.cover_thumb || (b.cover_i ? `https://covers.openlibrary.org/b/id/${b.cover_i}-M.jpg` : ''));
    const t = el.createDiv('bookshelf-result-text');
    t.createDiv({ cls: 'bookshelf-result-title', text: b.title });
    const meta = [(b.author_name || []).slice(0, 2).join(', '), b.first_publish_year].filter(Boolean).join(' · ');
    t.createDiv({ cls: 'bookshelf-result-meta', text: meta });
    if (!this.coverFor && this.plugin.bookFile(b.title)) t.createDiv({ cls: 'bookshelf-badge', text: 'On your shelf' });
    if (!this.coverFor && this.mode === 'add') {
      const readIt = el.createEl('button', { cls: 'bookshelf-readit', text: 'Read it' });
      readIt.setAttr('aria-label', 'I’ve already read this');
      for (const t of ['mousedown', 'pointerdown', 'touchstart']) readIt.addEventListener(t, (e) => e.stopPropagation());
      readIt.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.close();
        new LogReadModal(this.app, this.plugin, b).open();
      });
    }
  }

  onChooseSuggestion(b) {
    if (this.coverFor) this.plugin.applyDetails(this.coverFor, b, true);
    else if (this.mode === 'read') new LogReadModal(this.app, this.plugin, b).open();
    else this.plugin.createBook(b);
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

/* ---------------- Log a book you've already read ---------------- */

class LogReadModal extends Modal {
  constructor(app, plugin, book) {
    super(app);
    this.plugin = plugin;
    this.book = book;
    this.state = { rating: 0, liked: false };
  }
  onOpen() {
    this.modalEl.addClass('bookshelf-rating-modal', 'bookshelf-log-modal');
    const { contentEl } = this;
    const b = this.book;
    const existing = this.plugin.bookFile(b.title);
    if (existing) {
      const fm = this.plugin.fm(existing);
      this.state.rating = Number(fm.rating) || 0;
      this.state.liked = fm.liked === true;
    }

    const src = b.cover_large || (b.cover_i ? `https://covers.openlibrary.org/b/id/${b.cover_i}-M.jpg` : '')
      || (existing ? coverFor(this.plugin.fm(existing), 'M') : '');
    if (src) contentEl.createEl('img', { cls: 'bookshelf-rating-cover', attr: { src, alt: '' } });
    contentEl.createEl('h3', { text: b.title });
    const author = (b.author_name || []).slice(0, 2).join(', ');
    if (author) contentEl.createDiv({ cls: 'bookshelf-log-author', text: author });

    contentEl.createDiv({ cls: 'bookshelf-rating-sub', text: 'How was it?' });
    renderRater(contentEl, this.plugin, null, { large: true, state: this.state });

    const when = contentEl.createDiv('bookshelf-log-when');
    when.createSpan({ cls: 'bookshelf-date-label', text: 'Finished' });
    const month = when.createEl('input', { type: 'month', cls: 'bookshelf-log-month' });
    month.value = window.moment().format('YYYY-MM');
    month.max = window.moment().format('YYYY-MM');
    const forget = when.createEl('button', { cls: 'bookshelf-btn mod-link', text: 'Don’t remember' });
    forget.addEventListener('click', (e) => {
      e.preventDefault();
      const off = !month.disabled;
      month.disabled = off;
      when.toggleClass('is-unknown', off);
      forget.setText(off ? 'Pick a month' : 'Don’t remember');
    });

    const row = contentEl.createDiv('bookshelf-log-actions');
    const save = async (another) => {
      let finished = null;
      if (!month.disabled && month.value) {
        // this month → today; an earlier month → its first day
        finished = month.value === window.moment().format('YYYY-MM') ? today() : `${month.value}-01`;
      }
      this.close();
      await this.plugin.createBook(b, {
        status: 'read',
        finished,
        rating: this.state.rating || null,
        liked: this.state.liked,
        quiet: another,
      });
      if (another) this.plugin.openLog();
    };
    row.createEl('button', { cls: 'mod-cta bookshelf-done', text: existing ? 'Save' : 'Add to shelf' })
      .addEventListener('click', () => save(false));
    row.createEl('button', { cls: 'bookshelf-btn', text: existing ? 'Save & log another' : 'Add & log another' })
      .addEventListener('click', () => save(true));
  }
  onClose() {
    this.contentEl.empty();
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

/* ---------------- ```bookshelf``` block: the book's header ---------------- */

const stop = (e) => e.stopPropagation();
function guard(el) {
  // Keep clicks and typing inside the block from moving the editor's cursor.
  for (const t of ['mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'keypress', 'touchstart', 'pointerdown']) {
    el.addEventListener(t, stop);
  }
}

class BookCard extends MarkdownRenderChild {
  constructor(el, plugin, path) {
    super(el);
    this.plugin = plugin;
    this.path = path;
  }
  onload() {
    guard(this.containerEl);
    this.render();
    this.registerEvent(this.plugin.app.metadataCache.on('changed', (f) => {
      if (f.path === this.path && !this.containerEl.contains(document.activeElement)) this.render();
    }));
  }
  get file() {
    const f = this.plugin.app.vault.getAbstractFileByPath(this.path);
    return f instanceof TFile ? f : null;
  }
  button(parent, text, cls, fn) {
    const b = parent.createEl('button', { text, cls: 'bookshelf-btn ' + (cls || '') });
    b.addEventListener('click', (e) => {
      e.preventDefault();
      fn();
    });
    return b;
  }
  dateField(parent, label, key, value) {
    const wrap = parent.createEl('label', { cls: 'bookshelf-date' + (value ? '' : ' is-empty') });
    wrap.createSpan({ cls: 'bookshelf-date-label', text: label });
    const shown = wrap.createSpan({ cls: 'bookshelf-date-value', text: value ? fmtDate(value) : 'Add date' });
    const input = wrap.createEl('input', { type: 'date' });
    input.value = value ? String(value).slice(0, 10) : '';
    input.addEventListener('change', async () => {
      shown.setText(input.value ? fmtDate(input.value) : 'Add date');
      await this.plugin.setProps(this.file, { [key]: input.value || null });
      input.blur();
    });
    return wrap;
  }
  numberField(parent, key, value, placeholder) {
    const input = parent.createEl('input', { type: 'number', cls: 'bookshelf-num', attr: { inputmode: 'numeric', min: '0', placeholder } });
    if (value) input.value = String(value);
    const save = async () => {
      const n = parseInt(input.value, 10);
      await this.plugin.setProps(this.file, { [key]: Number.isFinite(n) && n > 0 ? n : null });
    };
    input.addEventListener('change', save);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
    return input;
  }

  render() {
    const el = this.containerEl;
    const file = this.file;
    el.empty();
    el.addClass('bookshelf-card');
    if (!file) return;
    const fm = this.plugin.fm(file);
    const status = fm.status || 'want';

    /* cover, and a soft glow in its colour */
    const coverBox = el.createDiv('bookshelf-card-cover');
    const src = coverFor(fm, 'L');
    if (src) {
      const img = coverBox.createEl('img', { attr: { src, alt: '' } });
      img.addEventListener('error', () => madeCover(coverBox, file.basename, fm.author));
    } else {
      madeCover(coverBox, file.basename, fm.author);
    }
    this.plugin.tint(el, fm, file.basename);

    const info = el.createDiv('bookshelf-card-info');
    if (fm.author) info.createDiv({ cls: 'bookshelf-card-author', text: `by ${fm.author}` });

    /* status switcher */
    const seg = info.createDiv('bookshelf-seg');
    for (const [key, label] of [['want', 'Want to read'], ['reading', 'Reading'], ['read', 'Read']]) {
      const b = seg.createEl('button', { cls: `bookshelf-seg-btn is-${key}`, text: label });
      b.toggleClass('is-active', status === key);
      b.addEventListener('click', (e) => {
        e.preventDefault();
        if (status !== key) this.plugin.setStatus(file, key);
      });
    }

    /* rating (only once read) */
    if (status === 'read') {
      const rate = info.createDiv('bookshelf-card-rate');
      renderRater(rate, this.plugin, file, { large: true });
      const rr = rate.createSpan({ cls: 'bookshelf-reread', text: '↻', attr: { 'aria-label': 'Reread' } });
      rr.toggleClass('is-on', fm.reread === true);
      rr.addEventListener('click', () => this.plugin.setProps(file, { reread: !(fm.reread === true) }));
    }

    /* progress while reading */
    if (status === 'reading') {
      const prog = info.createDiv('bookshelf-progress');
      const line = prog.createDiv('bookshelf-progress-line');
      line.createSpan({ text: 'Page' });
      this.numberField(line, 'page', fm.page, '0');
      line.createSpan({ text: 'of' });
      this.numberField(line, 'pages', fm.pages, '?');
      const page = Number(fm.page) || 0;
      const pages = Number(fm.pages) || 0;
      if (pages) {
        const pct = Math.max(0, Math.min(100, Math.round((page / pages) * 100)));
        line.createSpan({ cls: 'bookshelf-progress-pct', text: `${pct}%` });
        prog.createDiv('bookshelf-progress-bar').createDiv({ attr: { style: `width:${pct}%` } });
      }
    }

    /* dates */
    if (status !== 'want') {
      const dates = info.createDiv('bookshelf-dates');
      this.dateField(dates, 'Started', 'started', fm.started);
      if (status === 'read') this.dateField(dates, 'Finished', 'finished', fm.finished);
    }

    /* small links */
    const foot = info.createDiv('bookshelf-card-foot');
    const open = document.body.hasClass('bookshelf-props-open');
    this.button(foot, open ? 'Hide details' : 'Details', 'mod-link', () => {
      document.body.toggleClass('bookshelf-props-open', !open);
      this.render();
    });
    this.button(foot, src ? 'Change cover' : 'Find cover', 'mod-link', () => this.plugin.pickCover(file));
  }

}

/* ---------------- ```bookshelf-home``` block: the Home page ---------------- */

const byDateDesc = (key) => (a, b) => String(b.fm[key] || '').localeCompare(String(a.fm[key] || ''));
const starText = (r) => (Number(r) ? '★'.repeat(Math.floor(r)) + (r % 1 ? '½' : '') : '');

class GoalModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
  }
  onOpen() {
    this.modalEl.addClass('bookshelf-rating-modal');
    const { contentEl } = this;
    const year = window.moment().year();
    contentEl.createEl('h3', { text: `Reading goal for ${year}` });
    contentEl.createDiv({ cls: 'bookshelf-rating-sub', text: 'How many books would you like to read this year? Leave empty for no goal.' });
    const input = contentEl.createEl('input', { type: 'number', cls: 'bookshelf-goal-input', attr: { min: '0', inputmode: 'numeric', placeholder: '20' } });
    if (this.plugin.settings.goal) input.value = String(this.plugin.settings.goal);
    const save = async () => {
      const n = parseInt(input.value, 10);
      this.plugin.settings.goal = Number.isFinite(n) && n > 0 ? n : 0;
      await this.plugin.saveData(this.plugin.settings);
      this.plugin.app.workspace.trigger('bookshelf:refresh');
      this.close();
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    contentEl.createEl('button', { cls: 'mod-cta bookshelf-done', text: 'Save' }).addEventListener('click', save);
    setTimeout(() => input.focus(), 50);
  }
  onClose() { this.contentEl.empty(); }
}

/* Re-renders when any book changes. */
class LiveView extends MarkdownRenderChild {
  constructor(el, plugin) {
    super(el);
    this.plugin = plugin;
    this.timer = null;
  }
  onload() {
    guard(this.containerEl);
    this.render();
    const later = (f) => {
      if (f && f.path && !f.path.startsWith(BOOKS + '/')) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.render(), 150);
    };
    const { metadataCache, vault, workspace } = this.plugin.app;
    this.registerEvent(metadataCache.on('changed', later));
    this.registerEvent(vault.on('delete', later));
    this.registerEvent(vault.on('rename', (f, old) => { if (old.startsWith(BOOKS + '/')) later(); else later(f); }));
    this.registerEvent(workspace.on('bookshelf:refresh', () => later()));
  }
  onunload() { clearTimeout(this.timer); }

  books() {
    return this.plugin.books().map((file) => ({ file, fm: this.plugin.fm(file) }));
  }
  heading(parent, text, count) {
    const h = parent.createDiv('bookshelf-home-h');
    h.createSpan({ text });
    if (count) h.createSpan({ cls: 'bookshelf-home-count', text: String(count) });
    return h;
  }
  empty(parent, text) {
    parent.createDiv({ cls: 'bookshelf-home-empty', text });
  }
  cover(parent, b, size) {
    return drawCover(parent, this.plugin, b, size);
  }
}

class HomeView extends LiveView {
  render() {
    const el = this.containerEl;
    el.empty();
    el.addClass('bookshelf-home');
    const all = this.books();
    const year = String(window.moment().year());

    /* year line */
    const readThisYear = all.filter((b) => b.fm.status === 'read' && String(b.fm.finished || '').startsWith(year));
    const goal = this.plugin.settings.goal || 0;
    const yr = el.createDiv('bookshelf-year');
    const n = readThisYear.length;
    const line = yr.createDiv('bookshelf-year-line');
    line.createSpan({ cls: 'bookshelf-year-count', text: String(n) });
    line.createSpan({ text: goal ? ` of ${goal} books in ${year}` : ` ${n === 1 ? 'book' : 'books'} read in ${year}` });
    const set = yr.createEl('button', { cls: 'bookshelf-btn mod-link', text: goal ? 'Change goal' : 'Set a goal' });
    set.addEventListener('click', (e) => { e.preventDefault(); new GoalModal(this.plugin.app, this.plugin).open(); });
    if (goal) {
      const pct = Math.min(100, Math.round((n / goal) * 100));
      yr.createDiv('bookshelf-progress-bar is-gold').createDiv({ attr: { style: `width:${pct}%` } });
    }

    /* reading now */
    const reading = all.filter((b) => b.fm.status === 'reading').sort(byDateDesc('started'));
    this.heading(el, 'Reading now');
    if (!reading.length) {
      this.empty(el, 'Nothing on the go. Pick something from Up next.');
    } else {
      const list = el.createDiv('bookshelf-now');
      for (const b of reading) this.nowCard(list, b);
    }

    /* shelves */
    const read = all.filter((b) => b.fm.status === 'read').sort(byDateDesc('finished'));
    this.readShelf(el, read);
    this.shelf(el, 'Up next', all.filter((b) => (b.fm.status || 'want') === 'want')
      .sort((a, b) => b.file.stat.ctime - a.file.stat.ctime), 'Add a book to start your list.');
    this.shelf(el, 'Favourites', read.filter((b) => b.fm.liked === true), 'Tap the heart on a book you love.', true);
  }

  /* Recently finished: covers on a ledge, or every read book as spines. */
  readShelf(parent, read) {
    const spines = this.plugin.settings.shelfView === 'spines';
    const h = this.heading(parent, 'Recently finished', !spines && read.length > 4 ? read.length : 0);
    if (read.length) {
      const tools = h.createDiv('bookshelf-home-tools');
      const pick = (view, label) => {
        const x = tools.createEl('button', { cls: 'bookshelf-view-btn', text: label });
        x.toggleClass('is-active', (this.plugin.settings.shelfView || 'covers') === view);
        x.addEventListener('click', async (e) => {
          e.preventDefault();
          if ((this.plugin.settings.shelfView || 'covers') === view) return;
          this.plugin.settings.shelfView = view;
          await this.plugin.saveSettings();
          this.render();
        });
      };
      pick('covers', 'Covers');
      pick('spines', 'Spines');
      const all = tools.createEl('button', { cls: 'bookshelf-view-btn is-link', text: 'Library →' });
      all.addEventListener('click', (e) => { e.preventDefault(); this.plugin.openLibrary(); });
    }
    if (!read.length) return this.empty(parent, 'Books you finish will show up here.');
    if (!spines) return this.shelfRow(parent, read.slice(0, 20), true);
    const scroll = parent.createDiv('bookshelf-spines');
    const row = scroll.createDiv('bookshelf-spines-row');
    for (const b of read) drawSpine(row, this.plugin, b);
  }

  nowCard(parent, b) {
    const card = parent.createDiv('bookshelf-now-card');
    this.plugin.tint(card, b.fm, b.file.basename);
    this.cover(card, b, 'M');
    const info = card.createDiv('bookshelf-now-info');
    const title = info.createDiv({ cls: 'bookshelf-now-title', text: b.file.basename });
    title.addEventListener('click', () => this.plugin.open(b.file));
    if (b.fm.author) info.createDiv({ cls: 'bookshelf-now-author', text: b.fm.author });

    const page = Number(b.fm.page) || 0;
    const pages = Number(b.fm.pages) || 0;
    const prog = info.createDiv('bookshelf-now-progress');
    if (pages) {
      const pct = Math.max(0, Math.min(100, Math.round((page / pages) * 100)));
      prog.createDiv('bookshelf-progress-bar').createDiv({ attr: { style: `width:${pct}%` } });
      prog.createDiv({ cls: 'bookshelf-now-page', text: `Page ${page} of ${pages} · ${pct}%` });
    } else {
      prog.createDiv({ cls: 'bookshelf-now-page', text: page ? `Page ${page}` : (b.fm.started ? `Started ${fmtDate(b.fm.started)}` : '') });
    }

    const row = info.createDiv('bookshelf-now-actions');
    const btn = (text, cls, fn) => {
      const x = row.createEl('button', { text, cls: 'bookshelf-btn ' + cls });
      x.addEventListener('click', (e) => { e.preventDefault(); fn(); });
    };
    btn('+10 pages', '', () => {
      const next = pages ? Math.min(pages, page + 10) : page + 10;
      this.plugin.setProps(b.file, { page: next });
    });
    btn('Finished', 'mod-primary', () => this.plugin.finish(b.file));
  }

  shelf(parent, title, items, emptyText, showStars) {
    this.heading(parent, title, items.length > 4 ? items.length : 0);
    if (!items.length) return this.empty(parent, emptyText);
    this.shelfRow(parent, items, showStars);
  }
  shelfRow(parent, items, showStars) {
    const row = parent.createDiv('bookshelf-shelf');
    for (const b of items) {
      const item = row.createDiv('bookshelf-shelf-item');
      this.cover(item, b, 'M');
      item.createDiv('bookshelf-ledge');
      const cap = item.createDiv('bookshelf-shelf-cap');
      cap.createDiv({ cls: 'bookshelf-shelf-title', text: b.file.basename });
      const meta = showStars ? [starText(b.fm.rating), b.fm.liked === true ? '♥' : ''].filter(Boolean).join(' ') : (b.fm.author || '');
      if (meta) cap.createDiv({ cls: 'bookshelf-shelf-meta' + (showStars ? ' is-stars' : ''), text: meta });
      cap.addEventListener('click', () => this.plugin.open(b.file));
    }
  }
}

/* ---------------- ```bookshelf-library``` block: every book as a wall of covers ---------------- */

const LIB_FILTERS = [
  ['read', 'Read'], ['liked', 'Favourites'], ['reading', 'Reading'], ['want', 'Want to read'], ['all', 'Everything'],
];

class LibraryView extends LiveView {
  render() {
    const el = this.containerEl;
    el.empty();
    el.addClass('bookshelf-home', 'bookshelf-library');
    const all = this.books();
    const filter = this.filter || 'read';
    const read = all.filter((b) => b.fm.status === 'read');

    /* a few numbers */
    const pages = read.reduce((n, b) => n + (Number(b.fm.pages) || 0), 0);
    const rated = read.filter((b) => Number(b.fm.rating));
    const avg = rated.length ? rated.reduce((n, b) => n + Number(b.fm.rating), 0) / rated.length : 0;
    const stats = el.createDiv('bookshelf-lib-stats');
    const stat = (num, label) => {
      const x = stats.createDiv('bookshelf-lib-stat');
      x.createDiv({ cls: 'bookshelf-lib-num', text: num });
      x.createDiv({ cls: 'bookshelf-lib-label', text: label });
    };
    stat(String(read.length), read.length === 1 ? 'book read' : 'books read');
    if (pages) stat(pages.toLocaleString(), 'pages');
    if (avg) stat(avg.toFixed(1) + '★', 'average');
    const liked = read.filter((b) => b.fm.liked === true).length;
    if (liked) stat(String(liked), liked === 1 ? 'favourite' : 'favourites');

    /* filter chips */
    const chips = el.createDiv('bookshelf-chips');
    for (const [key, label] of LIB_FILTERS) {
      const c = chips.createEl('button', { cls: 'bookshelf-chip', text: label });
      c.toggleClass('is-active', filter === key);
      c.addEventListener('click', (e) => { e.preventDefault(); this.filter = key; this.render(); });
    }

    let items;
    if (filter === 'read') items = read;
    else if (filter === 'liked') items = read.filter((b) => b.fm.liked === true);
    else if (filter === 'all') items = all;
    else items = all.filter((b) => (b.fm.status || 'want') === filter);

    if (!items.length) {
      const msg = { read: 'Nothing read yet. Log a past read to start your wall.', liked: 'Tap the heart on a book you love.',
        reading: 'Nothing on the go right now.', want: 'Your Want to read list is empty.', all: 'No books yet.' }[filter];
      return this.empty(el, msg);
    }

    if (filter === 'read' || filter === 'liked') {
      /* grouped by the year you finished them */
      const groups = new Map();
      for (const b of items.sort(byDateDesc('finished'))) {
        const y = String(b.fm.finished || '').slice(0, 4) || 'Earlier';
        if (!groups.has(y)) groups.set(y, []);
        groups.get(y).push(b);
      }
      for (const [y, list] of groups) {
        this.heading(el, y, list.length);
        this.grid(el, list, true);
      }
    } else {
      const sorted = filter === 'all'
        ? items.sort((a, b) => a.file.basename.localeCompare(b.file.basename))
        : items.sort((a, b) => b.file.stat.ctime - a.file.stat.ctime);
      this.heading(el, LIB_FILTERS.find((f) => f[0] === filter)[1], sorted.length);
      this.grid(el, sorted, filter === 'all');
    }
  }

  grid(parent, items, showStars) {
    const grid = parent.createDiv('bookshelf-grid');
    for (const b of items) {
      const item = grid.createDiv('bookshelf-grid-item');
      this.cover(item, b, 'M');
      const cap = item.createDiv('bookshelf-shelf-cap');
      cap.createDiv({ cls: 'bookshelf-shelf-title', text: b.file.basename });
      const isRead = b.fm.status === 'read';
      const meta = showStars && isRead
        ? [starText(b.fm.rating), b.fm.liked === true ? '♥' : ''].filter(Boolean).join(' ')
        : (b.fm.author || '');
      if (meta) cap.createDiv({ cls: 'bookshelf-shelf-meta' + (showStars && isRead ? ' is-stars' : ''), text: meta });
      cap.addEventListener('click', () => this.plugin.open(b.file));
    }
  }
}

/* ---------------- Plugin ---------------- */

module.exports = class BookshelfPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({ goal: 0, shelfView: 'covers', colours: {} }, await this.loadData());
    this.pending = new Map();
    this.registerMarkdownCodeBlockProcessor('bookshelf-home', (src, el, ctx) => {
      ctx.addChild(new HomeView(el, this));
    });
    this.registerMarkdownCodeBlockProcessor('bookshelf-library', (src, el, ctx) => {
      ctx.addChild(new LibraryView(el, this));
    });
    this.registerMarkdownCodeBlockProcessor('bookshelf', (src, el, ctx) => {
      ctx.addChild(new BookCard(el, this, ctx.sourcePath));
    });

    this.addRibbonIcon('book-plus', 'Add a book', () => this.openAdd());

    this.addCommand({ id: 'add-book', name: 'Add a book', icon: 'book-plus', callback: () => this.openAdd() });
    this.addCommand({ id: 'find-book', name: 'Find a book on my shelf', icon: 'search', callback: () => this.openFind() });
    this.addCommand({ id: 'log-read', name: 'Log a book I’ve read', icon: 'book-check', callback: () => this.openLog() });
    this.addCommand({ id: 'open-library', name: 'Open my library', icon: 'library', callback: () => this.openLibrary() });
    this.addCommand({ id: 'pick-next', name: 'Pick my next read', icon: 'dices', callback: () => this.pickNext() });
    this.bookCommand('start-reading', 'Start reading this book', (f) => this.startReading(f));
    this.bookCommand('finish-reading', 'Finished this book', (f) => this.finish(f));
    this.bookCommand('want-to-read', 'Move this book to Want to read', (f) => this.setProps(f, { status: 'want' }));

    this.registerObsidianProtocolHandler('bookshelf-add', () => this.openAdd());
    this.registerObsidianProtocolHandler('bookshelf-find', () => this.openFind());
    this.registerObsidianProtocolHandler('bookshelf-pick', () => this.pickNext());
    this.registerObsidianProtocolHandler('bookshelf-log', () => this.openLog());
    this.registerObsidianProtocolHandler('bookshelf-library', () => this.openLibrary());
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

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /* Cover colours: worked out once per cover, then remembered. */
  colourNow(fm, title) {
    const src = coverFor(fm, 'S');
    if (!src) return paletteFor(title)[0];
    return this.settings.colours[src] || null;
  }
  colourFor(fm, title) {
    const now = this.colourNow(fm, title);
    if (now) return Promise.resolve(now);
    const src = coverFor(fm, 'S');
    if (!this.pending.has(src)) {
      this.pending.set(src, coverColour(src).catch(() => null).then((c) => {
        if (c) {
          this.settings.colours[src] = c;
          clearTimeout(this.saveTimer);
          this.saveTimer = setTimeout(() => this.saveSettings(), 2000);
        }
        return c || paletteFor(title)[0];
      }));
    }
    return this.pending.get(src);
  }
  tint(el, fm, title) {
    const apply = (c) => { if (c) { el.style.setProperty('--book-tint', c); el.addClass('has-tint'); } };
    const now = this.colourNow(fm, title);
    if (now) apply(now); else this.colourFor(fm, title).then(apply);
  }

  async openLibrary() {
    const path = 'Library.md';
    let f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) {
      f = await this.app.vault.create(path, '---\ncssclasses:\n  - bookshelf\n---\n# Library\n\n```bookshelf-library\n```\n');
    }
    await this.open(f);
  }

  /* actions */
  openAdd() {
    new AddBookModal(this.app, this).open();
  }
  openLog() {
    new AddBookModal(this.app, this, null, 'read').open();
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

  /* opts (for logging a past read): { status, finished, rating, liked, quiet } */
  async createBook(b, opts = null) {
    const props = opts ? { status: opts.status, finished: opts.finished, rating: opts.rating, liked: opts.liked } : null;
    const existing = this.bookFile(b.title);
    if (existing) {
      if (props) {
        await this.setProps(existing, props);
        new Notice(`Updated ${existing.basename}`);
        if (!opts.quiet) await this.open(existing);
        return;
      }
      new Notice(`${existing.basename} is already on your shelf`);
      return this.open(existing);
    }
    if (!this.app.vault.getAbstractFileByPath(BOOKS)) await this.app.vault.createFolder(BOOKS);

    let content = '---\nstatus: want\ncssclasses:\n  - book\n---\n\n```bookshelf\n```\n';
    const tpl = this.app.vault.getAbstractFileByPath(TEMPLATE);
    if (tpl instanceof TFile) content = await this.app.vault.read(tpl);

    const file = await this.app.vault.create(normalizePath(`${BOOKS}/${safeName(b.title)}.md`), content);
    if (!b.manual) await this.applyDetails(file, b, false);
    if (props) {
      await this.setProps(file, props);
      const stars = starText(props.rating);
      new Notice(`Added ${file.basename} to Read${stars ? ' ' + stars : ''}`);
    } else if (!b.manual) {
      new Notice(`Added ${file.basename} to Want to Read`);
    }
    if (!(opts && opts.quiet)) await this.open(file);
  }

  /* Copy author / ISBN / cover / pages from a search result. When only changing
   * the cover, keep details the user already filled in. */
  async applyDetails(file, b, coverOnly) {
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      fm.status = fm.status || 'want';
      const author = (b.author_name || []).join(', ');
      if (author && (!coverOnly || !fm.author)) fm.author = author;
      const isbn13 = (b.isbn || []).find((i) => i.length === 13);
      if (isbn13 && (!coverOnly || !fm.isbn)) fm.isbn = isbn13;
      if (b.number_of_pages_median && !fm.pages) fm.pages = b.number_of_pages_median;
      const cover = b.cover_large || (b.cover_i ? `https://covers.openlibrary.org/b/id/${b.cover_i}-L.jpg` : '');
      if (cover) fm.cover = cover;
    });
    if (coverOnly) new Notice('Cover updated');
  }

  pickCover(file) {
    new AddBookModal(this.app, this, file).open();
  }

  async setStatus(file, status) {
    if (status === 'reading') return this.startReading(file);
    if (status === 'read') return this.finish(file);
    await this.setProps(file, { status });
  }

  async startReading(file) {
    const fm = this.fm(file);
    await this.setProps(file, { status: 'reading', started: fm.started || today() });
    new Notice(`Enjoy ${file.basename}!`);
  }

  async finish(file) {
    const fm = this.fm(file);
    await this.setProps(file, { status: 'read', finished: fm.finished || today() });
    if (!Number(fm.rating)) new RatingModal(this.app, this, file).open();
  }
};
