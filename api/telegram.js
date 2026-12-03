import { createClient } from '@supabase/supabase-js';

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const TG = 'https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN;
const ADMINS = String(process.env.TELEGRAM_ADMIN_IDS || process.env.TELEGRAM_CHAT_ID || '').split(',').map(s => s.trim()).filter(Boolean);
const call = (m, body) => fetch(TG + '/' + m, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});

export default async function handler(req, res) {
  if (req.headers['x-telegram-bot-api-secret-token'] !== process.env.TELEGRAM_WEBHOOK_SECRET) return res.status(401).end();
  const cq = req.body && req.body.callback_query;
  if (!cq) return res.status(200).json({ ok: true });
  const answer = text => call('answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: true });
  try {
    if (!ADMINS.includes(String(cq.from.id))) { await answer('No tienes permiso para aprobar pagos.'); return res.status(200).json({ ok: true }); }
    const [act, id] = String(cq.data || '').split(':');
    if (!['ok', 'no'].includes(act) || !/^\d+$/.test(id)) return res.status(200).json({ ok: true });
    const { data: o } = await sb.from('orders').update({ status: act === 'ok' ? 'aprobado' : 'rechazado' })
      .eq('id', id).eq('status', 'en_revision').select('id').maybeSingle();
    if (!o) { await answer('Este pedido ya fue procesado.'); }
    else {
      await answer(act === 'ok' ? `Pedido #${id} aprobado ✅` : `Pedido #${id} rechazado ❌`);
      const who = [cq.from.first_name, cq.from.last_name].filter(Boolean).join(' ');
      await call('editMessageReplyMarkup', { chat_id: cq.message.chat.id, message_id: cq.message.message_id,
        reply_markup: { inline_keyboard: [[{ text: (act === 'ok' ? '✅ Aprobado' : '❌ Rechazado') + (who ? ' por ' + who : ''), callback_data: 'done' }]] } });
    }
  } catch (e) { console.error(e); await answer('Error. Intenta de nuevo.'); }
  return res.status(200).json({ ok: true });
}
