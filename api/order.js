import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const TG = 'https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN;
const CASH = 'Efectivo $';
const METHODS = ['Pago Móvil', 'Transferencia', 'USDT Binance', CASH];
const r2 = n => Math.round(n * 100) / 100;
const fmtQty = (w, q) => w ? (q < 1 ? Math.round(q * 1000) + ' g' : String(q).replace('.', ',') + ' kg') : String(q);
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
class HttpErr extends Error { constructor(s, m) { super(m); this.s = s; } }

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  let oid = null;
  try {
    const b = req.body || {}, c = b.customer || {}, p = b.pay || {};
    const name = String(c.n || '').trim().slice(0, 80);
    const phone = String(c.t || '').replace(/[^\d+\-\s]/g, '').trim().slice(0, 20);
    const email = String(c.e || '').trim().slice(0, 120);
    const addr = String(c.a || '').trim().slice(0, 200);
    const mode = b.mode, zone = String(b.zone || '');
    const method = String(p.method || ''), isCash = method === CASH;
    const bank = isCash ? 'Efectivo' : String(p.bank || '').trim().slice(0, 60);
    let ref = isCash ? '' : String(p.ref || '').trim().slice(0, 80);
    const cashGiven = isCash ? Math.round(Number(p.cash) * 100) / 100 : 0;
    const changeTo = isCash ? String(p.change || '').trim().slice(0, 120) : '';
    const serial = isCash ? String(p.serial || '').toUpperCase().replace(/[^A-Z0-9 ,\-]/g, '').trim().slice(0, 120) : '';
    if (!name || phone.replace(/\D/g, '').length < 10) throw new HttpErr(400, 'Indica tu nombre y teléfono.');
    if (!['retiro', 'domicilio'].includes(mode)) throw new HttpErr(400, 'Modalidad de entrega inválida.');
    if (mode === 'domicilio' && addr.length < 6) throw new HttpErr(400, 'Indica la dirección de entrega.');
    if (!METHODS.includes(method)) throw new HttpErr(400, 'Datos de pago incompletos.');
    if (!isCash && (!bank || ref.length < 4)) throw new HttpErr(400, 'Datos de pago incompletos.');
    if (isCash && !(cashGiven > 0 && cashGiven <= 10000)) throw new HttpErr(400, 'Indica con cuánto vas a pagar.');
    if (isCash && serial.replace(/[^A-Z0-9]/g, '').length < 6) throw new HttpErr(400, 'Escribe el serial del billete.');
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(b.receipt || '');
    if (!m) throw new HttpErr(400, 'Adjunta la foto de tu comprobante.');
    const img = Buffer.from(m[1], 'base64');
    if (img.length > 2_000_000) throw new HttpErr(400, 'El comprobante pesa demasiado.');
    let img2 = null;
    if (isCash) {
      const m2 = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(b.receipt2 || '');
      if (!m2) throw new HttpErr(400, 'Falta la foto de atrás del billete.');
      img2 = Buffer.from(m2[1], 'base64');
      if (img2.length > 2_000_000) throw new HttpErr(400, 'La foto del billete pesa demasiado.');
    }

    // Carrito: los precios SIEMPRE se leen de la base de datos, nunca del navegador.
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 80) throw new HttpErr(400, 'Tu carrito está vacío.');
    const qty = new Map();
    for (const it of b.items) {
      const n = r2(+it.qty);
      if (!/^[0-9a-f-]{36}$/i.test(String(it.id)) || !(n > 0 && n <= 99)) throw new HttpErr(400, 'Carrito inválido.');
      qty.set(it.id, r2((qty.get(it.id) || 0) + n));
    }
    const { data: prods, error: pe } = await sb.from('products').select('id,name,price,has_iva,sold_by_weight').in('id', [...qty.keys()]).eq('active', true);
    if (pe) throw pe;
    if (prods.length !== qty.size) throw new HttpErr(409, 'Algún producto ya no está disponible. Actualiza la página.');
    // Cantidades: por unidad = entero 1–99; por peso = kg en pasos de 250 g, entre 0,25 y 20 kg.
    const WID = new Set();
    for (const pr of prods) {
      const q = qty.get(pr.id);
      if (pr.sold_by_weight) {
        WID.add(pr.id);
        if (!(q >= 0.25 && q <= 20) || Math.abs(q * 4 - Math.round(q * 4)) > 1e-9) throw new HttpErr(400, 'Peso inválido en "' + pr.name + '".');
      } else if (!Number.isInteger(q) || q < 1 || q > 99) throw new HttpErr(400, 'Carrito inválido.');
    }
    const { data: st, error: se } = await sb.from('settings').select('*');
    if (se) throw se;
    const S = Object.fromEntries(st.map(x => [x.key, x.value]));
    const IVA = +S.iva || 0.16, RATE = +S.tasa_bs || 0;
    const CASHD = S.cash_discount != null && S.cash_discount !== '' ? +S.cash_discount : 0.05;

    let sub = 0, iva = 0; const rows = [];
    for (const pr of prods) {
      const q = qty.get(pr.id), line = r2(+pr.price * q);
      sub += line; if (pr.has_iva) iva += line - line / (1 + IVA);
      rows.push({ product_id: pr.id, name: pr.name, qty: q, unit_price: +pr.price, has_iva: pr.has_iva });
    }
    let d = 0, night = false;
    if (mode === 'domicilio') {
      const base = parseFloat(S['delivery_' + zone.toLowerCase()]);
      if (!(base >= 0)) throw new HttpErr(400, 'Zona de entrega inválida.');
      const h = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: 'America/Caracas' }).format(new Date())) % 24;
      night = h >= (+S.night_from || 19) || h < (+S.night_to || 5);
      d = r2(base * (night ? 1 + (+S.night_surcharge || 0.5) : 1));
    }
    sub = r2(sub); iva = r2(iva);
    const disc = isCash ? r2((sub + d) * CASHD) : 0;
    const total = r2(sub + d - disc);
    // Con descuento en divisas, el IVA y el delivery se calculan sobre los montos ya rebajados.
    if (disc) { iva = r2(iva * (1 - CASHD)); d = r2(d * (1 - CASHD)); }
    const base = r2(total - d - iva);
    if (isCash && cashGiven + 0.001 < total) throw new HttpErr(400, `El monto con el que pagas no cubre el total de $${total.toFixed(2)}.`);
    const vuelto = isCash ? r2(cashGiven - total) : 0;

    const token = crypto.randomBytes(16).toString('hex');
    const { data: o, error: oe } = await sb.from('orders').insert({
      customer_name: name, customer_phone: phone, customer_email: email || null, mode,
      zone: mode === 'domicilio' ? zone : null, address: mode === 'domicilio' ? addr : null,
      base, iva, delivery: d, total, rate: RATE, night, status: 'en_revision', token
    }).select('id').single();
    if (oe) throw oe;
    oid = o.id;
    if (isCash) ref = ('EFECTIVO-' + oid + ' ' + serial).slice(0, 80);
    const { error: ie } = await sb.from('order_items').insert(rows.map(r => ({ ...r, order_id: oid })));
    if (ie) throw ie;
    const { error: pay } = await sb.from('payments').insert({ order_id: oid, method, bank, reference: ref, amount: total });
    if (pay) throw pay.code === '23505' ? new HttpErr(409, 'Esa referencia de pago ya fue registrada. Revisa el número.') : pay;
    await sb.storage.from('receipts').upload(`${oid}.jpg`, img, { contentType: 'image/jpeg', upsert: true });
    if (img2) await sb.storage.from('receipts').upload(`${oid}-reverso.jpg`, img2, { contentType: 'image/jpeg', upsert: true });

    // Aviso a Telegram con botones Aprobar / Rechazar
    const money = isCash ? 'efectivo en $' : method === 'USDT Binance' ? total.toFixed(2) + ' USDT' : 'Bs. ' + (total * RATE).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const caption = n => {
      const lines = rows.slice(0, n).map(r => `${WID.has(r.product_id) ? fmtQty(true, r.qty) + ' de' : r.qty + ' ×'} ${esc(r.name.slice(0, 35))}`);
      if (rows.length > n) lines.push(`… y ${rows.length - n} más`);
      return `🛒 <b>NUEVO PEDIDO #${oid}</b>\n👤 ${esc(name)}\n📞 ${esc(phone)}` + (email ? `\n📧 ${esc(email)}` : '') +
        (mode === 'domicilio' ? `\n🛵 Domicilio · ${esc(zone)}${night ? ' (recargo nocturno)' : ''}\n📍 ${esc(addr)}` : '\n🏪 Retiro en tienda') +
        `\n\n${lines.join('\n')}\n\nSubtotal sin IVA: $${base.toFixed(2)}\nIVA incluido: $${iva.toFixed(2)}` + (d ? `\nDelivery: $${d.toFixed(2)}` : '') +
        (disc ? `\n(Ya incluye descuento divisas: −$${disc.toFixed(2)})` : '') +
        `\n<b>TOTAL: $${total.toFixed(2)}</b> (${money})\n\n` +
        (isCash
          ? `💵 <b>Efectivo en divisas</b>\n🔢 Serial: ${esc(serial)}\nPaga con: $${cashGiven.toFixed(2)}` + (vuelto > 0 ? ` → <b>vuelto $${vuelto.toFixed(2)}</b>` : ' (monto exacto)') +
            (vuelto > 0 && changeTo ? `\nSi no hay vuelto en $, enviar Bs a: ${esc(changeTo)}` : '') +
            (vuelto > 0 ? `\n⚠️ Confirma al cliente si hay vuelto en divisas antes de aprobar.` : '')
          : `💳 ${esc(method)} · ${esc(bank)}\n🔖 Ref: ${esc(ref)}`);
    };
    let n = 10, cap = caption(n);
    while (cap.length > 1000 && n > 2) cap = caption(--n);
    const fd = new FormData();
    fd.append('chat_id', process.env.TELEGRAM_CHAT_ID);
    fd.append('photo', new Blob([img], { type: 'image/jpeg' }), 'comprobante.jpg');
    fd.append('caption', cap); fd.append('parse_mode', 'HTML');
    fd.append('reply_markup', JSON.stringify({ inline_keyboard: [[{ text: '✅ Aprobar pago', callback_data: 'ok:' + oid }, { text: '❌ Rechazar', callback_data: 'no:' + oid }]] }));
    try {
      const tj = await (await fetch(TG + '/sendPhoto', { method: 'POST', body: fd })).json();
      if (tj.ok) await sb.from('orders').update({ telegram_msg_id: tj.result.message_id }).eq('id', oid);
      else console.error('Telegram:', tj);
      if (img2) {
        const f2 = new FormData();
        f2.append('chat_id', process.env.TELEGRAM_CHAT_ID);
        f2.append('photo', new Blob([img2], { type: 'image/jpeg' }), 'billete-reverso.jpg');
        f2.append('caption', `↩️ Reverso del billete · Pedido #${oid}`);
        if (tj.ok) f2.append('reply_to_message_id', String(tj.result.message_id));
        const t2 = await (await fetch(TG + '/sendPhoto', { method: 'POST', body: f2 })).json();
        if (!t2.ok) console.error('Telegram reverso:', t2);
      }
    } catch (e) { console.error('Telegram:', e); }

    return res.status(200).json({ id: oid, token, total });
  } catch (e) {
    if (oid) await sb.from('orders').delete().eq('id', oid);
    console.error(e);
    return res.status(e.s || 500).json({ error: e.s ? e.message : 'Error interno. Intenta de nuevo.' });
  }
}
