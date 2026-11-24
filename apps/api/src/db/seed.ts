/**
 * Synthetic demo data. Every person, company, GSTIN, address and number here is invented. Safe to run
 * repeatedly: it does nothing if the demo administrator already exists. All accounts use the password
 * Password123!.
 *
 * Stock is created through the same ledger rules the application uses (every on_hand change has a
 * stock_movements row), so the "ledger sums to stock level" invariant holds for seeded data too.
 */
import bcrypt from 'bcryptjs';
import type pg from 'pg';
import { pool } from './pool.js';
import { withTransaction } from './tx.js';

export const DEMO_PASSWORD = 'Password123!';
export const commissionFor = (lineTotal: number, rateBps: number) => Math.floor((lineTotal * rateBps + 5000) / 10000);

const OPERATORS = [
  { email: 'admin@marketsphere.test', name: 'Kavya Menon', role: 'marketplace_admin' },
  { email: 'support@marketsphere.test', name: 'Arjun Pillai', role: 'support_agent' },
  { email: 'warehouse.blr@marketsphere.test', name: 'Sunil Gowda', role: 'warehouse_operator', warehouses: ['BLR1', 'MUM1'] },
  { email: 'warehouse.del@marketsphere.test', name: 'Pooja Sharma', role: 'warehouse_operator', warehouses: ['DEL1'] },
];

const WAREHOUSES = [
  { code: 'BLR1', name: 'Bengaluru Fulfilment Centre', city: 'Bengaluru', pincode: '560001' },
  { code: 'DEL1', name: 'Delhi Fulfilment Centre', city: 'New Delhi', pincode: '110001' },
  { code: 'MUM1', name: 'Mumbai Fulfilment Centre', city: 'Mumbai', pincode: '400001' },
];

const CATEGORIES = [
  { slug: 'fashion', name: 'Fashion', rate: null },
  { slug: 'electronics', name: 'Electronics', rate: 800 },
  { slug: 'home-kitchen', name: 'Home & Kitchen', rate: null },
  { slug: 'sports-outdoors', name: 'Sports & Outdoors', rate: null },
  { slug: 'books-stationery', name: 'Books & Stationery', rate: 1200 },
];

const SELLERS = [
  {
    email: 'seller.urbanthreads@marketsphere.test',
    owner: 'Neha Kapoor',
    legal: 'Urban Threads Apparel Pvt Ltd (synthetic)',
    display: 'Urban Threads',
    slug: 'urban-threads',
    gstin: '29AAACU1234F1Z5',
    rate: 1200,
    status: 'approved',
  },
  {
    email: 'seller.techhaven@marketsphere.test',
    owner: 'Rahul Iyer',
    legal: 'TechHaven Gadgets LLP (synthetic)',
    display: 'TechHaven',
    slug: 'techhaven',
    gstin: '27AAFCT5678K1Z2',
    rate: 1000,
    status: 'approved',
  },
  {
    email: 'seller.homenest@marketsphere.test',
    owner: 'Farah Khan',
    legal: 'HomeNest Living Pvt Ltd (synthetic)',
    display: 'HomeNest',
    slug: 'homenest',
    gstin: '07AAHCH9012M1Z8',
    rate: 1000,
    status: 'approved',
  },
  {
    email: 'seller.trailpeak@marketsphere.test',
    owner: 'Vikram Rao',
    legal: 'TrailPeak Sports Co (synthetic)',
    display: 'TrailPeak',
    slug: 'trailpeak',
    gstin: '33AAJFT3456P1Z4',
    rate: 900,
    status: 'approved',
  },
  {
    email: 'seller.newbie@marketsphere.test',
    owner: 'Isha Batra',
    legal: 'Paper & Ink Studio (synthetic)',
    display: 'Paper & Ink',
    slug: 'paper-and-ink',
    gstin: '24AAKFP7890Q1Z6',
    rate: 1000,
    status: 'pending',
  },
];

