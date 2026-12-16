// خادم محاسب أونلاين على Cloudflare Workers + D1 (مجاني بلا بطاقة).
// نفس مسارات خادم Dart: العميل يرسل ويفعّل، والمدير يدير.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const now = () => new Date().toISOString();
const id = (p) => `${p}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
const s = (v) => (v ?? '').toString().trim();

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randCode(groups = 4, len = 4) {
  const bytes = crypto.getRandomValues(new Uint8Array(groups * len));
  let out = [];
  for (let g = 0; g < groups; g++) {
    let part = '';
    for (let i = 0; i < len; i++) part += ALPHABET[bytes[g * len + i] % ALPHABET.length];
    out.push(part);
  }
  return out.join('-');
}
const normalize = (code) => s(code).toUpperCase().replace(/[^A-Z0-9]/g, '');
const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS',
  },
});
const err = (status, error) => json(status, { success: false, error });

// رمز جهاز العميل DEV-XXXX-XXXX: يُحفظ مع طلب الترخيص فيولّد
// الاعتماد رقمًا مربوطًا بذلك الجهاز فقط.
const normalizeDeviceCode = (v) => {
  const clean = s(v).toUpperCase().replace(/[^0-9A-Z]/g, '');
  const body = clean.startsWith('DEV') ? clean.slice(3) : clean;
  if (!/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/.test(body)) return '';
  return `DEV-${body.slice(0, 4)}-${body.slice(4, 8)}`;
};
let deviceColumnReady = false;
async function ensureDeviceColumn(db) {
  if (deviceColumnReady) return;
  try {
    await db.prepare('ALTER TABLE license_requests ADD COLUMN device_code TEXT').run();
  } catch (_) { /* العمود موجود أصلًا */ }
  deviceColumnReady = true;
}

async function isAdmin(req, env) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  const row = await env.DB.prepare(
    'SELECT token FROM admin_sessions WHERE token=? AND expires_at>?')
    .bind(auth.slice(7), now()).first();
  return !!row;
}

async function updatesInfo(env, current) {
  const rows = await env.DB.prepare(
    "SELECT key,value FROM server_settings WHERE key IN ('latest_version','update_url','update_notes')").all();
  const m = Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
  const latest = m.latest_version || '';
  return {
    success: true, currentVersion: current, latestVersion: latest,
    updateAvailable: !!latest && !!current && latest !== current,
    updateUrl: m.update_url || '', notes: m.update_notes || '',
  };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === 'OPTIONS') return json(204, {});
    const db0 = env.DB;
    if (path.includes('license-requests')) await ensureDeviceColumn(db0);
    let body = {};
    if (req.method === 'POST' || req.method === 'PATCH') {
      try { body = await req.json(); } catch { return err(400, 'بيانات غير صالحة'); }
    }
    const db = env.DB;

    if (path === '/health') return json(200, { success: true, service: 'muhasib-online-cloudflare' });

    // ---- العميل ----
    if (path === '/api/online/inquiries' && req.method === 'POST') {
      if (!s(body.customerName) || !s(body.phone)) return err(400, 'الاسم ورقم الهاتف مطلوبان');
      if (!s(body.subject) || !s(body.message)) return err(400, 'الموضوع ونص الاستفسار مطلوبان');
      const inqId = id('inq');
      const tracking = randCode(1, 16).replace(/-/g, '');
      await db.prepare(`INSERT INTO support_inquiries
        (id,customer_name,phone,subject,message,status,tracking_hash,created_at,updated_at)
        VALUES (?,?,?,?,?,'new',?,?,?)`)
        .bind(inqId, s(body.customerName), s(body.phone), s(body.subject),
          s(body.message), await sha256(tracking), now(), now()).run();
      return json(201, { success: true, id: inqId, status: 'new', trackingCode: tracking });
    }
    let m = path.match(/^\/api\/online\/inquiries\/([^/]+)$/);
    if (m && req.method === 'GET') {
      const row = await db.prepare(`SELECT id,customer_name,phone,subject,message,status,reply,created_at,updated_at
        FROM support_inquiries WHERE id=? AND tracking_hash=?`)
        .bind(decodeURIComponent(m[1]), await sha256(url.searchParams.get('code') || '')).first();
      if (!row) return err(404, 'الاستفسار غير موجود أو رقم التتبع خاطئ');
      return json(200, { success: true, inquiry: row });
    }
    if (path === '/api/online/licenses/redeem' && req.method === 'POST') {
      const code = normalize(body.code);
      if (code.length < 12) return err(400, 'رقم الترخيص غير صحيح');
      if (!s(body.customerName)) return err(400, 'اسم العميل مطلوب للتفعيل');
      const hash = await sha256(code);
      const lic = await db.prepare('SELECT * FROM licenses WHERE code_hash=?').bind(hash).first();
      if (!lic) return err(404, 'رقم الترخيص غير موجود');
      if (lic.status === 'used') return err(409, 'هذا الترخيص استُخدم من قبل، وكل رقم يعمل مرة واحدة فقط');
      if (lic.status === 'revoked') return err(409, 'هذا الترخيص ملغى');
      const subId = id('sub');
      const start = new Date();
      const end = new Date(start); end.setMonth(end.getMonth() + lic.months);
      // تفعيل ذري مشروط: لا ينجح إلا مرة واحدة مهما تزامنت الطلبات
      const upd = await db.prepare(`UPDATE licenses SET status='used',used_at=?,used_by_name=?,
        used_by_phone=?,device_id=?,subscriber_id=? WHERE code_hash=? AND status='unused'`)
        .bind(now(), s(body.customerName), s(body.phone), s(body.deviceId), subId, hash).run();
      if (!upd.meta.changes) return err(409, 'هذا الترخيص استُخدم من قبل، وكل رقم يعمل مرة واحدة فقط');
      await db.prepare(`INSERT INTO subscribers
        (id,customer_name,phone,package_name,license_id,starts_at,expires_at,status,device_id,created_at)
        VALUES (?,?,?,?,?,?,?,'active',?,?)`)
        .bind(subId, s(body.customerName), s(body.phone), lic.package_name, lic.id,
          start.toISOString(), end.toISOString(), s(body.deviceId), now()).run();
      return json(200, { success: true, subscriber: {
        id: subId, customerName: s(body.customerName),
        packageName: lic.package_name, startsAt: start.toISOString(),
        expiresAt: end.toISOString(), status: 'active',
      }});
    }

    // ---- طلبات التراخيص من العملاء (مع صورة حوالة جيب) ----
    if (path === '/api/online/license-requests' && req.method === 'POST') {
      if (!s(body.customerName) || !s(body.phone)) return err(400, 'الاسم ورقم الهاتف مطلوبان');
      if (!s(body.packageName)) return err(400, 'اختر الباقة المطلوبة');
      const deviceCode = normalizeDeviceCode(body.deviceCode);
      if (!deviceCode) return err(400, 'اكتب رمز جهازك من محاسب بصيغة DEV-XXXX-XXXX، فالترخيص يُربط بجهازك');
      const months = parseInt(body.months) || 0;
      if (months <= 0 || months > 120) return err(400, 'مدة الباقة غير صحيحة');
      const receipt = s(body.receiptImage);
      if (!receipt) return err(400, 'أرفق صورة حوالة جيب');
      if (receipt.length > 1500000) return err(400, 'صورة الحوالة كبيرة، صغّرها وحاول مجددًا');
      const reqId = id('lreq');
      const tracking = randCode(1, 16).replace(/-/g, '');
      await db.prepare(`INSERT INTO license_requests
        (id,customer_name,phone,package_name,months,amount,receipt_image,device_code,status,tracking_hash,created_at)
        VALUES (?,?,?,?,?,?,?,?, 'pending',?,?)`)
        .bind(reqId, s(body.customerName), s(body.phone), s(body.packageName),
          months, s(body.amount), receipt, deviceCode, await sha256(tracking), now()).run();
      return json(201, { success: true, id: reqId, status: 'pending', trackingCode: tracking });
    }
    m = path.match(/^\/api\/online\/license-requests\/([^/]+)$/);
    if (m && req.method === 'GET') {
      const row = await db.prepare(`SELECT id,customer_name,phone,package_name,months,amount,device_code,status,license_code,note,created_at,decided_at
        FROM license_requests WHERE id=? AND tracking_hash=?`)
        .bind(decodeURIComponent(m[1]), await sha256(url.searchParams.get('code') || '')).first();
      if (!row) return err(404, 'الطلب غير موجود أو رقم التتبع خاطئ');
      return json(200, { success: true, request: row });
    }
    if (path === '/api/online/updates' && req.method === 'GET') {
      return json(200, await updatesInfo(env, url.searchParams.get('current') || ''));
    }

    // ---- المدير ----
    if (path === '/api/online/admin/login' && req.method === 'POST') {
      if (s(body.username) !== env.ADMIN_USERNAME ||
          (await sha256(s(body.password))) !== env.ADMIN_PASSWORD_HASH) {
        return err(401, 'بيانات الدخول غير صحيحة');
      }
      const token = crypto.randomUUID() + crypto.randomUUID();
      const exp = new Date(Date.now() + 30 * 864e5).toISOString();
      await db.prepare('INSERT INTO admin_sessions (token,expires_at) VALUES (?,?)')
        .bind(token, exp).run();
      return json(200, {
        success: true, token,
        user: { username: env.ADMIN_USERNAME, roleKey: 'manager', permissions: ['*'] },
      });
    }
    if (path.startsWith('/api/online/admin/')) {
      if (!(await isAdmin(req, env))) return err(401, 'سجّل دخول المدير أولًا');
      const p = path.slice('/api/online/admin'.length);
      if (p === '/summary') {
        const q = async (sql) => (await db.prepare(sql).first()).c;
        return json(200, { success: true, summary: {
          inquiriesNew: await q("SELECT COUNT(*) c FROM support_inquiries WHERE status='new'"),
          inquiriesTotal: await q('SELECT COUNT(*) c FROM support_inquiries'),
          licensesUnused: await q("SELECT COUNT(*) c FROM licenses WHERE status='unused'"),
          licensesUsed: await q("SELECT COUNT(*) c FROM licenses WHERE status='used'"),
          subscribersTotal: await q('SELECT COUNT(*) c FROM subscribers'),
          subscribersActive: await q(`SELECT COUNT(*) c FROM subscribers WHERE status='active' AND expires_at>'${now()}'`),
          licenseRequestsPending: await q("SELECT COUNT(*) c FROM license_requests WHERE status='pending'"),
        }});
      }
      if (p === '/inquiries' && req.method === 'GET') {
        const st = url.searchParams.get('status');
        const rows = st
          ? await db.prepare('SELECT * FROM support_inquiries WHERE status=? ORDER BY created_at DESC LIMIT 500').bind(st).all()
          : await db.prepare('SELECT * FROM support_inquiries ORDER BY created_at DESC LIMIT 500').all();
        return json(200, { success: true, inquiries: rows.results });
      }
      m = p.match(/^\/inquiries\/([^/]+)$/);
      if (m && req.method === 'PATCH') {
        const allowed = ['new', 'in_progress', 'answered', 'closed'];
        if (body.status && !allowed.includes(body.status)) return err(400, 'حالة غير معروفة');
        const r = await db.prepare(`UPDATE support_inquiries SET
          status=COALESCE(NULLIF(?,'') ,status), reply=COALESCE(?,reply), updated_at=? WHERE id=?`)
          .bind(s(body.status), body.reply ?? null, now(), decodeURIComponent(m[1])).run();
        if (!r.meta.changes) return err(404, 'الاستفسار غير موجود');
        return json(200, { success: true });
      }
      if (p === '/subscribers') {
        const rows = await db.prepare('SELECT * FROM subscribers ORDER BY created_at DESC LIMIT 500').all();
        return json(200, { success: true, subscribers: rows.results.map((r) => ({
          ...r, expired: r.expires_at <= now(),
        }))});
      }
      if (p === '/licenses' && req.method === 'GET') {
        const st = url.searchParams.get('status');
        const rows = st
          ? await db.prepare('SELECT id,code_hint,package_name,months,customer_name,phone,status,created_at,used_at,used_by_name FROM licenses WHERE status=? ORDER BY created_at DESC LIMIT 500').bind(st).all()
          : await db.prepare('SELECT id,code_hint,package_name,months,customer_name,phone,status,created_at,used_at,used_by_name FROM licenses ORDER BY created_at DESC LIMIT 500').all();
        return json(200, { success: true, licenses: rows.results });
      }
      if (p === '/licenses/generate' && req.method === 'POST') {
        const pkg = s(body.packageName);
        const months = parseInt(body.months) || 0;
        let count = parseInt(body.count) || 1;
        if (!pkg) return err(400, 'اسم الباقة مطلوب');
        if (months <= 0 || months > 120) return err(400, 'مدة الباقة بالأشهر غير صحيحة');
        count = Math.min(200, Math.max(1, count));
        const licenses = [];
        for (let i = 0; i < count; i++) {
          const code = randCode();
          const licId = id('lic');
          await db.prepare(`INSERT INTO licenses
            (id,code_hash,code_hint,package_name,months,customer_name,phone,status,created_by,created_at)
            VALUES (?,?,?,?,?,?,?,'unused',?,?)`)
            .bind(licId, await sha256(normalize(code)), '****-' + code.slice(-4),
              pkg, months, s(body.customerName), s(body.phone),
              env.ADMIN_USERNAME, now()).run();
          licenses.push({ id: licId, code, packageName: pkg, months });
        }
        return json(201, { success: true, licenses });
      }
      m = p.match(/^\/licenses\/([^/]+)\/revoke$/);
      if (m && req.method === 'POST') {
        const r = await db.prepare(
          "UPDATE licenses SET status='revoked' WHERE id=? AND status='unused'")
          .bind(decodeURIComponent(m[1])).run();
        if (!r.meta.changes) return err(409, 'لا يمكن إلغاء ترخيص مستخدم أو غير موجود');
        return json(200, { success: true });
      }

      if (p === '/license-requests' && req.method === 'GET') {
        const st = url.searchParams.get('status');
        const cols = 'id,customer_name,phone,package_name,months,amount,device_code,status,license_code,note,created_at,decided_at';
        const rows = st
          ? await db.prepare(`SELECT ${cols} FROM license_requests WHERE status=? ORDER BY created_at DESC LIMIT 500`).bind(st).all()
          : await db.prepare(`SELECT ${cols} FROM license_requests ORDER BY created_at DESC LIMIT 500`).all();
        return json(200, { success: true, requests: rows.results });
      }
      m = p.match(/^\/license-requests\/([^/]+)\/receipt$/);
      if (m && req.method === 'GET') {
        const row = await db.prepare('SELECT receipt_image FROM license_requests WHERE id=?')
          .bind(decodeURIComponent(m[1])).first();
        if (!row) return err(404, 'الطلب غير موجود');
        return json(200, { success: true, receiptImage: row.receipt_image || '' });
      }
      m = p.match(/^\/license-requests\/([^/]+)\/approve$/);
      if (m && req.method === 'POST') {
        const r = await db.prepare('SELECT * FROM license_requests WHERE id=?')
          .bind(decodeURIComponent(m[1])).first();
        if (!r) return err(404, 'الطلب غير موجود');
        if (r.status !== 'pending') return err(409, 'هذا الطلب بُتّ فيه من قبل');
        // رقم أوفلاين موقّع يولّده تطبيق الإدارة عند المدير (MUH-...) فيقبله
        // محاسب دون اتصال؛ يُخزَّن كما هو ويصل العميل في طلبه. بلا رقم
        // مرسَل يبقى توليد كود الخادم القديم احتياطًا.
        const given = s(body.licenseCode).trim();
        if (given && given.length > 80) return err(400, 'رقم الترخيص طويل جدًا');
        const code = given || randCode();
        let licId = null;
        if (!given) {
          licId = id('lic');
          await db.prepare(`INSERT INTO licenses
            (id,code_hash,code_hint,package_name,months,customer_name,phone,status,created_by,created_at)
            VALUES (?,?,?,?,?,?,?,'unused',?,?)`)
            .bind(licId, await sha256(normalize(code)), '****-' + code.slice(-4),
              r.package_name, r.months, r.customer_name, r.phone,
              env.ADMIN_USERNAME, now()).run();
        }
        const upd = await db.prepare(`UPDATE license_requests
          SET status='approved',license_code=?,license_id=?,note=?,decided_at=?
          WHERE id=? AND status='pending'`)
          .bind(code, licId, s(body.note), now(), r.id).run();
        if (!upd.meta.changes) return err(409, 'هذا الطلب بُتّ فيه من قبل');
        return json(200, { success: true, licenseCode: code });
      }
      m = p.match(/^\/license-requests\/([^/]+)\/reject$/);
      if (m && req.method === 'POST') {
        const upd = await db.prepare(`UPDATE license_requests
          SET status='rejected',note=?,decided_at=? WHERE id=? AND status='pending'`)
          .bind(s(body.note), now(), decodeURIComponent(m[1])).run();
        if (!upd.meta.changes) return err(409, 'لا يمكن رفض طلب بُتّ فيه أو غير موجود');
        return json(200, { success: true });
      }
      if (p === '/updates' && req.method === 'POST') {
        const put = async (k, v) => {
          if (v == null) return;
          await db.prepare(`INSERT INTO server_settings (key,value) VALUES (?,?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(k, String(v)).run();
        };
        await put('latest_version', body.latestVersion);
        await put('update_url', body.updateUrl);
        await put('update_notes', body.notes);
        return json(200, await updatesInfo(env, ''));
      }
    }
    return err(404, 'المسار غير موجود');
  },
};
