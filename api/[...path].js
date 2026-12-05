const mysql = require('mysql2/promise'), bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken');
let pool, ready;
const E = (status, message) => Object.assign(new Error(message), { status });
function db() {
  if (pool) return pool;
  const u = new URL(process.env.DATABASE_URL);
  return (pool = mysql.createPool({
    host: u.hostname, port: +u.port || 3306, user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password), database: u.pathname.slice(1),
    connectionLimit: 3, dateStrings: true,
    ssl: process.env.DB_SSL === 'off' ? undefined : { minVersion: 'TLSv1.2', rejectUnauthorized: true },
  }));
}
const q = async (s, a = []) => (await db().query(s, a))[0];
const one = async (s, a) => (await q(s, a))[0];
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS payments(d DATE PRIMARY KEY,opening DECIMAL(14,2) NOT NULL DEFAULT 0,sales DECIMAL(14,2) NOT NULL DEFAULT 0,paid DECIMAL(14,2) NOT NULL DEFAULT 0,unpaid DECIMAL(14,2) NOT NULL DEFAULT 0,ts BIGINT)`,
  `CREATE TABLE IF NOT EXISTS hrecips(id INT AUTO_INCREMENT PRIMARY KEY,name VARCHAR(100) NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users(id INT AUTO_INCREMENT PRIMARY KEY,username VARCHAR(50) UNIQUE NOT NULL,pass_hash VARCHAR(100) NOT NULL,role VARCHAR(10) NOT NULL DEFAULT 'sales')`,
  `CREATE TABLE IF NOT EXISTS products(id INT AUTO_INCREMENT PRIMARY KEY,name VARCHAR(100) NOT NULL,kind VARCHAR(10) NOT NULL,buy DECIMAL(12,2) DEFAULT 0,sell DECIMAL(12,2) DEFAULT 0,min_stock DECIMAL(12,2) DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS packs(id INT AUTO_INCREMENT PRIMARY KEY,pid INT NOT NULL,label VARCHAR(50) NOT NULL,per_box INT NOT NULL,price DECIMAL(12,2) NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS etypes(id INT AUTO_INCREMENT PRIMARY KEY,name VARCHAR(100) NOT NULL,pid INT NULL)`,
  `CREATE TABLE IF NOT EXISTS tx(id INT AUTO_INCREMENT PRIMARY KEY,t VARCHAR(5) NOT NULL,d DATE NOT NULL,pid INT NULL,item_name VARCHAR(150),qty DECIMAL(12,2) DEFAULT 0,price DECIMAL(12,2) DEFAULT 0,cost DECIMAL(12,4) DEFAULT 0,per INT DEFAULT 0,amt DECIMAL(12,2) DEFAULT 0,etid INT NULL,note VARCHAR(255),user_id INT,ts BIGINT,INDEX(d),INDEX(pid))`,
];
const init = () => ready || (ready = (async () => { for (const s of SCHEMA) await q(s); const c = await one('SELECT COUNT(*) c FROM payments'); if (!c.c) { const m = await one("SELECT MIN(d) d FROM tx WHERE t IN ('sale','col')"); if (m && m.d) await rebuild(m.d); } })().catch(e => { ready = null; throw e; }));
const sign = u => jwt.sign({ id: u.id }, process.env.JWT_SECRET, { expiresIn: '30d' });
async function auth(req) {
  let t;
  try { t = jwt.verify((req.headers.authorization || '').slice(7), process.env.JWT_SECRET); } catch { throw E(401, 'Please sign in'); }
  const u = await one('SELECT id,username,role FROM users WHERE id=?', [t.id]);
  if (!u) throw E(401, 'Please sign in');
  return u;
}
const adm = u => { if (u.role !== 'admin') throw E(403, 'Admins only'); };
const cred = b => {
  const u = String(b.username || '').trim(), p = String(b.password || '');
  if (u.length < 3 || u.length > 50 || p.length < 6) throw E(400, 'Username 3+ chars and password 6+ chars required');
  return [u, p];
};
const stockOf = async () => {
  const o = {};
  (await q(`SELECT pid,SUM(CASE t WHEN 'rcv' THEN qty WHEN 'cnt' THEN qty WHEN 'sale' THEN -IF(per>0,qty/per,qty) ELSE 0 END) s FROM tx WHERE pid IS NOT NULL GROUP BY pid`)).forEach(r => (o[r.pid] = +r.s));
  return o;
};
// Recompute the payments ledger from date `from` onward: unpaid = previous record's unpaid + sales - collected
async function rebuild(from) {
  const days = await q("SELECT d FROM (SELECT d FROM tx WHERE t IN ('sale','col') AND d>=? UNION SELECT d FROM payments WHERE d>=?) z ORDER BY d", [from, from]);
  const prev = await one('SELECT unpaid FROM payments WHERE d<? ORDER BY d DESC LIMIT 1', [from]);
  let open = prev ? +prev.unpaid : 0;
  for (const { d } of days) {
    const a = await one("SELECT COALESCE(SUM(CASE WHEN t='sale' THEN qty*price END),0) s, COALESCE(SUM(CASE WHEN t='col' THEN amt END),0) c, COUNT(*) n FROM tx WHERE d=? AND t IN ('sale','col')", [d]);
    if (!a.n) { await q('DELETE FROM payments WHERE d=?', [d]); continue; }
    const un = open + +a.s - +a.c;
    await q('INSERT INTO payments(d,opening,sales,paid,unpaid,ts) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE opening=VALUES(opening),sales=VALUES(sales),paid=VALUES(paid),unpaid=VALUES(unpaid),ts=VALUES(ts)', [d, open, a.s, a.c, un, Date.now()]);
    open = un;
  }
}
const CFG = {
  products: { c: ['name', 'kind', 'buy', 'sell', 'min_stock'], f: b => [String(b.name || '').trim().slice(0, 100), b.kind === 'box' ? 'box' : 'piece', +b.buy || 0, +b.sell || 0, +b.min || 0] },
  packs: { c: ['pid', 'label', 'per_box', 'price'], f: b => [+b.pid, String(b.label || '').trim().slice(0, 50), +b.perBox, +b.price] },
  hrecips: { c: ['name'], f: b => [String(b.name || '').trim().slice(0, 100)] },
  etypes: { c: ['name', 'pid'], f: b => [String(b.name || '').trim().slice(0, 100), b.pid ? +b.pid : null] },
};
async function getData(qy, me) {
  const ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  let from = ok(qy.from) ? qy.from : '1970-01-01', to = ok(qy.to) ? qy.to : '2999-12-31';
  const mine = me.role !== 'admin';
  if (mine) { const f = x => new Date(x).toISOString().slice(0, 10); from = f(Date.now() - 2 * 864e5); to = f(Date.now() + 864e5); }
  const [pr, pk, et, tx, stock, mv, hr] = await Promise.all([
    q('SELECT * FROM products ORDER BY name'), q('SELECT * FROM packs ORDER BY per_box'), q('SELECT * FROM etypes ORDER BY name'),
    q('SELECT x.*,u.username FROM tx x LEFT JOIN users u ON u.id=x.user_id WHERE x.d BETWEEN ? AND ?' + (mine ? ' AND x.user_id=' + (+me.id) : '') + ' ORDER BY x.ts DESC', [from, to]),
    stockOf(),
    q("SELECT pid,MAX(CASE WHEN t='rcv' THEN ts END) r,MAX(CASE WHEN t IN ('sale','cnt') THEN ts END) s FROM tx WHERE pid IS NOT NULL GROUP BY pid"),
    q('SELECT * FROM hrecips ORDER BY name'),
  ]);
  const s = v => (v == null ? '' : String(v));
  const o = {
    products: pr.map(p => ({ id: s(p.id), name: p.name, kind: p.kind, buy: mine ? 0 : +p.buy, sell: +p.sell, min: +p.min_stock })),
    packs: pk.map(k => ({ id: s(k.id), pid: s(k.pid), label: k.label, perBox: k.per_box, price: +k.price })),
    etypes: et.map(e => ({ id: s(e.id), name: e.name, pid: s(e.pid) })),
    tx: tx.map(t => ({ id: s(t.id), t: t.t, d: t.d, pid: s(t.pid), name: t.item_name, qty: +t.qty, price: +t.price, cost: +t.cost, per: t.per, amt: +t.amt, etid: s(t.etid), note: t.note, by: t.username, ts: +t.ts })),
    stock,
    hrecips: hr.map(x => ({ id: s(x.id), name: x.name })),
    mv: Object.fromEntries(mv.map(x => [x.pid, { r: +x.r || 0, s: +x.s || 0 }])),
  };
  if (me.role === 'admin') o.counts = (await q("SELECT x.*,u.username FROM tx x LEFT JOIN users u ON u.id=x.user_id WHERE x.t='cnt' ORDER BY x.ts DESC LIMIT 200")).map(t => ({ id: s(t.id), d: t.d, pid: s(t.pid), name: t.item_name, qty: +t.qty, amt: +t.amt, note: t.note, by: t.username }));
  if (me.role === 'admin') o.users = (await q('SELECT id,username,role FROM users ORDER BY username')).map(u => ({ ...u, id: s(u.id) }));
  return o;
}
async function addTx(b, me) {
  if (me.role === 'admin' && (b.t === 'sale' || b.t === 'exp' || b.t === 'hnd' || b.t === 'col')) throw E(403, 'Admins cannot record sales, expenses, handovers or collections');
  const d = /^\d{4}-\d{2}-\d{2}$/.test(b.d || '') ? b.d : null;
  if (!d) throw E(400, 'Bad date');
  if (d > new Date(Date.now() + 864e5).toISOString().slice(0, 10)) throw E(400, 'Date is in the future');
  const qty = Number(b.qty), r = { t: b.t, d, pid: null, name: '', qty: 0, price: 0, cost: 0, per: 0, amt: 0, etid: null, note: String(b.note || '').slice(0, 250) };
  if (b.t === 'sale') {
    if (!(qty > 0)) throw E(400, 'Bad quantity');
    const k = String(b.key || ''), iid = +k.slice(1);
    if (k[0] === 'k') {
      const x = await one('SELECT k.label,k.per_box,k.price,p.id pid,p.name,p.buy FROM packs k JOIN products p ON p.id=k.pid WHERE k.id=?', [iid]);
      if (!x) throw E(400, 'Unknown item');
      Object.assign(r, { pid: x.pid, name: x.name + ' – ' + x.label, qty, price: +x.price, cost: x.buy / x.per_box, per: x.per_box });
    } else {
      const x = await one("SELECT * FROM products WHERE id=? AND kind='piece'", [iid]);
      if (!x) throw E(400, 'Unknown item');
      Object.assign(r, { pid: x.id, name: x.name, qty, price: +x.sell, cost: +x.buy });
    }
  } else if (b.t === 'rcv') {
    const p = await one('SELECT * FROM products WHERE id=?', [+b.pid]);
    if (!p || !(qty > 0)) throw E(400, 'Bad delivery');
    if (!r.note.trim()) throw E(400, 'Please enter the supplier');
    Object.assign(r, { pid: p.id, name: p.name, qty });
  } else if (b.t === 'exp') {
    const e = await one('SELECT * FROM etypes WHERE id=?', [+b.etid]), amt = Number(b.amt);
    if (!e || !(amt > 0)) throw E(400, 'Bad expense');
    Object.assign(r, { etid: e.id, pid: e.pid, name: e.name, amt });
  } else if (b.t === 'cnt') {
    const p = await one('SELECT * FROM products WHERE id=?', [+b.pid]);
    if (!p || !(qty >= 0)) throw E(400, 'Bad count');
    const sys = (await stockOf())[p.id] || 0;
    Object.assign(r, { pid: p.id, name: p.name, qty: qty - sys, amt: qty });
  } else if (b.t === 'hnd') {
    const amt = Number(b.amt), to = await one('SELECT * FROM hrecips WHERE id=?', [+b.etid]);
    if (!(amt > 0)) throw E(400, 'Bad amount');
    if (!to) throw E(400, 'Choose who the cash was handed over to');
    if (!r.note.trim()) throw E(400, 'Please type the reason');
    Object.assign(r, { etid: to.id, name: to.name, amt });
  } else if (b.t === 'col') {
    const amt = Number(b.amt);
    if (!(amt > 0)) throw E(400, 'Enter the collected amount');
    Object.assign(r, { name: 'Collection', amt });
  } else throw E(400, 'Bad type');
  if (r.t === 'sale') {
    const need = r.per > 0 ? r.qty / r.per : r.qty, have = (await stockOf())[r.pid] || 0;
    if (have < need - 1e-6) throw E(409, have <= 1e-6 ? `No stock of ${r.name}. Please receive new stock first (Receive tab).` : `Not enough stock of ${r.name} (system shows ${+have.toFixed(2)}). Please receive new stock first.`);
  }
  const i = await q('INSERT INTO tx(t,d,pid,item_name,qty,price,cost,per,amt,etid,note,user_id,ts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [r.t, r.d, r.pid, r.name, r.qty, r.price, r.cost, r.per, r.amt, r.etid, r.note, me.id, Date.now()]);
  if (r.t === 'sale' || r.t === 'col') await rebuild(r.d);
  return i.insertId;
}
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    await init();
    const qs = new URL(req.url, 'http://x'), [r, id] = qs.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean), m = req.method, b = req.body || {};
    if (r === 'status') return res.json({ setup: (await one('SELECT COUNT(*) c FROM users')).c === 0 });
    if (r === 'setup' && m === 'POST') {
      if ((await one('SELECT COUNT(*) c FROM users')).c > 0) throw E(403, 'Already set up');
      const [u, p] = cred(b);
      const i = await q("INSERT INTO users(username,pass_hash,role) VALUES(?,?,'admin')", [u, await bcrypt.hash(p, 10)]);
      return res.json({ token: sign({ id: i.insertId }) });
    }
    if (r === 'login' && m === 'POST') {
      const u = await one('SELECT * FROM users WHERE username=?', [String(b.username || '').trim()]);
      if (!u || !(await bcrypt.compare(String(b.password || ''), u.pass_hash))) throw E(401, 'Wrong username or password');
      return res.json({ token: sign(u) });
    }
    const me = await auth(req);
    if (r === 'me') return res.json(me);
    if (r === 'data') return res.json(await getData(Object.fromEntries(qs.searchParams), me));
    if (r === 'payments') {
      const ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || ''), p = Object.fromEntries(qs.searchParams);
      const rows = await q('SELECT d,opening,sales,paid,unpaid FROM payments WHERE d BETWEEN ? AND ? ORDER BY d', [ok(p.from) ? p.from : '1970-01-01', ok(p.to) ? p.to : '2999-12-31']);
      const last = await one('SELECT d,unpaid FROM payments ORDER BY d DESC LIMIT 1');
      return res.json({ rows: rows.map(x => ({ d: x.d, open: +x.opening, sales: +x.sales, paid: +x.paid, unpaid: +x.unpaid })), last: last ? { d: last.d, unpaid: +last.unpaid } : null });
    }
    if (r === 'reports') {
      adm(me);
      const ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || ''), p = Object.fromEntries(qs.searchParams);
      const from = ok(p.from) ? p.from : '1970-01-01', to = ok(p.to) ? p.to : '2999-12-31';
      const detail = await q("SELECT d,item_name n,SUM(qty) q,SUM(qty*cost) c,SUM(qty*price) g FROM tx WHERE t='sale' AND d BETWEEN ? AND ? GROUP BY d,item_name ORDER BY d,item_name", [from, to]);
      const daily = await q("SELECT d,SUM(CASE WHEN t='sale' THEN qty*price ELSE 0 END) s,SUM(CASE WHEN t='sale' THEN qty*cost ELSE 0 END) c,SUM(CASE WHEN t='exp' THEN amt ELSE 0 END) e,SUM(CASE WHEN t='hnd' THEN amt ELSE 0 END) h FROM tx WHERE d BETWEEN ? AND ? GROUP BY d ORDER BY d", [from, to]);
      const hl = await q("SELECT d,amt,item_name n,note FROM tx WHERE t='hnd' AND d BETWEEN ? AND ? ORDER BY d,ts", [from, to]);
      const el = await q("SELECT d,amt,item_name n,note FROM tx WHERE t='exp' AND d BETWEEN ? AND ? ORDER BY d,ts", [from, to]);
      const dl = await q("SELECT x.d,x.item_name n,x.qty,x.note,p.kind FROM tx x LEFT JOIN products p ON p.id=x.pid WHERE x.t='rcv' AND x.d BETWEEN ? AND ? ORDER BY x.d,x.ts", [from, to]);
      return res.json({ from, to, deliveries: dl.map(x => ({ d: x.d, name: x.n, qty: +x.qty, unit: x.kind === 'box' ? 'boxes' : 'pcs', supplier: x.note || '' })), handovers: hl.map(x => ({ d: x.d, amt: +x.amt, to: x.n, reason: x.note || '' })), expenses: el.map(x => ({ d: x.d, type: x.n, amt: +x.amt, note: x.note || '' })), detail: detail.map(x => ({ d: x.d, name: x.n, qty: +x.q, cost: +x.c, gross: +x.g })), daily: daily.map(x => ({ d: x.d, s: +x.s, c: +x.c, e: +x.e, h: +x.h })) });
    }
    if (r === 'tx') {
      if (m === 'PUT') {
        adm(me);
        const x = await one("SELECT * FROM tx WHERE id=? AND t='cnt'", [+id]), c = Number(b.amt);
        if (!x || !(c >= 0)) throw E(400, 'Bad count');
        const sys = await one("SELECT COALESCE(SUM(CASE t WHEN 'rcv' THEN qty WHEN 'cnt' THEN qty WHEN 'sale' THEN -IF(per>0,qty/per,qty) ELSE 0 END),0) s FROM tx WHERE pid=? AND id<>? AND ts<?", [x.pid, x.id, x.ts]);
        await q('UPDATE tx SET qty=?,amt=?,note=? WHERE id=?', [c - +sys.s, c, String(b.note || '').slice(0, 250), x.id]);
        return res.json({ ok: 1 });
      }
      if (m === 'POST') return res.json({ id: await addTx(b, me) });
      if (m === 'DELETE') { adm(me); const x = await one('SELECT t,d FROM tx WHERE id=?', [+id]); await q('DELETE FROM tx WHERE id=?', [+id]); if (x && (x.t === 'sale' || x.t === 'col')) await rebuild(x.d); return res.json({ ok: 1 }); }
    }
    if (r === 'users') {
      adm(me);
      if (m === 'POST') {
        const [u, p] = cred(b);
        try { await q("INSERT INTO users(username,pass_hash,role) VALUES(?,?,'sales')", [u, await bcrypt.hash(p, 10)]); } catch { throw E(400, 'Username already taken'); }
        return res.json({ ok: 1 });
      }
      if (m === 'DELETE') { await q("DELETE FROM users WHERE id=? AND role<>'admin'", [+id]); return res.json({ ok: 1 }); }
    }
    if (CFG[r]) {
      adm(me);
      const { c, f } = CFG[r], v = f(b);
      if (m !== 'DELETE') {
        if (r === 'packs' ? !(v[2] > 0 && v[3] > 0 && v[0] > 0 && v[1]) : !v[0]) throw E(400, 'Missing or invalid fields');
      }
      if (r === 'products' && m !== 'DELETE') {
        v[0] = v[0].replace(/\s+/g, ' ');
        if (await one('SELECT id FROM products WHERE LOWER(name)=LOWER(?) AND id<>?', [v[0], +id || 0])) throw E(400, 'A product with this name already exists');
      }
      if (m === 'POST') { await q(`INSERT INTO ${r}(${c.join(',')}) VALUES(${c.map(() => '?').join(',')})`, v); return res.json({ ok: 1 }); }
      if (m === 'PUT') { await q(`UPDATE ${r} SET ${c.map(x => x + '=?').join(',')} WHERE id=?`, [...v, +id]); return res.json({ ok: 1 }); }
      if (m === 'DELETE') {
        if (r === 'products') await q('DELETE FROM packs WHERE pid=?', [+id]);
        await q(`DELETE FROM ${r} WHERE id=?`, [+id]);
        return res.json({ ok: 1 });
      }
    }
    throw E(404, 'Not found');
  } catch (e) {
    if (!e.status) console.error(e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Server error' });
  }
};