type P = {
  seller: string;
  cat: string;
  title: string;
  brand: string;
  desc: string;
  skus: [code: string, price: number, attrs: Record<string, string>, stock: Record<string, number>][];
};
const PRODUCTS: P[] = [
  {
    seller: 'urban-threads',
    cat: 'fashion',
    title: 'Organic Cotton Crew T-Shirt',
    brand: 'Urban Threads',
    desc: 'Soft 180 gsm organic cotton tee with a relaxed fit.',
    skus: [
      ['UT-TEE-BLK-M', 69900, { color: 'Black', size: 'M' }, { BLR1: 40, DEL1: 25 }],
      ['UT-TEE-BLK-L', 69900, { color: 'Black', size: 'L' }, { BLR1: 30, DEL1: 20 }],
      ['UT-TEE-WHT-M', 69900, { color: 'White', size: 'M' }, { BLR1: 35 }],
    ],
  },
  {
    seller: 'urban-threads',
    cat: 'fashion',
    title: 'Slim Fit Stretch Denim Jeans',
    brand: 'Urban Threads',
    desc: 'Mid-rise stretch denim with a tapered leg.',
    skus: [
      ['UT-JEAN-32', 199900, { waist: '32', color: 'Indigo' }, { BLR1: 18, MUM1: 12 }],
      ['UT-JEAN-34', 199900, { waist: '34', color: 'Indigo' }, { BLR1: 14 }],
    ],
  },
  {
    seller: 'urban-threads',
    cat: 'fashion',
    title: 'Linen Blend Summer Shirt',
    brand: 'Urban Threads',
    desc: 'Breathable linen blend shirt for warm days.',
    skus: [
      ['UT-LIN-BLU-M', 149900, { color: 'Sky Blue', size: 'M' }, { DEL1: 22 }],
      ['UT-LIN-BEI-L', 149900, { color: 'Beige', size: 'L' }, { DEL1: 15 }],
    ],
  },
  {
    seller: 'urban-threads',
    cat: 'fashion',
    title: 'Everyday Canvas Sneakers',
    brand: 'Stride',
    desc: 'Lightweight canvas sneakers with a cushioned sole.',
    skus: [
      ['UT-SNK-WHT-9', 249900, { color: 'White', size: 'UK 9' }, { MUM1: 10 }],
      ['UT-SNK-WHT-10', 249900, { color: 'White', size: 'UK 10' }, { MUM1: 8 }],
    ],
  },
  {
    seller: 'urban-threads',
    cat: 'fashion',
    title: 'Merino Wool Beanie',
    brand: 'Urban Threads',
    desc: 'Warm, itch-free merino beanie.',
    skus: [['UT-BEANIE-GRY', 89900, { color: 'Grey' }, { DEL1: 2 }]],
  },
  {
    seller: 'techhaven',
    cat: 'electronics',
    title: 'Noise-Cancelling Wireless Headphones',
    brand: 'SonicWave',
    desc: 'Over-ear Bluetooth headphones with 30-hour battery and active noise cancellation.',
    skus: [
      ['TH-ANC-BLK', 799900, { color: 'Black' }, { BLR1: 12, DEL1: 8 }],
      ['TH-ANC-SLV', 829900, { color: 'Silver' }, { BLR1: 6 }],
    ],
  },
  {
    seller: 'techhaven',
    cat: 'electronics',
    title: 'Fast Charging Power Bank 20000 mAh',
    brand: 'VoltCore',
    desc: 'USB-C PD 22.5W power bank, charges two devices at once.',
    skus: [['TH-PB-20K', 249900, { capacity: '20000 mAh' }, { BLR1: 40, MUM1: 25 }]],
  },
  {
    seller: 'techhaven',
    cat: 'electronics',
    title: 'Mechanical Keyboard (Hot-Swappable)',
    brand: 'KeyForge',
    desc: '75% layout, hot-swappable switches, RGB backlight.',
    skus: [
      ['TH-KB-RED', 549900, { switches: 'Red linear' }, { BLR1: 9 }],
      ['TH-KB-BRN', 549900, { switches: 'Brown tactile' }, { BLR1: 7 }],
    ],
  },
  {
    seller: 'techhaven',
    cat: 'electronics',
    title: 'True Wireless Earbuds',
    brand: 'SonicWave',
    desc: 'Compact earbuds with touch controls and charging case.',
    skus: [
      ['TH-TWS-WHT', 299900, { color: 'White' }, { DEL1: 30 }],
      ['TH-TWS-BLK', 299900, { color: 'Black' }, { DEL1: 26 }],
    ],
  },
  {
    seller: 'techhaven',
    cat: 'electronics',
    title: '1080p Webcam with Microphone',
    brand: 'ClearView',
    desc: 'Full HD webcam with dual microphones and privacy shutter.',
    skus: [['TH-CAM-1080', 349900, {}, { MUM1: 15 }]],
  },
  {
    seller: 'techhaven',
    cat: 'electronics',
    title: 'Smart Fitness Band',
    brand: 'PulseFit',
    desc: 'Heart-rate, sleep and step tracking with 10-day battery.',
    skus: [['TH-BAND-BLK', 199900, { color: 'Black' }, { BLR1: 20 }]],
  },
  {
    seller: 'techhaven',
    cat: 'electronics',
    title: 'Limited Edition Retro Game Console',
    brand: 'PixelBox',
    desc: 'Collector edition handheld console. Only one unit left in stock!',
    skus: [['TH-RETRO-LTD', 1299900, { edition: 'Collector' }, { BLR1: 1 }]],
  },
  {
    seller: 'homenest',
    cat: 'home-kitchen',
    title: 'Cast Iron Skillet 26 cm',
    brand: 'HomeNest',
    desc: 'Pre-seasoned cast iron skillet for stovetop and oven.',
    skus: [['HN-SKILLET-26', 189900, { size: '26 cm' }, { DEL1: 20, MUM1: 10 }]],
  },
  {
    seller: 'homenest',
    cat: 'home-kitchen',
    title: 'Ceramic Dinner Set (16 pieces)',
    brand: 'HomeNest',
    desc: 'Matte glazed stoneware for four people.',
    skus: [
      ['HN-DINNER-16-SAGE', 459900, { color: 'Sage' }, { DEL1: 8 }],
      ['HN-DINNER-16-SAND', 459900, { color: 'Sand' }, { DEL1: 6 }],
    ],
  },
  {
    seller: 'homenest',
    cat: 'home-kitchen',
    title: 'Brass Desk Lamp',
    brand: 'Lumen & Co',
    desc: 'Adjustable brass desk lamp with warm LED bulb.',
    skus: [['HN-LAMP-BRASS', 329900, { finish: 'Brass' }, { MUM1: 5 }]],
  },
  {
    seller: 'homenest',
    cat: 'home-kitchen',
    title: 'Cotton Bedsheet Set (Queen)',
    brand: 'HomeNest',
    desc: '300 TC cotton bedsheet with two pillow covers.',
    skus: [
      ['HN-SHEET-Q-WHT', 159900, { color: 'White', size: 'Queen' }, { BLR1: 25 }],
      ['HN-SHEET-Q-GRY', 159900, { color: 'Grey', size: 'Queen' }, { BLR1: 18 }],
    ],
  },
  {
    seller: 'homenest',
    cat: 'home-kitchen',
    title: 'Glass Storage Jars (Set of 6)',
    brand: 'HomeNest',
    desc: 'Airtight borosilicate jars with bamboo lids.',
    skus: [['HN-JARS-6', 129900, {}, { DEL1: 30 }]],
  },
  {
    seller: 'homenest',
    cat: 'home-kitchen',
    title: 'Pour-Over Coffee Kit',
    brand: 'BrewLab',
    desc: 'Glass dripper, carafe and 50 filters.',
    skus: [['HN-POUROVER', 219900, {}, { MUM1: 12 }]],
  },
  {
    seller: 'trailpeak',
    cat: 'sports-outdoors',
    title: 'Ultralight Trekking Backpack 40L',
    brand: 'TrailPeak',
    desc: 'Water-resistant 40 L pack with ventilated back panel.',
    skus: [
      ['TP-PACK-40-GRN', 349900, { color: 'Forest Green' }, { DEL1: 14 }],
      ['TP-PACK-40-BLK', 349900, { color: 'Black' }, { DEL1: 10 }],
    ],
  },
  {
    seller: 'trailpeak',
    cat: 'sports-outdoors',
    title: 'Insulated Steel Water Bottle 1L',
    brand: 'TrailPeak',
    desc: 'Keeps drinks cold for 24 h and hot for 12 h.',
    skus: [['TP-BOTTLE-1L', 99900, { volume: '1 L' }, { BLR1: 50, DEL1: 40 }]],
  },
  {
    seller: 'trailpeak',
    cat: 'sports-outdoors',
    title: 'Yoga Mat 6 mm',
    brand: 'FlowFit',
    desc: 'Non-slip TPE yoga mat with carry strap.',
    skus: [
      ['TP-YOGA-6-PUR', 129900, { color: 'Purple' }, { BLR1: 22 }],
      ['TP-YOGA-6-TEA', 129900, { color: 'Teal' }, { BLR1: 19 }],
    ],
  },
  {
    seller: 'trailpeak',
    cat: 'sports-outdoors',
    title: 'Adjustable Dumbbell Pair 10 kg',
    brand: 'IronCore',
    desc: 'Pair of adjustable dumbbells, 2.5–10 kg each.',
    skus: [['TP-DUMB-10', 399900, { weight: '2 x 10 kg' }, { MUM1: 6 }]],
  },
  {
    seller: 'trailpeak',
    cat: 'sports-outdoors',
    title: 'Running Shoes (Neutral)',
    brand: 'Stride',
    desc: 'Breathable mesh running shoes with responsive foam.',
    skus: [
      ['TP-RUN-8', 449900, { size: 'UK 8' }, { DEL1: 9 }],
      ['TP-RUN-9', 449900, { size: 'UK 9' }, { DEL1: 11 }],
    ],
  },
];

