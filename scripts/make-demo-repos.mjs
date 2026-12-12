// Creates two demo git repositories (with bare "remotes" so push is real) under .data/demo
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.data', 'demo');
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', ...a], { cwd, encoding: 'utf8' }).trim();

const repos = {
  'tiny-shop': {
    'package.json': { name: 'tiny-shop', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } },
    'README.md': '# tiny-shop\nA minimal shopping cart library: cart, pricing rules and inventory.\n',
    'src/pricing.js': `export function calculateTax(amount, rate = 0.08) {\n  if (amount < 0) throw new RangeError('amount must be >= 0');\n  return Math.round(amount * rate * 100) / 100;\n}\n\nexport function applyDiscount(total, code) {\n  const codes = { SAVE10: 0.1, SAVE20: 0.2 };\n  const pct = codes[code] ?? 0;\n  return Math.round(total * (1 - pct) * 100) / 100;\n}\n`,
    'src/inventory.js': `export class Inventory {\n  constructor(stock = {}) { this.stock = { ...stock }; }\n  available(sku) { return this.stock[sku] ?? 0; }\n  reserve(sku, qty) {\n    if (qty <= 0) throw new RangeError('qty must be positive');\n    if (this.available(sku) < qty) throw new Error('insufficient stock for ' + sku);\n    this.stock[sku] -= qty;\n  }\n}\n`,
    'src/cart.js': `import { applyDiscount, calculateTax } from './pricing.js';\nimport { Inventory } from './inventory.js';\n\nexport class Cart {\n  constructor(inventory = new Inventory()) { this.items = []; this.inventory = inventory; this.discountCode = null; }\n  add(sku, price, qty = 1) {\n    this.inventory.reserve(sku, qty);\n    this.items.push({ sku, price, qty });\n  }\n  subtotal() { return this.items.reduce((sum, i) => sum + i.price * i.qty, 0); }\n  total() {\n    const discounted = applyDiscount(this.subtotal(), this.discountCode);\n    return Math.round((discounted + calculateTax(discounted)) * 100) / 100;\n  }\n}\n`,
    'src/index.js': `export { Cart } from './cart.js';\nexport { Inventory } from './inventory.js';\nexport { applyDiscount, calculateTax } from './pricing.js';\n`,
    'test/pricing.test.js': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { applyDiscount, calculateTax } from '../src/pricing.js';\n\ntest('applyDiscount applies SAVE10', () => assert.equal(applyDiscount(100, 'SAVE10'), 90));\ntest('applyDiscount ignores unknown codes', () => assert.equal(applyDiscount(100, 'NOPE'), 100));\ntest('calculateTax rejects negatives', () => assert.throws(() => calculateTax(-1), RangeError));\n`,
    'test/cart.test.js': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { Cart } from '../src/cart.js';\nimport { Inventory } from '../src/inventory.js';\n\ntest('cart total includes tax', () => {\n  const cart = new Cart(new Inventory({ A: 10 }));\n  cart.add('A', 10, 2);\n  assert.equal(cart.subtotal(), 20);\n  assert.equal(cart.total(), 21.6);\n});\n`,
  },
  'notes-service': {
    'package.json': { name: 'notes-service', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } },
    'README.md': '# notes-service\nIn-memory notes store with a tiny HTTP handler.\n',
    'src/store.js': `export class NoteStore {\n  constructor() { this.notes = new Map(); this.nextId = 1; }\n  create(title, body = '') {\n    if (!title || !title.trim()) throw new Error('title is required');\n    const note = { id: this.nextId++, title: title.trim(), body, createdAt: new Date().toISOString() };\n    this.notes.set(note.id, note);\n    return note;\n  }\n  get(id) { return this.notes.get(id) ?? null; }\n  list() { return [...this.notes.values()]; }\n  remove(id) { return this.notes.delete(id); }\n}\n`,
    'src/handlers.js': `import { NoteStore } from './store.js';\n\nexport const store = new NoteStore();\n\nexport function handleCreate(payload) {\n  try { return { status: 201, body: store.create(payload.title, payload.body) }; }\n  catch (e) { return { status: 400, body: { error: e.message } }; }\n}\n\nexport function handleList() { return { status: 200, body: store.list() }; }\n\nexport function handleGet(id) {\n  const note = store.get(Number(id));\n  return note ? { status: 200, body: note } : { status: 404, body: { error: 'not found' } };\n}\n`,
    'test/store.test.js': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { NoteStore } from '../src/store.js';\n\ntest('create requires a title', () => assert.throws(() => new NoteStore().create('  ')));\ntest('create then get', () => { const s = new NoteStore(); const n = s.create('hi'); assert.equal(s.get(n.id).title, 'hi'); });\n`,
  },
};

fs.rmSync(root, { recursive: true, force: true });
for (const [name, files] of Object.entries(repos)) {
  const dir = path.join(root, name); const remote = path.join(root, `${name}.git`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  for (const [p, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), typeof c === 'string' ? c : JSON.stringify(c, null, 2) + '\n'); }
  git(dir, 'add', '-A'); git(dir, 'commit', '-m', 'Initial commit');
  git(root, 'init', '--bare', '-b', 'main', remote);
  git(dir, 'remote', 'add', 'origin', remote); git(dir, 'push', '-u', 'origin', 'main');
  console.log(`${name}: ${dir}`);
}
