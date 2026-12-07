import { createClient } from '@supabase/supabase-js';

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

export default async function handler(req, res) {
  // Solo Vercel Cron (o quien tenga el CRON_SECRET) puede ejecutar esto.
  const sec = process.env.CRON_SECRET;
  // Vercel Cron envía el secreto en el encabezado; para probar a mano desde el navegador: /api/bcv?key=TU_CRON_SECRET
  if (sec && req.headers.authorization !== 'Bearer ' + sec && req.query.key !== sec) return res.status(401).json({ ok: false, error: 'No autorizado: falta ?key=' });
  try {
    const r = await fetch('https://ve.dolarapi.com/v1/dolares/oficial', { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error('DolarAPI respondió ' + r.status);
    const j = await r.json();
    const tasa = Math.round(Number(j.promedio) * 100) / 100;
    if (!(tasa > 1)) throw new Error('Tasa inválida: ' + j.promedio);
    // Fecha de la tasa como número AAAAMMDD (hora de Venezuela), p. ej. 20261206
    const fecha = Number(new Date(j.fechaActualizacion || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/Caracas' }).replaceAll('-', ''));
    const { error } = await sb.from('settings').upsert([{ key: 'tasa_bs', value: tasa }, { key: 'tasa_fecha', value: fecha }], { onConflict: 'key' });
    if (error) throw error;
    return res.status(200).json({ ok: true, tasa, fecha: j.fechaActualizacion });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
}