const CUSTOMERS = [
  { email: 'asha@marketsphere.test', name: 'Asha Kapoor', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
  { email: 'ravi@marketsphere.test', name: 'Ravi Shankar', city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' },
  { email: 'meera@marketsphere.test', name: 'Meera Joshi', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' },
];
const GIVEN = [
  'Aarav',
  'Diya',
  'Kabir',
  'Ananya',
  'Vivaan',
  'Ishita',
  'Rohan',
  'Sara',
  'Aditya',
  'Tara',
  'Nikhil',
  'Priya',
  'Yash',
  'Zoya',
  'Karan',
  'Riya',
];
const FAMILY = ['Sharma', 'Verma', 'Nair', 'Reddy', 'Das', 'Gupta', 'Iyer', 'Mehta', 'Bose', 'Chopra', 'Kulkarni', 'Saxena'];
const CITIES = [
  ['Bengaluru', 'Karnataka', '560034'],
  ['Mumbai', 'Maharashtra', '400050'],
  ['Hyderabad', 'Telangana', '500081'],
  ['Kolkata', 'West Bengal', '700019'],
  ['Delhi', 'Delhi', '110017'],
  ['Pune', 'Maharashtra', '411014'],
] as const;

/** Small deterministic PRNG so the synthetic data is the same on every machine. */
function prng(seed: number) {
  let s = seed;
  return () => (s = (s * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
}

const addr = (name: string, city: string, state: string, pincode: string, n: number) => ({
  name,
  line1: `${10 + (n % 80)} Synthetic Street`,
  city,
  state,
  pincode,
  phone: `+9198${String(10000000 + n).slice(0, 8)}`,
});

async function move(
  db: pg.PoolClient,
  skuId: string,
  whId: string,
  kind: string,
  onHand: number,
  reserved: number,
  key: string,
  ref?: string,
) {
  await db.query(
    `INSERT INTO stock_movements (sku_id, warehouse_id, kind, on_hand_delta, reserved_delta, reference_type, reference_id, idempotency_key, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'seed data')`,
    [skuId, whId, kind, onHand, reserved, ref ? 'order' : 'seed', ref ?? null, key],
  );
  const upd = await db.query(
    'UPDATE stock_levels SET on_hand = on_hand + $3, reserved = reserved + $4 WHERE sku_id = $1 AND warehouse_id = $2',
    [skuId, whId, onHand, reserved],
  );
  if (!upd.rowCount)
    await db.query('INSERT INTO stock_levels (sku_id, warehouse_id, on_hand, reserved) VALUES ($1, $2, $3, $4)', [
      skuId,
      whId,
      onHand,
      reserved,
    ]);
}

export async function seed() {
  const existing = await pool.query(`SELECT 1 FROM users WHERE email = 'admin@marketsphere.test'`);
  if (existing.rowCount) return { skipped: true };
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const rand = prng(42);

  return withTransaction(async (db) => {
    const wh = new Map<string, string>();
    for (const w of WAREHOUSES)
      wh.set(
        w.code,
        (
          await db.query('INSERT INTO warehouses (code, name, city, pincode) VALUES ($1,$2,$3,$4) RETURNING id', [
            w.code,
            w.name,
            w.city,
            w.pincode,
          ])
        ).rows[0].id,
      );
    const cat = new Map<string, string>();
    for (const c of CATEGORIES)
      cat.set(
        c.slug,
        (
          await db.query('INSERT INTO categories (slug, name, commission_rate_bps) VALUES ($1,$2,$3) RETURNING id', [
            c.slug,
            c.name,
            c.rate,
          ])
        ).rows[0].id,
      );

    for (const o of OPERATORS) {
      const u = await db.query(
        'INSERT INTO users (email, full_name, password_hash, role, mfa_enabled) VALUES ($1,$2,$3,$4,true) RETURNING id',
        [o.email, o.name, hash, o.role],
      );
      for (const w of o.warehouses ?? [])
        await db.query('INSERT INTO warehouse_staff (warehouse_id, user_id) VALUES ($1,$2)', [wh.get(w), u.rows[0].id]);
    }
    const sellerIds = new Map<string, { id: string; rate: number; owner: string }>();
    for (const s of SELLERS) {
      const u = await db.query(`INSERT INTO users (email, full_name, password_hash, role) VALUES ($1,$2,$3,'seller') RETURNING id`, [
        s.email,
        s.owner,
        hash,
      ]);
      const r = await db.query(
        `INSERT INTO sellers (owner_user_id, legal_name, display_name, slug, gstin, support_email, payout_account_last4, status, commission_rate_bps, approved_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'4321',$7,$8,CASE WHEN $7 = 'approved' THEN now() - interval '120 days' END, now() - interval '150 days') RETURNING id`,
        [u.rows[0].id, s.legal, s.display, s.slug, s.gstin, s.email, s.status, s.rate],
      );
      sellerIds.set(s.slug, { id: r.rows[0].id, rate: s.rate, owner: u.rows[0].id });
    }
    const customers: { id: string; name: string; address: ReturnType<typeof addr> }[] = [];
    for (const [i, c] of CUSTOMERS.entries()) {
      const u = await db.query(
        `INSERT INTO users (email, full_name, phone, password_hash, role) VALUES ($1,$2,$3,$4,'customer') RETURNING id`,
        [c.email, c.name, `+91980000010${i}`, hash],
      );
      customers.push({ id: u.rows[0].id, name: c.name, address: addr(c.name, c.city, c.state, c.pincode, i) });
    }
    for (let i = 0; i < 40; i++) {
      const name = `${GIVEN[i % GIVEN.length]} ${FAMILY[(i * 7) % FAMILY.length]}`;
      const [city, state, pin] = CITIES[i % CITIES.length]!;
      const u = await db.query(
        `INSERT INTO users (email, full_name, password_hash, role, created_at) VALUES ($1,$2,$3,'customer', now() - interval '100 days') RETURNING id`,
        [`customer${String(i + 1).padStart(2, '0')}@marketsphere.test`, name, hash],
      );
      customers.push({ id: u.rows[0].id, name, address: addr(name, city, state, pin, i + 10) });
    }

    // Catalog and opening stock (receive movements).
    interface SkuInfo {
      id: string;
      code: string;
      price: number;
      productId: string;
      title: string;
      sellerSlug: string;
      rate: number;
      warehouses: string[];
    }
    const skus: SkuInfo[] = [];
    for (const [pi, p] of PRODUCTS.entries()) {
      const seller = sellerIds.get(p.seller)!;
      const slug = p.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      const prod = await db.query(
        `INSERT INTO products (seller_id, category_id, title, slug, brand, description, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,'active', now() - make_interval(days => $7)) RETURNING id`,
        [seller.id, cat.get(p.cat), p.title, slug, p.brand, p.desc, 140 - pi * 3],
      );
      const catRate = CATEGORIES.find((c) => c.slug === p.cat)!.rate;
      for (const [code, price, attrs, stock] of p.skus) {
        const k = await db.query(
          `INSERT INTO skus (product_id, seller_id, sku_code, attributes, price_cents, compare_at_cents) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [prod.rows[0].id, seller.id, code, JSON.stringify(attrs), price, pi % 4 === 0 ? Math.round(price * 1.25) : null],
        );
        await db.query(`INSERT INTO price_changes (sku_id, new_cents, source) VALUES ($1,$2,'seed')`, [k.rows[0].id, price]);
        for (const [w, qty] of Object.entries(stock))
          await move(db, k.rows[0].id, wh.get(w)!, 'receive', qty, 0, `seed-receive:${code}:${w}`);
        skus.push({
          id: k.rows[0].id,
          code,
          price,
          productId: prod.rows[0].id,
          title: p.title,
          sellerSlug: p.seller,
          rate: catRate ?? seller.rate,
          warehouses: Object.keys(stock),
        });
      }
    }
    // A product from the pending seller stays invisible until approval.
    const pending = sellerIds.get('paper-and-ink')!;
    const pp = await db.query(
      `INSERT INTO products (seller_id, category_id, title, slug, description, status) VALUES ($1,$2,'Handmade Recycled Paper Notebook','handmade-recycled-paper-notebook','A5, 120 pages.','draft') RETURNING id`,
      [pending.id, cat.get('books-stationery')],
    );
    await db.query(`INSERT INTO skus (product_id, seller_id, sku_code, price_cents) VALUES ($1,$2,'PI-NOTE-A5',34900)`, [
      pp.rows[0].id,
      pending.id,
    ]);

    // Discounts.
    const admin = (await db.query(`SELECT id FROM users WHERE email = 'admin@marketsphere.test'`)).rows[0].id;
    await db.query(
      `INSERT INTO discounts (code, description, seller_id, kind, value, min_subtotal_cents, max_discount_cents, max_redemptions, per_customer_limit, created_by) VALUES
        ('WELCOME10', '10% off your first order (max ₹200)', NULL, 'percent', 1000, 50000, 20000, NULL, 1, $1),
        ('FREESHIP', 'Free shipping on orders over ₹299', NULL, 'free_shipping', 0, 29900, NULL, NULL, 5, $1),
        ('TECH500', '₹500 off TechHaven orders over ₹5,000', $2, 'fixed', 50000, 500000, NULL, 100, 1, $3),
        ('FLASH1', 'Flash deal: 50% off, one use only', NULL, 'percent', 5000, 0, 100000, 1, 1, $1)`,
      [admin, sellerIds.get('techhaven')!.id, sellerIds.get('techhaven')!.owner],
    );

    // ~60 days of order history: paid, shipped, delivered; plus browsing events for recommendations.
    const shippable = skus.filter((s) => s.code !== 'TH-RETRO-LTD' && s.code !== 'UT-BEANIE-GRY');
    let orderCount = 0;
    const deliveredItems: { itemId: string; customer: string; productId: string; seller: string; daysAgo: number }[] = [];
    for (let n = 0; n < 90; n++) {
      const cust = customers[3 + Math.floor(rand() * 40)]!;
      const daysAgo = 2 + Math.floor(rand() * 58);
      const picks = [
        ...new Set([
          shippable[Math.floor(rand() * shippable.length)]!,
          ...(rand() < 0.4 ? [shippable[Math.floor(rand() * shippable.length)]!] : []),
        ]),
      ];
      const lines = picks.map((s) => ({ s, qty: 1 + (rand() < 0.15 ? 1 : 0) }));
      const subtotal = lines.reduce((t, l) => t + l.s.price * l.qty, 0);
      const bySeller = new Map<string, typeof lines>();
      for (const l of lines) bySeller.set(l.s.sellerSlug, [...(bySeller.get(l.s.sellerSlug) ?? []), l]);
      const shipping = [...bySeller.values()].reduce((t, ls) => t + (ls.reduce((x, l) => x + l.s.price * l.qty, 0) >= 49900 ? 0 : 4900), 0);
      const o = await db.query(
        `INSERT INTO orders (customer_id, status, checkout_key, shipping_address, subtotal_cents, shipping_cents, total_cents, payment_expires_at, paid_at, created_at, updated_at)
         VALUES ($1, 'completed', $2, $3, $4, $5, $6, now() - make_interval(days => $7), now() - make_interval(days => $7), now() - make_interval(days => $7), now() - make_interval(days => $7)) RETURNING id`,
        [cust.id, `seed-order-${n}`, JSON.stringify(cust.address), subtotal, shipping, subtotal + shipping, daysAgo],
      );
      orderCount++;
      for (const [sellerSlug, ls] of bySeller) {
        const seller = sellerIds.get(sellerSlug)!;
        const sub = ls.reduce((x, l) => x + l.s.price * l.qty, 0);
        const comm = ls.reduce((x, l) => x + commissionFor(l.s.price * l.qty, l.s.rate), 0);
        const so = await db.query(
          `INSERT INTO seller_orders (order_id, seller_id, status, subtotal_cents, commission_cents, created_at) VALUES ($1,$2,'delivered',$3,$4, now() - make_interval(days => $5)) RETURNING id`,
          [o.rows[0].id, seller.id, sub, comm, daysAgo],
        );
        const whCode = ls[0]!.s.warehouses[0]!;
        const sh = await db.query(
          `INSERT INTO shipments (seller_order_id, order_id, warehouse_id, provider_shipment_id, tracking_number, status, last_event_seq, idempotency_key, created_at, updated_at, delivered_at)
           VALUES ($1,$2,$3,$4,$5,'delivered',3,$6, now() - make_interval(days => $7), now() - make_interval(days => $8), now() - make_interval(days => $8)) RETURNING id`,
          [
            so.rows[0].id,
            o.rows[0].id,
            wh.get(whCode),
            `ship_seed_${n}_${sellerSlug}`,
            `SS${String(700000 + n * 10 + [...bySeller.keys()].indexOf(sellerSlug)).padStart(8, '0')}IN`,
            `seed-ship-${n}-${sellerSlug}`,
            daysAgo,
            Math.max(daysAgo - 3, 0),
          ],
        );
        for (const [seq, st] of ['label_created', 'in_transit', 'delivered'].entries())
          await db.query(
            `INSERT INTO shipment_events (shipment_id, seq, status, description, occurred_at) VALUES ($1,$2,$3,$4, now() - make_interval(days => $5))`,
            [sh.rows[0].id, seq + 1, st, `Seed: ${st.replace('_', ' ')}`, Math.max(daysAgo - seq, 0)],
          );
        for (const l of ls) {
          const w = wh.get(l.s.warehouses.includes(whCode) ? whCode : l.s.warehouses[0]!)!;
          const it = await db.query(
            `INSERT INTO order_items (order_id, seller_order_id, seller_id, sku_id, warehouse_id, product_title, sku_code, quantity, unit_price_cents, line_total_cents, commission_rate_bps, commission_cents, shipped_qty)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$8) RETURNING id`,
            [
              o.rows[0].id,
              so.rows[0].id,
              seller.id,
              l.s.id,
              w,
              l.s.title,
              l.s.code,
              l.qty,
              l.s.price,
              l.s.price * l.qty,
              l.s.rate,
              commissionFor(l.s.price * l.qty, l.s.rate),
            ],
          );
          // Received stock first so the history is consistent, then the sale leaves on_hand.
          await move(db, l.s.id, w, 'receive', l.qty, 0, `seed-restock:${it.rows[0].id}`);
          await move(db, l.s.id, w, 'reserve', 0, l.qty, `seed-reserve:${it.rows[0].id}`, o.rows[0].id);
          await move(db, l.s.id, w, 'commit', -l.qty, -l.qty, `seed-commit:${it.rows[0].id}`, o.rows[0].id);
          await db.query(`INSERT INTO shipment_items (shipment_id, order_item_id, quantity) VALUES ($1,$2,$3)`, [
            sh.rows[0].id,
            it.rows[0].id,
            l.qty,
          ]);
          await db.query(
            `INSERT INTO reservations (order_id, order_item_id, sku_id, warehouse_id, quantity, status, expires_at, closed_at, created_at) VALUES ($1,$2,$3,$4,$5,'committed', now() - make_interval(days => $6), now() - make_interval(days => $6), now() - make_interval(days => $6))`,
            [o.rows[0].id, it.rows[0].id, l.s.id, w, l.qty, daysAgo],
          );
          await db.query(
            `INSERT INTO product_events (user_id, product_id, kind, created_at) VALUES ($1,$2,'purchase', now() - make_interval(days => $3))`,
            [cust.id, l.s.productId, daysAgo],
          );
          deliveredItems.push({ itemId: it.rows[0].id, customer: cust.id, productId: l.s.productId, seller: seller.id, daysAgo });
        }
      }
      const total = subtotal + shipping;
      await db.query(
        `INSERT INTO payments (order_id, provider_payment_id, amount_cents, status, succeeded_at, created_at) VALUES ($1,$2,$3,'succeeded', now() - make_interval(days => $4), now() - make_interval(days => $4))`,
        [o.rows[0].id, `pi_seed_${n}`, total, daysAgo],
      );
    }
    // Browsing signals (co-views) for the recommender.
    const productIds = [...new Set(skus.map((s) => s.productId))];
    for (let i = 0; i < 600; i++) {
      const cust = customers[3 + Math.floor(rand() * 40)]!;
      const base = Math.floor(rand() * productIds.length);
      for (const off of [0, 1, rand() < 0.5 ? 2 : 0]) {
        await db.query(
          `INSERT INTO product_events (user_id, product_id, kind, created_at) VALUES ($1,$2,$3, now() - make_interval(days => $4))`,
          [cust.id, productIds[(base + off) % productIds.length], rand() < 0.2 ? 'add_to_cart' : 'view', Math.floor(rand() * 60)],
        );
      }
    }
    // Reviews from delivered purchases.
    const titles = ['Great value', 'Exactly as described', 'Good, but delivery was slow', 'Love it', 'Decent quality'];
    for (const [i, d] of deliveredItems.slice(0, 45).entries()) {
      const rating = [5, 4, 5, 3, 4, 5, 2, 4][i % 8]!;
      await db.query(
        `INSERT INTO reviews (product_id, order_item_id, customer_id, rating, title, body, created_at) VALUES ($1,$2,$3,$4,$5,$6, now() - make_interval(days => $7)) ON CONFLICT DO NOTHING`,
        [
          d.productId,
          d.itemId,
          d.customer,
          rating,
          titles[i % titles.length],
          'Synthetic review text written for the demo. Works as expected.',
          Math.max(d.daysAgo - 4, 0),
        ],
      );
    }
    await db.query(
      `UPDATE products p SET rating_avg = r.a, rating_count = r.n FROM (SELECT product_id, round(avg(rating)::numeric, 2) a, count(*)::int n FROM reviews GROUP BY product_id) r WHERE r.product_id = p.id`,
    );

    // Asha: a delivered order (review/return possible) and an order in transit.
    const asha = customers[0]!;
    const lamp = skus.find((s) => s.code === 'HN-POUROVER')!;
    const tee = skus.find((s) => s.code === 'UT-TEE-BLK-M')!;
    for (const [k, s, status, days] of [
      ['seed-asha-1', lamp, 'delivered', 6],
      ['seed-asha-2', tee, 'in_transit', 1],
    ] as const) {
      const seller = sellerIds.get(s.sellerSlug)!;
      const total = s.price + (s.price >= 49900 ? 0 : 4900);
      const o = await db.query(
        `INSERT INTO orders (customer_id, status, checkout_key, shipping_address, subtotal_cents, shipping_cents, total_cents, payment_expires_at, paid_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(days => $8), now() - make_interval(days => $8), now() - make_interval(days => $8)) RETURNING id`,
        [asha.id, status === 'delivered' ? 'completed' : 'paid', k, JSON.stringify(asha.address), s.price, total - s.price, total, days],
      );
      const so = await db.query(
        `INSERT INTO seller_orders (order_id, seller_id, status, subtotal_cents, commission_cents) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [o.rows[0].id, seller.id, status === 'delivered' ? 'delivered' : 'shipped', s.price, commissionFor(s.price, s.rate)],
      );
      const w = wh.get(s.warehouses[0]!)!;
      const it = await db.query(
        `INSERT INTO order_items (order_id, seller_order_id, seller_id, sku_id, warehouse_id, product_title, sku_code, quantity, unit_price_cents, line_total_cents, commission_rate_bps, commission_cents, shipped_qty)
         VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$8,$9,$10,1) RETURNING id`,
        [o.rows[0].id, so.rows[0].id, seller.id, s.id, w, s.title, s.code, s.price, s.rate, commissionFor(s.price, s.rate)],
      );
      await move(db, s.id, w, 'receive', 1, 0, `seed-restock:${it.rows[0].id}`);
      await move(db, s.id, w, 'reserve', 0, 1, `seed-reserve:${it.rows[0].id}`, o.rows[0].id);
      await move(db, s.id, w, 'commit', -1, -1, `seed-commit:${it.rows[0].id}`, o.rows[0].id);
      await db.query(
        `INSERT INTO reservations (order_id, order_item_id, sku_id, warehouse_id, quantity, status, expires_at, closed_at) VALUES ($1,$2,$3,$4,1,'committed', now(), now())`,
        [o.rows[0].id, it.rows[0].id, s.id, w],
      );
      const sh = await db.query(
        `INSERT INTO shipments (seller_order_id, order_id, warehouse_id, provider_shipment_id, tracking_number, status, last_event_seq, idempotency_key, delivered_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $6 = 'delivered' THEN now() - interval '2 days' END) RETURNING id`,
        [
          so.rows[0].id,
          o.rows[0].id,
          w,
          `ship_seed_${k}`,
          `SS${k === 'seed-asha-1' ? '00901234' : '00905678'}IN`,
          status,
          status === 'delivered' ? 3 : 2,
          `seed-ship-${k}`,
        ],
      );
      await db.query('INSERT INTO shipment_items (shipment_id, order_item_id, quantity) VALUES ($1,$2,1)', [sh.rows[0].id, it.rows[0].id]);
      const evs = status === 'delivered' ? ['label_created', 'in_transit', 'delivered'] : ['label_created', 'in_transit'];
      for (const [i, st] of evs.entries())
        await db.query(
          `INSERT INTO shipment_events (shipment_id, seq, status, description, occurred_at) VALUES ($1,$2,$3,$4, now() - make_interval(days => $5))`,
          [sh.rows[0].id, i + 1, st, `Seed: ${st.replace('_', ' ')}`, Math.max(days - i - 1, 0)],
        );
      await db.query(
        `INSERT INTO payments (order_id, provider_payment_id, amount_cents, status, succeeded_at) VALUES ($1,$2,$3,'succeeded', now() - make_interval(days => $4))`,
        [o.rows[0].id, `pi_seed_${k}`, total, days],
      );
    }

    // Support: one open question and one escalated dispute.
    const anyOrder = (await db.query(`SELECT id, customer_id FROM orders WHERE checkout_key = 'seed-order-3'`)).rows[0];
    const q = await db.query(
      `INSERT INTO support_cases (kind, order_id, customer_id, subject, status) VALUES ('delivery', $1, $2, 'Where is my parcel?', 'open') RETURNING id`,
      [anyOrder.id, anyOrder.customer_id],
    );
    await db.query(
      `INSERT INTO support_messages (case_id, author_id, body) VALUES ($1,$2,'Tracking has not updated for two days. Can you check? (synthetic)')`,
      [q.rows[0].id, anyOrder.customer_id],
    );
    const disp = (await db.query(`SELECT id, customer_id FROM orders WHERE checkout_key = 'seed-order-7'`)).rows[0];
    const d = await db.query(
      `INSERT INTO support_cases (kind, order_id, customer_id, subject, status) VALUES ('dispute', $1, $2, 'Item arrived damaged, seller declined return', 'escalated') RETURNING id`,
      [disp.id, disp.customer_id],
    );
    await db.query(
      `INSERT INTO support_messages (case_id, author_id, body) VALUES ($1,$2,'The box was crushed and the item is scratched. (synthetic)')`,
      [d.rows[0].id, disp.customer_id],
    );

    return { orders: orderCount + 2, products: PRODUCTS.length + 1, skus: skus.length + 1, customers: customers.length };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  seed()
    .then((r) => {
      console.log(JSON.stringify(r));
      return pool.end();
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
