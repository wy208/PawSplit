(() => {
  'use strict';

  const CATS = ['🐱', '😺', '😸', '😻', '😼', '😽', '🙀', '😹', '🐈', '🐈‍⬛', '🦁', '🐯', '🐆'];

  // ---------- Supabase client ----------
  const cfg = window.PAWSPLIT_CONFIG || {};
  const placeholder = (v) => !v || /^YOUR_/.test(v);
  let sb = null;
  let setupProblem = '';
  if (!window.supabase) setupProblem = 'The Supabase library could not be loaded. Check your internet connection.';
  else if (placeholder(cfg.supabaseUrl) || placeholder(cfg.supabaseAnonKey)) setupProblem = 'config.js still has the placeholder values.';
  else sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);

  // ---------- state ----------
  let session = null;
  // current circle's data, shaped for the render functions
  let state = { tripName: '', currency: 'USD', joinCode: '', friends: [], expenses: [] };

  const ui = {
    circleId: null,
    meId: null,           // my member id in the current circle
    channel: null,
    refreshTimer: null,
    emoji: CATS[0],
    selected: new Set(),  // participant ids for the expense form
    custom: {},           // member id -> string typed in custom mode
    mode: 'equal',
    selectionTouched: false,
    authMode: 'signin',
    busy: false,
  };

  // ---------- money helpers (integers in minor units, e.g. cents) ----------
  const digitsFor = (cur) =>
    new Intl.NumberFormat('en', { style: 'currency', currency: cur }).resolvedOptions().maximumFractionDigits;
  const factor = () => 10 ** digitsFor(state.currency);
  const fmt = (minor) =>
    new Intl.NumberFormat(undefined, { style: 'currency', currency: state.currency }).format(minor / factor());
  function parseMoney(str) {
    const n = Number(String(str).trim());
    if (!Number.isFinite(n) || n < 0) return NaN;
    return Math.round(n * factor());
  }

  /** Split `total` equally across `ids`, handing out leftover minor units one at a time. */
  function equalSplit(total, ids, offset = 0) {
    const out = {};
    const n = ids.length;
    const base = Math.floor(total / n);
    let rem = total - base * n;
    ids.forEach((id) => { out[id] = base; });
    for (let i = 0; rem > 0; i++, rem--) out[ids[(i + offset) % n]] += 1;
    return out;
  }

  function computeBalances() {
    const net = {};
    state.friends.forEach((f) => { net[f.id] = 0; });
    for (const e of state.expenses) {
      if (e.payerId in net) net[e.payerId] += e.amount;
      for (const [id, share] of Object.entries(e.split)) if (id in net) net[id] -= share;
    }
    return net;
  }

  /** Greedy set of payments that clears all balances. */
  function computeSettlements(net) {
    const debtors = [], creditors = [];
    for (const [id, v] of Object.entries(net)) {
      if (v < 0) debtors.push({ id, v: -v });
      else if (v > 0) creditors.push({ id, v });
    }
    debtors.sort((a, b) => b.v - a.v);
    creditors.sort((a, b) => b.v - a.v);
    const out = [];
    let i = 0, j = 0;
    while (i < debtors.length && j < creditors.length) {
      const pay = Math.min(debtors[i].v, creditors[j].v);
      out.push({ from: debtors[i].id, to: creditors[j].id, amount: pay });
      debtors[i].v -= pay;
      creditors[j].v -= pay;
      if (debtors[i].v === 0) i++;
      if (creditors[j].v === 0) j++;
    }
    return out;
  }

  // ---------- DOM helpers ----------
  const $ = (id) => document.getElementById(id);
  function el(tag, props = {}, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) node.append(kid instanceof Node ? kid : document.createTextNode(kid ?? ''));
    return node;
  }
  const friendById = (id) => state.friends.find((f) => f.id === id);
  const label = (f) => (f ? `${f.emoji} ${f.name}` : '❓ Former friend');

  function flash(id, text, ok = false) {
    const node = $(id);
    node.textContent = text;
    node.classList.toggle('ok', ok);
    clearTimeout(node._t);
    if (text) node._t = setTimeout(() => { node.textContent = ''; }, 4000);
  }

  /** Turn a Supabase/Postgres error into something a human can read. */
  function niceError(err) {
    if (!err) return 'Something went wrong.';
    if (err.code === '23505') return 'That name is already taken in this circle.';
    if (err.code === '23503') return 'That cat is part of existing expenses. Delete those first.';
    if (/failed to fetch|networkerror/i.test(err.message || '')) return 'Cannot reach the server. Check your connection.';
    return err.message || String(err);
  }

  function setBusy(button, busy) {
    if (button) button.disabled = busy;
  }

  const VIEWS = ['setup', 'auth', 'lobby', 'circle'];
  function showView(name) {
    VIEWS.forEach((v) => { $('view-' + v).hidden = v !== name; });
    $('userbar').hidden = !session;
  }

  function catSelect(select, value = CATS[0]) {
    select.replaceChildren(...CATS.map((c) => el('option', { value: c, selected: c === value }, c)));
  }

  // ---------- auth ----------
  function renderAuthMode() {
    const up = ui.authMode === 'signup';
    $('auth-title').textContent = up ? 'Join the pack' : 'Welcome back';
    $('auth-submit').textContent = up ? 'Create account' : 'Sign in';
    $('auth-switch-text').textContent = up ? 'Already have an account?' : 'New here?';
    $('auth-switch').textContent = up ? 'Sign in' : 'Create an account';
    $('auth-password').autocomplete = up ? 'new-password' : 'current-password';
    $('auth-msg').textContent = '';
  }

  async function submitAuth() {
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    const btn = $('auth-submit');
    setBusy(btn, true);
    try {
      if (ui.authMode === 'signup') {
        const { data, error } = await sb.auth.signUp({ email, password });
        if (error) throw error;
        if (!data.session) {
          ui.authMode = 'signin';
          renderAuthMode();
          flash('auth-msg', 'Check your email to confirm your account, then sign in.', true);
        }
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
      // on success onAuthStateChange routes us onward
    } catch (err) {
      flash('auth-msg', niceError(err));
    } finally {
      setBusy(btn, false);
    }
  }

  function resetForms() {
    $('auth-password').value = '';
    $('create-name').value = '';
    $('create-me').value = defaultName();
    $('join-pin').value = '';
    $('join-result').replaceChildren();
    $('exp-desc').value = '';
    $('exp-amount').value = '';
  }

  // ---------- routing ----------
  async function route() {
    teardownRealtime();
    ui.circleId = null;
    if (!session) { showView('auth'); return; }
    $('user-email').textContent = session.user.email;

    const hash = location.hash;
    const circle = hash.match(/^#\/circle\/([0-9a-f-]{36})$/i);
    if (circle) { openCircle(circle[1]); return; }

    showView('lobby');
    loadLobby();
    const join = hash.match(/^#\/join\/([A-Za-z0-9]{4,12})$/);
    if (join) {
      $('join-pin').value = join[1].toUpperCase();
      previewJoin();
    } else {
      $('join-result').replaceChildren();
    }
  }

  // ---------- lobby ----------
  async function loadLobby() {
    const list = $('circles');
    list.replaceChildren(el('li', { class: 'empty' }, 'Fetching your circles…'));
    const { data, error } = await sb
      .from('circles')
      .select('id, name, currency, created_at, members(count)')
      .order('created_at', { ascending: false });
    if (error) { list.replaceChildren(el('li', { class: 'msg' }, niceError(error))); return; }
    if (!data.length) {
      list.replaceChildren(el('li', { class: 'empty' }, 'No circles yet. Start one below or join with a PIN. 🐾'));
      return;
    }
    list.replaceChildren(...data.map((c) => {
      const n = c.members?.[0]?.count ?? 0;
      return el('li', {},
        el('a', { class: 'circle-link', href: `#/circle/${c.id}` },
          el('span', { class: 'ico' }, '🧳'),
          el('span', { class: 'cname' }, c.name),
          el('span', { class: 's' }, `${n} cat${n === 1 ? '' : 's'} · ${c.currency}`)));
    }));
  }

  const defaultName = () => {
    const base = (session?.user?.email || '').split('@')[0].replace(/[^a-z0-9]+/gi, ' ').trim();
    return base ? base.charAt(0).toUpperCase() + base.slice(1, 24) : '';
  };

  async function createCircle() {
    const btn = $('create-form').querySelector('button[type=submit]');
    setBusy(btn, true);
    const { data, error } = await sb.rpc('create_circle', {
      p_name: $('create-name').value.trim(),
      p_currency: $('create-currency').value,
      p_member_name: $('create-me').value.trim(),
      p_emoji: $('create-emoji').value,
    });
    setBusy(btn, false);
    if (error) return flash('create-msg', niceError(error));
    $('create-name').value = '';
    location.hash = `#/circle/${data}`;
  }

  async function previewJoin() {
    const pin = $('join-pin').value.trim().toUpperCase();
    const out = $('join-result');
    out.replaceChildren();
    if (!pin) return;
    const { data, error } = await sb.rpc('preview_circle', { p_code: pin });
    if (error) return flash('join-msg', niceError(error));

    if (data.already_member) {
      out.append(el('div', { class: 'join-panel' },
        el('p', {}, `You are already in `, el('strong', {}, data.name), '.'),
        el('a', { class: 'btn', href: `#/circle/${data.id}` }, 'Open circle')));
      return;
    }

    const panel = el('div', { class: 'join-panel' }, el('h3', {}, `🧳 ${data.name}`));

    if (data.free_members.length) {
      panel.append(el('p', { class: 'hint' }, 'Are you one of these cats?'),
        el('div', { class: 'claim-list' }, data.free_members.map((m) =>
          el('button', { type: 'button', class: 'btn alt small', onclick: () => joinCircle(pin, m.id) },
            `I'm ${m.emoji} ${m.name}`))),
        el('p', { class: 'hint' }, 'Or join as someone new:'));
    } else {
      panel.append(el('p', { class: 'hint' }, 'Pick your name in this circle:'));
    }

    const nameInput = el('input', { type: 'text', maxlength: '24', placeholder: 'Your name', value: defaultName(), required: true });
    const emojiSel = el('select', { class: 'emoji-select', 'aria-label': 'Your cat' });
    catSelect(emojiSel, CATS[Math.floor(Math.random() * CATS.length)]);
    panel.append(el('form', {
      class: 'row',
      onsubmit: (ev) => { ev.preventDefault(); joinCircle(pin, null, nameInput.value.trim(), emojiSel.value); },
    }, emojiSel, nameInput, el('button', { class: 'btn', type: 'submit' }, 'Join')));
    out.append(panel);
  }

  async function joinCircle(pin, memberId, name = null, emoji = null) {
    const { data, error } = await sb.rpc('join_circle', {
      p_code: pin, p_member_id: memberId, p_name: name, p_emoji: emoji,
    });
    if (error) return flash('join-msg', niceError(error));
    location.hash = `#/circle/${data}`;
  }

  // ---------- circle: loading & realtime ----------
  async function openCircle(id) {
    ui.circleId = id;
    ui.meId = null;
    ui.selected.clear();
    ui.custom = {};
    ui.selectionTouched = false;
    ui.mode = 'equal';
    $('exp-mode').value = 'equal';
    $('exp-payer').replaceChildren();
    state = { tripName: '', currency: 'USD', joinCode: '', friends: [], expenses: [] };
    showView('circle');
    try {
      await refreshCircle();
    } catch (err) {
      if (ui.circleId !== id) return;
      location.hash = '#/';
      setTimeout(() => flash('join-msg', 'Could not open that circle. Are you a member?'), 50);
      return;
    }
    if (ui.circleId === id) subscribeRealtime(id);
  }

  async function refreshCircle() {
    const id = ui.circleId;
    const [c, m, e] = await Promise.all([
      sb.from('circles').select('id, name, currency, join_code').eq('id', id).single(),
      sb.from('members').select('id, user_id, name, emoji').eq('circle_id', id).order('created_at'),
      sb.from('expenses')
        .select('id, description, amount, payer_id, created_at, expense_shares(member_id, share)')
        .eq('circle_id', id).order('created_at'),
    ]);
    const err = c.error || m.error || e.error;
    if (err) throw err;
    if (ui.circleId !== id) return; // user navigated away while loading

    state = {
      tripName: c.data.name,
      currency: c.data.currency,
      joinCode: c.data.join_code,
      friends: m.data.map((x) => ({ id: x.id, name: x.name, emoji: x.emoji, userId: x.user_id })),
      expenses: e.data.map((x) => ({
        id: x.id,
        desc: x.description,
        amount: Number(x.amount),
        payerId: x.payer_id,
        split: Object.fromEntries(x.expense_shares.map((s) => [s.member_id, Number(s.share)])),
      })),
    };
    ui.meId = state.friends.find((f) => f.userId === session.user.id)?.id ?? null;
    renderCircle();
  }

  function scheduleRefresh() {
    clearTimeout(ui.refreshTimer);
    ui.refreshTimer = setTimeout(() => {
      if (ui.circleId) refreshCircle().catch(() => { /* transient; next event retries */ });
    }, 250);
  }

  function subscribeRealtime(id) {
    teardownRealtime();
    const ch = sb.channel('circle-' + id);
    for (const table of ['members', 'expenses', 'expense_shares']) {
      ch.on('postgres_changes', { event: '*', schema: 'public', table }, scheduleRefresh);
    }
    ch.subscribe();
    ui.channel = ch;
  }

  function teardownRealtime() {
    clearTimeout(ui.refreshTimer);
    if (ui.channel && sb) sb.removeChannel(ui.channel);
    ui.channel = null;
  }

  // ---------- circle: rendering ----------
  function renderCircle() {
    renderHead();
    renderFriends();
    renderExpenseForm();
    renderExpenses();
    renderBalances();
  }

  function renderHead() {
    $('circle-title').textContent = state.tripName;
    $('circle-pin').textContent = state.joinCode;
    document.title = `${state.tripName} · Paw-Split`;
  }

  function renderFriends() {
    const list = $('friends');
    list.replaceChildren();
    for (const f of state.friends) {
      const you = f.id === ui.meId;
      list.append(
        el('li', { class: 'chip' + (f.userId ? '' : ' ghost') },
          el('span', {}, `${f.emoji} ${f.name}`),
          you ? el('span', { class: 'tag' }, 'you') : null,
          !f.userId ? el('span', { class: 'tag soft', title: 'Has not joined with the PIN yet' }, 'not joined') : null,
          !f.userId
            ? el('button', {
              class: 'x', type: 'button', title: `Remove ${f.name}`, 'aria-label': `Remove ${f.name}`,
              onclick: () => removeFriend(f.id),
            }, '✕')
            : null)
      );
    }
  }

  function renderExpenseForm() {
    const payer = $('exp-payer');
    const prev = payer.value;
    payer.replaceChildren(
      el('option', { value: '', disabled: true }, 'Pick a cat…'),
      ...state.friends.map((f) => el('option', { value: f.id }, label(f)))
    );
    if (state.friends.some((f) => f.id === prev)) payer.value = prev;
    else if (ui.meId) payer.value = ui.meId;
    else payer.value = '';

    const ids = new Set(state.friends.map((f) => f.id));
    ui.selected.forEach((id) => { if (!ids.has(id)) ui.selected.delete(id); });
    // default: everyone is in until the user changes it
    if (!ui.selectionTouched) state.friends.forEach((f) => ui.selected.add(f.id));

    const box = $('exp-split');
    box.replaceChildren();
    box.classList.toggle('custom', ui.mode === 'custom');
    for (const f of state.friends) {
      if (ui.mode === 'equal') {
        const on = ui.selected.has(f.id);
        box.append(
          el('label', { class: 'split-item' + (on ? ' on' : '') },
            el('input', {
              type: 'checkbox', checked: on,
              onchange: (ev) => {
                ui.selectionTouched = true;
                ev.target.checked ? ui.selected.add(f.id) : ui.selected.delete(f.id);
                ev.target.parentElement.classList.toggle('on', ev.target.checked);
                updateHint();
              },
            }),
            el('span', { class: 'name' }, label(f)))
        );
      } else {
        box.append(
          el('label', { class: 'split-item on' },
            el('span', { class: 'name' }, label(f)),
            el('input', {
              type: 'number', min: '0', step: 'any', inputmode: 'decimal', placeholder: '0',
              value: ui.custom[f.id] ?? '',
              'aria-label': `Amount for ${f.name}`,
              oninput: (ev) => { ui.custom[f.id] = ev.target.value; updateHint(); },
            }))
        );
      }
    }
    updateHint();
  }

  function updateHint() {
    const hint = $('split-hint');
    hint.className = 'hint';
    const total = parseMoney($('exp-amount').value);
    if (ui.mode === 'equal') {
      const n = ui.selected.size;
      if (!n) { hint.textContent = 'Pick at least one cat to share this.'; return; }
      if (Number.isNaN(total) || total === 0) { hint.textContent = `Shared between ${n} cat${n > 1 ? 's' : ''}.`; return; }
      const each = Math.floor(total / n);
      hint.textContent = `${n} cat${n > 1 ? 's' : ''} · about ${fmt(each)} each` + (total % n ? ' (odd pennies are shared out fairly)' : '');
    } else {
      const sum = state.friends.reduce((s, f) => {
        const v = parseMoney(ui.custom[f.id] || 0);
        return s + (Number.isNaN(v) ? 0 : v);
      }, 0);
      if (Number.isNaN(total)) { hint.textContent = `Assigned ${fmt(sum)}`; return; }
      const diff = total - sum;
      if (diff === 0) { hint.textContent = 'Purr-fect, it adds up!'; hint.classList.add('ok'); }
      else if (diff > 0) { hint.textContent = `${fmt(diff)} still to assign`; hint.classList.add('bad'); }
      else { hint.textContent = `${fmt(-diff)} over the total`; hint.classList.add('bad'); }
    }
  }

  function renderExpenses() {
    const list = $('expenses');
    list.replaceChildren();
    const total = state.expenses.reduce((s, e) => s + e.amount, 0);
    $('total').textContent = state.expenses.length ? `Total ${fmt(total)}` : '';
    if (!state.expenses.length) {
      list.append(el('li', { class: 'empty' }, 'No expenses yet. Time to buy some treats! 🐟'));
      return;
    }
    for (const e of [...state.expenses].reverse()) {
      const payer = friendById(e.payerId);
      const sharers = Object.keys(e.split).map((id) => friendById(id)?.name ?? 'Former friend');
      const sharedWith = sharers.length === state.friends.length && state.friends.length > 1
        ? 'everyone' : sharers.join(', ');
      list.append(
        el('li', { class: 'expense' },
          el('span', { class: 'av' }, payer?.emoji ?? '❓'),
          el('div', {},
            el('div', { class: 't' }, e.desc),
            el('div', { class: 's' }, `${payer?.name ?? 'Former friend'} paid · split: ${sharedWith}`)),
          el('span', { class: 'amt' }, fmt(e.amount)),
          el('button', {
            class: 'del', type: 'button', title: 'Delete expense', 'aria-label': `Delete ${e.desc}`,
            onclick: () => deleteExpense(e.id),
          }, '🗑️'))
      );
    }
  }

  function renderBalances() {
    const bal = $('balances'), settle = $('settle');
    bal.replaceChildren();
    settle.replaceChildren();

    const net = computeBalances();
    for (const f of state.friends) {
      const v = net[f.id];
      bal.append(
        el('div', { class: 'bal-row' },
          el('span', { class: 'av' }, f.emoji),
          el('span', { class: 'who' }, f.name),
          el('span', { class: v > 0 ? 'pos' : v < 0 ? 'neg' : 'zero' },
            v > 0 ? `gets back ${fmt(v)}` : v < 0 ? `owes ${fmt(-v)}` : 'all square'))
      );
    }

    const payments = computeSettlements(net);
    if (!payments.length) {
      settle.append(
        el('div', { class: 'happy' },
          el('span', { class: 'big-emoji' }, state.expenses.length ? '😻' : '😴'),
          state.expenses.length ? 'Everyone is square. Purrfect!' : 'Nothing to settle yet.')
      );
      return;
    }
    for (const p of payments) {
      settle.append(
        el('div', { class: 'settle-row' },
          el('span', { class: 'av' }, friendById(p.from).emoji),
          el('span', {}, friendById(p.from).name),
          el('span', { class: 'arrow' }, '🐾 pays 🐾'),
          el('span', { class: 'av' }, friendById(p.to).emoji),
          el('span', {}, friendById(p.to).name),
          el('span', { class: 'amt' }, fmt(p.amount)))
      );
    }
  }

  // ---------- circle: actions ----------
  async function addFriend(name) {
    name = name.trim();
    if (!name) return false;
    if (state.friends.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
      flash('friends-msg', `There's already a cat called ${name}.`);
      return false;
    }
    const { error } = await sb.from('members').insert({ circle_id: ui.circleId, name, emoji: ui.emoji });
    if (error) { flash('friends-msg', niceError(error)); return false; }
    ui.emoji = CATS[(CATS.indexOf(ui.emoji) + 1) % CATS.length];
    return true;
  }

  async function removeFriend(id) {
    const { error } = await sb.from('members').delete().eq('id', id);
    if (error) return flash('friends-msg', niceError(error));
    ui.selected.delete(id);
    delete ui.custom[id];
    await refreshCircle().catch(() => {});
  }

  async function deleteExpense(id) {
    const { error } = await sb.from('expenses').delete().eq('id', id);
    if (error) return flash('expense-msg', niceError(error));
    await refreshCircle().catch(() => {});
  }

  async function submitExpense() {
    const desc = $('exp-desc').value.trim();
    const amount = parseMoney($('exp-amount').value);
    const payerId = $('exp-payer').value;

    if (!desc) return flash('expense-msg', 'Give the expense a name.');
    if (!Number.isFinite(amount) || amount <= 0) return flash('expense-msg', 'Enter an amount greater than zero.');
    if (!friendById(payerId)) return flash('expense-msg', 'Choose who paid.');

    let split;
    if (ui.mode === 'equal') {
      const ids = state.friends.filter((f) => ui.selected.has(f.id)).map((f) => f.id);
      if (!ids.length) return flash('expense-msg', 'Pick at least one cat to share this.');
      split = equalSplit(amount, ids, state.expenses.length);
    } else {
      split = {};
      let sum = 0;
      for (const f of state.friends) {
        const raw = ui.custom[f.id];
        if (raw === undefined || raw === '') continue;
        const v = parseMoney(raw);
        if (Number.isNaN(v)) return flash('expense-msg', `Invalid amount for ${f.name}.`);
        if (v > 0) { split[f.id] = v; sum += v; }
      }
      if (sum !== amount) return flash('expense-msg', `Shares add up to ${fmt(sum)} but the total is ${fmt(amount)}.`);
    }

    const btn = $('expense-submit');
    setBusy(btn, true);
    const { error } = await sb.rpc('add_expense', {
      p_circle: ui.circleId, p_description: desc, p_amount: amount, p_payer: payerId, p_shares: split,
    });
    setBusy(btn, false);
    if (error) return flash('expense-msg', niceError(error));

    $('exp-desc').value = '';
    $('exp-amount').value = '';
    ui.custom = {};
    flash('expense-msg', 'Expense added! 😸', true);
    await refreshCircle().catch(() => {});
    $('exp-desc').focus();
  }

  async function copyText(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      flash('head-msg', okMsg, true);
    } catch (_) {
      window.prompt('Copy this:', text);
    }
  }

  // ---------- wiring ----------
  function init() {
    if (!sb) {
      $('setup-detail').textContent = setupProblem;
      showView('setup');
      return;
    }

    // auth
    $('auth-form').addEventListener('submit', (ev) => { ev.preventDefault(); submitAuth(); });
    $('auth-switch').addEventListener('click', () => {
      ui.authMode = ui.authMode === 'signin' ? 'signup' : 'signin';
      renderAuthMode();
    });
    $('signout').addEventListener('click', async () => {
      await sb.auth.signOut();
      location.hash = '';
    });
    renderAuthMode();

    // lobby
    catSelect($('create-emoji'), CATS[Math.floor(Math.random() * CATS.length)]);
    $('create-form').addEventListener('submit', (ev) => { ev.preventDefault(); createCircle(); });
    $('join-form').addEventListener('submit', (ev) => { ev.preventDefault(); previewJoin(); });

    // circle header
    $('copy-pin').addEventListener('click', () => copyText(state.joinCode, 'PIN copied! 🐾'));
    $('copy-link').addEventListener('click', () => {
      const base = location.href.split('#')[0];
      copyText(`${base}#/join/${state.joinCode}`, 'Invite link copied! 🐾');
    });

    // friends
    const picker = $('emoji-picker');
    CATS.forEach((c) => picker.append(el('button', {
      type: 'button',
      onclick: () => { ui.emoji = c; $('emoji-btn').textContent = c; picker.hidden = true; },
    }, c)));
    $('emoji-btn').textContent = ui.emoji;
    $('emoji-btn').addEventListener('click', () => { picker.hidden = !picker.hidden; });
    $('friend-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (await addFriend($('friend-name').value)) {
        $('friend-name').value = '';
        $('emoji-btn').textContent = ui.emoji;
        await refreshCircle().catch(() => {});
      }
      $('friend-name').focus();
    });

    // expense form
    $('exp-mode').addEventListener('change', (ev) => { ui.mode = ev.target.value; renderExpenseForm(); });
    $('exp-amount').addEventListener('input', updateHint);
    $('select-all').addEventListener('click', () => {
      ui.selectionTouched = true;
      state.friends.forEach((f) => ui.selected.add(f.id));
      renderExpenseForm();
    });
    $('select-none').addEventListener('click', () => {
      ui.selectionTouched = true;
      ui.selected.clear();
      renderExpenseForm();
    });
    $('expense-form').addEventListener('submit', (ev) => { ev.preventDefault(); submitExpense(); });

    // session + routing
    window.addEventListener('hashchange', route);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && ui.circleId && session) scheduleRefresh();
    });
    // INITIAL_SESSION fires once on load (with or without a saved login); after that we only
    // re-route when the signed-in user actually changes, so token refreshes don't reset the page.
    sb.auth.onAuthStateChange((event, s) => {
      const changed = s?.user?.id !== session?.user?.id;
      session = s;
      if (changed) resetForms(); // don't leak one person's input to the next on a shared device
      // defer: don't call supabase from inside its own auth callback
      if (event === 'INITIAL_SESSION' || changed) setTimeout(route, 0);
    });
  }

  init();
})();
